/*
 * Fakes of S3 and of a blob container for the tests: what src/s3.js and src/blob-copy.js call, in memory.
 *
 *   const s3 = fakeS3({ 'data/a.txt': { size: 10 }, ... });   opts.s3 of migrate and list
 *   const container = fakeContainer(s3);                       opts.container of migrate
 *
 * Both count the requests in flight (`maxInFlight`) and can be slowed down (`delayMs`) or made to fail (`fail`).
 */

import assert from 'node:assert/strict';

export const PRESIGN_SECRET = 'PRESIGNEDSIGNATURE0123456789abcdef';

const abortError = () => Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });

/** Waits `ms`, or rejects at once when `signal` aborts. */
function wait(ms, signal) {
  if (signal?.aborted) return Promise.reject(abortError());
  if (!ms) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** An in-flight counter: `run(fn)` counts fn while it runs. */
function counter() {
  const c = {
    inFlight: 0,
    maxInFlight: 0,
    async run(fn) {
      c.inFlight++;
      c.maxInFlight = Math.max(c.maxInFlight, c.inFlight);
      try {
        return await fn();
      } finally {
        c.inFlight--;
      }
    },
  };
  return c;
}

/** The Restore of a HEAD: `headRestore`, or the RestoreStatus of the listing as S3 writes it in the header. */
const headRestore = (o) => o.headRestore ?? (o.restore ? `ongoing-request="${o.restore.IsRestoreInProgress}"${o.restore.RestoreExpiryDate ? `, expiry-date="${new Date(o.restore.RestoreExpiryDate).toUTCString()}"` : ''}` : undefined);

const encodeKey = (key) => key.split('/').map(encodeURIComponent).join('/');

/**
 * A fake S3 bucket. `objects` maps a key to { size, lastModified, storageClass, restore, metadata, contentType,
 * archiveStatus, headRestore } (`restore`: the RestoreStatus of the listing; `archiveStatus` and `headRestore`: the
 * ArchiveStatus and Restore of the HEAD, `headRestore` taken from `restore` when not given; an object with
 * `archiveStatus` or of an archive class that is not restored cannot be read by Azure).
 *   s3.pages             the ListObjectsV2 params of each page asked for
 *   s3.heads             the keys HEAD was asked for
 *   s3.beforePage(n, params)   awaited before page n (0-based) is answered: a test holds the listing with it
 *   s3.failPage(n)       an error to throw for page n, or nothing
 *   s3.delayMs           the time of a HEAD
 *   s3.longUrl(key)      true to make the presigned URL of a key longer than 2 KiB
 * The writes of the benchmark store an object with the length of its body:
 *   s3.writes            [{ op: 'put' | 'create' | 'part' | 'complete' | 'abort' | 'delete', key }] in the order they came
 *   s3.uploads           the multipart uploads still open: uploadId -> { key, parts: Map(partNumber -> size) }
 *   s3.aborted           the keys of the multipart uploads aborted
 *   s3.writeDelayMs      the time of a PutObject or UploadPart
 *   s3.failWrite(key, op)   an error to throw for a write ('put', 'part', 'complete'), or nothing
 *   s3.denyDelete        true: deletes are refused with a 403 AccessDenied (DeleteObjects: per key, as S3 does)
 */
export function fakeS3(objects = {}, { pageSize, region = 'ap-southeast-2' } = {}) {
  const store = new Map(Object.entries(objects).map(([k, o]) => [k, { size: 0, lastModified: '2026-01-15T00:00:00Z', ...o }]));
  const heads = counter();
  let nextUpload = 0;
  const write = async (op, key, signal, size) => {
    s3.writes.push({ op, key });
    if (size !== undefined) await wait(s3.writeDelayMs, signal);
    if (signal?.aborted) throw abortError();
    const error = s3.failWrite(key, op);
    if (error) throw error;
  };
  const create = (key, size) => {
    if (store.has(key)) throw Object.assign(new Error(`s3://bkt/${key} already exists: S3 refused to replace it (412 PreconditionFailed).`), { key, $metadata: { httpStatusCode: 412 } });
    store.set(key, { size, lastModified: new Date().toISOString() });
  };
  const accessDenied = () => Object.assign(new Error('Access Denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
  const s3 = {
    region,
    store,
    pages: [],
    heads: [],
    presigned: 0,
    beforePage: null,
    failPage: null,
    delayMs: 0,
    longUrl: () => false,
    writes: [],
    uploads: new Map(),
    aborted: [],
    writeDelayMs: 0,
    failWrite: () => null,
    denyDelete: false,
    get maxHeadsInFlight() {
      return heads.maxInFlight;
    },
    put(key, o) {
      store.set(key, { size: 0, lastModified: new Date().toISOString(), ...o });
    },
    async listPage(params, { signal } = {}) {
      const n = s3.pages.length;
      s3.pages.push(params);
      if (s3.beforePage) await s3.beforePage(n, params);
      if (signal?.aborted) throw abortError();
      const error = s3.failPage?.(n);
      if (error) throw error;
      const after = params.ContinuationToken ?? params.StartAfter ?? '';
      // UTF-8 binary order, as S3 lists keys
      const keys = [...store.keys()].filter((k) => k.startsWith(params.Prefix ?? '') && Buffer.compare(Buffer.from(k), Buffer.from(after)) > 0).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      const max = Math.min(params.MaxKeys ?? 1000, pageSize ?? 1000);
      const page = keys.slice(0, max);
      const truncated = keys.length > max;
      return {
        Contents: page.map((Key) => {
          const o = store.get(Key);
          return { Key, Size: o.size, LastModified: new Date(o.lastModified), StorageClass: o.storageClass ?? 'STANDARD', ...(o.restore ? { RestoreStatus: o.restore } : {}) };
        }),
        IsTruncated: truncated,
        ...(truncated ? { NextContinuationToken: page.at(-1) } : {}),
      };
    },
    headObject(key, { signal } = {}) {
      s3.heads.push(key);
      return heads.run(async () => {
        await wait(s3.delayMs, signal);
        const o = store.get(key);
        if (!o) return null;
        return {
          ContentLength: o.size,
          LastModified: new Date(o.lastModified),
          ContentType: o.contentType ?? 'application/octet-stream',
          Metadata: o.metadata ?? {},
          ...(o.storageClass && o.storageClass !== 'STANDARD' ? { StorageClass: o.storageClass } : {}),
          ...(o.archiveStatus ? { ArchiveStatus: o.archiveStatus } : {}),
          ...(headRestore(o) ? { Restore: headRestore(o) } : {}),
        };
      });
    },
    async presignGet(key) {
      s3.presigned++;
      const pad = s3.longUrl(key) ? `&X-Amz-Security-Token=${'T'.repeat(2100)}` : '';
      return `https://bkt.s3.${region}.amazonaws.com/${encodeKey(key)}?X-Amz-Credential=AKIATESTTESTTEST%2F20260115&X-Amz-Signature=${PRESIGN_SECRET}${pad}`;
    },
    async putObject(key, body, { signal } = {}) {
      await write('put', key, signal, body.length);
      create(key, body.length);
    },
    async createMultipartUpload(key, { signal } = {}) {
      await write('create', key, signal);
      const id = `upload-${++nextUpload}`;
      s3.uploads.set(id, { key, parts: new Map() });
      return id;
    },
    async uploadPart(key, uploadId, partNumber, body, { signal } = {}) {
      await write('part', key, signal, body.length);
      const upload = s3.uploads.get(uploadId);
      if (!upload) throw Object.assign(new Error('NoSuchUpload'), { $metadata: { httpStatusCode: 404 } });
      upload.parts.set(partNumber, body.length);
      return `"etag-${partNumber}"`;
    },
    async completeMultipartUpload(key, uploadId, parts, { signal } = {}) {
      await write('complete', key, signal);
      const upload = s3.uploads.get(uploadId);
      if (!upload) throw Object.assign(new Error('NoSuchUpload'), { $metadata: { httpStatusCode: 404 } });
      create(key, parts.reduce((sum, p) => sum + upload.parts.get(p.PartNumber), 0));
      s3.uploads.delete(uploadId);
    },
    async abortMultipartUpload(key, uploadId) {
      s3.writes.push({ op: 'abort', key });
      s3.uploads.delete(uploadId);
      s3.aborted.push(key);
    },
    async deleteObject(key) {
      s3.writes.push({ op: 'delete', key });
      if (s3.denyDelete) throw accessDenied();
      store.delete(key);
    },
    async deleteObjects(keys) {
      assert(keys.length <= 1000, 'DeleteObjects takes at most 1,000 keys');
      for (const key of keys) s3.writes.push({ op: 'delete', key });
      if (s3.denyDelete) return keys.map((key) => ({ key, code: 'AccessDenied' }));
      for (const key of keys) store.delete(key);
      return [];
    },
  };
  return s3;
}

const httpError = (statusCode, code) => Object.assign(new Error(`${code} (${statusCode})`), { statusCode, code, details: { errorCode: code } });

/**
 * A fake blob container that reads its sources from a fakeS3. Its blobs are a Map of name -> { size, lastModified,
 * metadata, headers, from }; writes honour `ifNoneMatch: '*'` and `ifUnmodifiedSince` as Azure does.
 *   container.fail(name, request)   an error to throw for a blob (request: 'put', 'stage', 'commit'), or nothing
 *   container.delayMs               the time of a write
 *   container.requests              [{ request, name, ... }] in the order they came
 */
export function fakeContainer(s3) {
  const blobs = new Map();
  const writes = counter();
  const sourceOf = (url) => {
    const u = new URL(url);
    if (!u.searchParams.get('X-Amz-Signature')) throw httpError(403, 'CannotVerifyCopySource');
    const key = decodeURIComponent(u.pathname.slice(1));
    const o = s3.store.get(key);
    if (!o) throw httpError(404, 'CannotVerifyCopySource');
    if ((o.archiveStatus || ['GLACIER', 'DEEP_ARCHIVE'].includes(o.storageClass)) && !/ongoing-request="false"/.test(headRestore(o) ?? '')) throw httpError(403, 'CannotVerifyCopySource'); // S3: 403 InvalidObjectState
    return { key, o };
  };
  const check = (name, conditions = {}) => {
    const existing = blobs.get(name);
    if (conditions.ifNoneMatch === '*' && existing) throw httpError(409, 'BlobAlreadyExists');
    if (conditions.ifUnmodifiedSince && existing && existing.lastModified > new Date(conditions.ifUnmodifiedSince)) throw httpError(412, 'ConditionNotMet');
  };
  const container = {
    blobs,
    writeCount: new Map(), // name -> how many times the blob was written
    requests: [],
    delayMs: 0,
    fail: () => null,
    get maxWritesInFlight() {
      return writes.maxInFlight;
    },
    /** A blob already at the target, written at `lastModified`. */
    seed(name, { size = 1, lastModified = new Date(), from = 'seed' } = {}) {
      blobs.set(name, { size, lastModified: new Date(lastModified), metadata: {}, headers: {}, from });
    },
    getBlockBlobClient(name) {
      const staged = new Map();
      const write = (request, options, fn) =>
        writes.run(async () => {
          const req = { request, name, conditions: options?.conditions };
          container.requests.push(req);
          await wait(container.delayMs, options?.abortSignal);
          const error = container.fail(name, request);
          if (error) throw error;
          return fn(req);
        });
      const store = (size, from, options) => {
        blobs.set(name, { size, lastModified: new Date(), metadata: options.metadata ?? {}, headers: options.blobHTTPHeaders ?? {}, from });
        container.writeCount.set(name, (container.writeCount.get(name) ?? 0) + 1);
      };
      return {
        upload: (body, length, options = {}) =>
          write('put', options, () => {
            check(name, options.conditions);
            store(length, 'upload', options);
          }),
        syncUploadFromURL: (url, options = {}) =>
          write('put', options, () => {
            const { key, o } = sourceOf(url);
            check(name, options.conditions);
            store(o.size, key, options);
          }),
        async getProperties() {
          container.requests.push({ request: 'properties', name });
          const b = blobs.get(name);
          if (!b) throw httpError(404, 'BlobNotFound');
          return { contentLength: b.size, lastModified: b.lastModified };
        },
        stageBlockFromURL: (id, url, offset, count, options = {}) =>
          write('stage', options, (req) => {
            const { key, o } = sourceOf(url);
            if (offset + count > o.size) throw httpError(416, 'InvalidRange');
            req.block = { id, offset, count };
            staged.set(id, { key, count });
          }),
        commitBlockList: (ids, options = {}) =>
          write('commit', options, (req) => {
            check(name, options.conditions);
            const size = ids.reduce((s, id) => s + staged.get(id).count, 0);
            store(size, staged.get(ids[0])?.key, options);
            req.ids = ids;
          }),
      };
    },
  };
  return container;
}

export { httpError, wait };
