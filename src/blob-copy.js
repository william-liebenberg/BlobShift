import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { loadSdk } from './sdk.js';
import { fileTimestamp } from './format.js';
import { ARCHIVE_CLASSES } from './inventory.js';
import { ThroughputMeter, throughputText } from './throughput.js';

/*
 * The copy of S3 objects to a blob container, server-side: Azure reads each object from a presigned S3 GET URL.
 *
 *   createCopier the copy of one object: S3 HEAD (size, last modified, content headers, metadata), then Put Blob From URL, or
 *                Put Block From URL per range and Put Block List above the block size
 *   copyChunk    a chunk's records, `concurrency` at a time, with the files of one attempt (run.json, copy-<ts>.log,
 *                failed-<ts>.jsonl, archived-<ts>.jsonl)
 *
 * An object ends as `copied`, `ignored` (the blob exists: append-only, or newer with --overwrite-modified), `missing`
 * (S3 HEAD 404: deleted after the listing), `archived` (in an archive class or tier and not restored, see archiveStatusOf)
 * or failed (an error, recorded in the failed list with its code, request and HTTP status, see failureOf).
 */

const MiB = 2 ** 20;
export const DEFAULT_BLOCK_SIZE = 256 * MiB;
const MAX_BLOCK = 4000 * MiB;
const MAX_BLOCKS = 50_000;
const BLOCKS_AT_ONCE = 8;
const METADATA_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/; // a C# identifier, as Azure requires

const statusOf = (err) => err?.statusCode ?? err?.$metadata?.httpStatusCode;
/**
 * The names an SDK gives an error it knows nothing of, which say less than its HTTP status: AWS SDK v3 names an error
 * response without a body (a HEAD) `Unknown` (message `UnknownError`); RestError is the class of every Azure error.
 */
const placeholderName = (name) => !name || ['Error', 'Unknown', 'UnknownError', 'RestError'].includes(name) || /^\d+$/.test(name);
/** The code of an error: the service's error code, else its name, else `HTTP<status>`. */
export const codeOf = (err) => err?.code ?? err?.details?.errorCode ?? (placeholderName(err?.name) ? undefined : err.name) ?? (statusOf(err) ? `HTTP${statusOf(err)}` : 'Error');

/**
 * What the failed list records of an error, the fields it has: { errorCode, operation (the request that failed, see
 * createCopier), httpStatus, sourceStatus, sourceErrorCode (what S3 answered Azure, for CannotVerifyCopySource) }.
 * The error can be one rebuilt from errorData (copy-processes.js), with the same fields.
 */
export function failureOf(err) {
  const f = {
    errorCode: codeOf(err),
    operation: err?.operation,
    httpStatus: statusOf(err),
    sourceStatus: err?.sourceStatus ?? err?.details?.copySourceStatusCode,
    sourceErrorCode: err?.sourceErrorCode ?? err?.details?.copySourceErrorCode,
  };
  return Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined && v !== null && v !== ''));
}

/** The label of a failure, by which the dashboards group them: `HTTP403 (S3 HeadObject)`. */
export const failureLabel = (f) => (f.operation ? `${f.errorCode} (${f.operation})` : f.errorCode);

/** The request an error comes from, named in it (`err.operation`) unless it is already. */
const tagged = (operation, promise) =>
  promise.catch((err) => {
    if (err && typeof err === 'object') err.operation ??= operation;
    throw err;
  });

/** The codes of a write refused by its condition because the blob exists: If-None-Match: *, and If-Unmodified-Since. */
const EXISTS = new Set(['BlobAlreadyExists', 'ConditionNotMet']);

/**
 * Whether a write refused with `err` was refused because the blob exists: false (any other error: a failure), true (a
 * code of EXISTS), or, for another 409 or 412 when the blob turns out to exist, the error as `409 SomeCode (Put Blob
 * From URL)`, which copyChunk logs. Azure returns 409 for other reasons too (CannotVerifyCopySource, a source without a
 * valid Content-Length), so a 409 or 412 alone is not proof.
 */
async function refusedBecauseExists(err, blob, signal) {
  const status = statusOf(err);
  if (status !== 409 && status !== 412) return false;
  if (EXISTS.has(codeOf(err))) return true;
  try {
    await tagged('Get Blob Properties', blob.getProperties({ abortSignal: signal }));
  } catch (e) {
    if (statusOf(e) === 404) return false;
    throw e;
  }
  return `${status} ${codeOf(err)}${err.operation ? ` (${err.operation})` : ''}`;
}

/** The content headers of a HEAD response, as the blob's HTTP headers. */
export function headersFrom(head) {
  const h = {
    blobContentType: head.ContentType,
    blobContentEncoding: head.ContentEncoding,
    blobContentLanguage: head.ContentLanguage,
    blobContentDisposition: head.ContentDisposition,
    blobCacheControl: head.CacheControl,
  };
  return Object.fromEntries(Object.entries(h).filter(([, v]) => v !== undefined && v !== null && v !== ''));
}

/** The S3 user metadata Azure accepts, and the names it does not (left out). */
export function validMetadata(metadata = {}) {
  const valid = {};
  const invalid = [];
  for (const [name, value] of Object.entries(metadata ?? {})) {
    if (METADATA_NAME.test(name)) valid[name] = String(value);
    else invalid.push(name);
  }
  return { metadata: valid, invalid };
}

/**
 * Where an object that is not restored is archived, or null when it can be read: the archive tier of an S3
 * Intelligent-Tiering object (HEAD `ArchiveStatus`: ARCHIVE_ACCESS or DEEP_ARCHIVE_ACCESS), or its archive class
 * (HEAD `StorageClass`: GLACIER or DEEP_ARCHIVE). The listing cannot tell the first from a readable object (it is
 * listed as INTELLIGENT_TIERING); the second is skipped by the listing, but the carried files of a delta are copied
 * without one. Its GET fails (403 InvalidObjectState) until it is restored, and so would the copy.
 * A restored object has `Restore: ongoing-request="false"`, with an `expiry-date` when its copy is temporary.
 */
export function archiveStatusOf(head, now = new Date()) {
  const status = head.ArchiveStatus ?? (ARCHIVE_CLASSES.has(head.StorageClass) ? head.StorageClass : null);
  if (!status) return null;
  const restore = String(head.Restore ?? '');
  if (/ongoing-request="false"/.test(restore)) {
    const expiry = new Date(/expiry-date="([^"]+)"/.exec(restore)?.[1] ?? NaN);
    if (Number.isNaN(expiry.getTime()) || expiry > now) return null;
  }
  return status;
}

/** Block ids of equal length, as a block blob requires. */
export const blockId = (i) => Buffer.from(String(i).padStart(6, '0')).toString('base64');

/** The block size for an object: at least `blockSize`, large enough for at most 50,000 blocks, at most 4,000 MiB. */
export const blockSizeFor = (size, blockSize) => Math.min(MAX_BLOCK, Math.max(blockSize, Math.ceil(size / MAX_BLOCKS)));

/** A proxy set in the environment: the Azure SDK reads these variables itself, but uses no proxy with an agent of ours. */
const proxyInEnvironment = () => ['HTTPS_PROXY', 'ALL_PROXY', 'HTTP_PROXY'].some((n) => process.env[n] || process.env[n.toLowerCase()]);

/**
 * The target container of a SAS URL (see parseTargetSasUrl): the first path segment is the container, the rest a
 * directory the blobs are written under. Returns { container, directory, destroy } (`container` is a ContainerClient,
 * `destroy()` closes its connections).
 * `maxFreeSockets` is the number of idle connections kept for the next requests: the requests in flight, or Node's
 * default of 256 closes the others and opens them again (a TLS handshake each). The agent still opens a connection for
 * each request in flight, as the SDK's own does. With a proxy in the environment, the SDK's agent is kept: it is the
 * one that goes through the proxy.
 */
export async function containerFor(target, { maxFreeSockets } = {}) {
  const url = new URL(target.base);
  const name = decodeURIComponent(url.pathname.split('/').filter(Boolean)[0]);
  const { ContainerClient } = await loadSdk('@azure/storage-blob');
  const agent = maxFreeSockets && !proxyInEnvironment() ? new (url.protocol === 'http:' ? http : https).Agent({ keepAlive: true, maxFreeSockets }) : undefined;
  // `agent` is not in the type of StoragePipelineOptions, but the storage pipeline passes it on to @azure/core-rest-pipeline.
  const container = new ContainerClient(`${url.origin}/${encodeURIComponent(name)}?${target.query}`, undefined, { agent });
  return { container, directory: targetDirectory(target), destroy: () => agent?.destroy() };
}

/** The directory of a target SAS URL inside its container ('' for the container itself), decoded. */
export const targetDirectory = (target) => new URL(target.base).pathname.split('/').filter(Boolean).slice(1).map(decodeURIComponent).join('/');

/**
 * The function that copies one object: `copy(record, { signal })` resolves to `{ result, bytes, invalidMetadata }`
 * (`{ result: 'archived', bytes: 0, archiveStatus }` for an object in an archive tier, not copied; `ignoredCode` with an
 * `ignored` result that needed a check, see refusedBecauseExists) or rejects with the error of S3 or Azure, which
 * names its request in `err.operation`: S3 HeadObject, Put Blob From URL, Put Blob (an empty object), Get Blob
 * Properties, Put Block From URL or Put Block List.
 *   s3          see src/s3.js (headObject, presignGet)
 *   container   a ContainerClient (or a fake with getBlockBlobClient)
 *   prefix      the source prefix: the S3 key is `<prefix>/<path>`; the blob name is `<directory>/<prefix>/<path>`
 */
export function createCopier({ s3, container, directory = '', prefix = '', blockSize = DEFAULT_BLOCK_SIZE, overwriteModified = false }) {
  const keyOf = (p) => (prefix ? `${prefix}/${p}` : p);
  const blobName = (p) => [directory, prefix, p].filter(Boolean).join('/');

  return async function copy(record, { signal } = {}) {
    const key = keyOf(record.path);
    const head = await tagged('S3 HeadObject', s3.headObject(key, { signal }));
    if (!head) return { result: 'missing', bytes: 0 };
    const archiveStatus = archiveStatusOf(head);
    if (archiveStatus) return { result: 'archived', bytes: 0, archiveStatus };
    const size = Number(head.ContentLength) || 0;
    const blob = container.getBlockBlobClient(blobName(record.path));
    const { metadata, invalid } = validMetadata(head.Metadata);
    const sourceModified = head.LastModified ? new Date(head.LastModified) : null;
    const base = { blobHTTPHeaders: headersFrom(head), metadata, abortSignal: signal };
    const done = (result) => ({ result, bytes: result === 'copied' ? size : 0, invalidMetadata: invalid });
    /** A write refused with `err`: ignored when the blob exists, else `err` is thrown. */
    const ignoredAfter = async (err) => {
      const exists = await refusedBecauseExists(err, blob, signal);
      if (!exists) throw err;
      return exists === true ? done('ignored') : { ...done('ignored'), ignoredCode: exists };
    };

    const write = async (conditions) => {
      const options = { ...base, conditions };
      if (size === 0) await tagged('Put Blob', blob.upload('', 0, options));
      else await tagged('Put Blob From URL', blob.syncUploadFromURL(await s3.presignGet(key), { ...options, copySourceBlobProperties: false }));
    };

    if (size <= blockSize) {
      try {
        await write({ ifNoneMatch: '*' });
        return done('copied');
      } catch (err) {
        const ignored = await ignoredAfter(err);
        if (!overwriteModified || !sourceModified) return ignored;
      }
      try {
        await write({ ifUnmodifiedSince: sourceModified }); // the blob is older than the source: written again
        return done('copied');
      } catch (err) {
        return ignoredAfter(err);
      }
    }

    // In blocks: the blob is checked first, so nothing is staged for an object that is not written.
    let existing = null;
    try {
      existing = await tagged('Get Blob Properties', blob.getProperties({ abortSignal: signal }));
    } catch (err) {
      if (statusOf(err) !== 404) throw err;
    }
    let conditions = { ifNoneMatch: '*' };
    if (existing) {
      const blobModified = existing.lastModified ? new Date(existing.lastModified) : null;
      if (!overwriteModified || !sourceModified || (blobModified && blobModified > sourceModified)) return done('ignored');
      conditions = { ifUnmodifiedSince: sourceModified };
    }
    const each = blockSizeFor(size, blockSize);
    const ids = [];
    for (let offset = 0, i = 0; offset < size; offset += each, i++) ids.push({ id: blockId(i), offset, count: Math.min(each, size - offset) });
    for (let i = 0; i < ids.length; i += BLOCKS_AT_ONCE) {
      await Promise.all(ids.slice(i, i + BLOCKS_AT_ONCE).map(async (b) => tagged('Put Block From URL', blob.stageBlockFromURL(b.id, await s3.presignGet(key), b.offset, b.count, { abortSignal: signal }))));
    }
    try {
      await tagged('Put Block List', blob.commitBlockList(ids.map((b) => b.id), { ...base, conditions }));
      return done('copied');
    } catch (err) {
      return ignoredAfter(err);
    }
  };
}

/**
 * Copies a chunk's records, `concurrency` at a time, and writes the attempt's files in `runDir`:
 *   run.json            `manifest` with the attempt's counters and outcome
 *   copy-<ts>.log       failed, missing and archived objects, objects ignored after a check (see refusedBecauseExists),
 *                       invalid metadata names, the summary
 *   failed-<ts>.jsonl   { relativePath, src, dst, errorCode, operation?, httpStatus?, sourceStatus?, sourceErrorCode?,
 *                       size } per failed object (see failureOf; no query string: no secret)
 *   archived-<ts>.jsonl { path, size, reason, storageClass?, lastModified? } per archived object (the lines of
 *                       chunks/skipped.jsonl, reason `archived (<ArchiveStatus or StorageClass>)`)
 * `onProgress({ copied, ignored, missing, archived, failed, bytesDone, bytesTotal, filesTotal })` is called as objects end (at most every
 * `intervalMs`) and at the end; `onFailure(path, label)` for each failed object (see failureLabel). `redact` cleans an error message before it is written.
 * The attempt's throughput (see throughput.js, timed with `now`) is in run.json, the log and the report.
 * Returns { outcome, copied, ignored, missing, archived, failed, bytesCopied, throughput, files: { log, failed, archived } }; outcome is success,
 * partial (some objects failed) or interrupted (`signal` aborted before every object ended); throughput is null when
 * nothing was copied.
 */
export async function copyChunk({ records, concurrency, signal, copy, runDir, manifest = {}, sourceBase, destBase, onProgress, onFailure, redact = String, intervalMs = 250, now = Date.now }) {
  fs.mkdirSync(runDir, { recursive: true });
  const stamp = fileTimestamp();
  const logFile = path.join(runDir, `copy-${stamp}.log`);
  const failedFile = path.join(runDir, `failed-${stamp}.jsonl`);
  const archivedFile = path.join(runDir, `archived-${stamp}.jsonl`);
  const writeManifest = (m) => fs.writeFileSync(path.join(runDir, 'run.json'), `${JSON.stringify(m, null, 2)}\n`);
  const logLines = [];
  const log = (level, msg) => logLines.push(`${new Date().toISOString()} ${level.padEnd(5)} ${redact(msg)}`);
  const flushLog = () => {
    if (logLines.length > 0) fs.appendFileSync(logFile, `${logLines.splice(0).join('\n')}\n`);
  };
  const encoded = (p) => p.split('/').map(encodeURIComponent).join('/');
  const failedLines = [];
  const archivedLines = [];

  const counts = { copied: 0, ignored: 0, missing: 0, archived: 0, failed: 0, bytesDone: 0, bytesTotal: records.reduce((s, r) => s + (Number(r.size) || 0), 0), filesTotal: records.length };
  let bytesCopied = 0;
  const invalidNames = new Set();
  let lastReport = 0;
  const report = (force = false) => {
    if (!onProgress || (!force && Date.now() - lastReport < intervalMs)) return;
    lastReport = Date.now();
    onProgress({ ...counts });
  };

  const meter = new ThroughputMeter({ startedAt: now() });
  let throughput = null;
  const startedAt = new Date().toISOString();
  writeManifest({ ...manifest, startedAt, files: records.length, outcome: 'running' });
  log('INFO', `copying ${records.length} object(s), ${concurrency} at a time`);

  let next = 0;
  let ended = 0;
  const worker = async () => {
    while (!signal?.aborted && next < records.length) {
      const record = records[next++];
      const size = Number(record.size) || 0;
      try {
        const began = now();
        const { result, bytes, invalidMetadata = [], archiveStatus, ignoredCode } = await copy(record, { signal });
        invalidMetadata.forEach((n) => invalidNames.add(n));
        counts[result]++;
        if (result === 'copied') {
          bytesCopied += bytes;
          meter.object(bytes, began, now());
        }
        if (result === 'ignored' && ignoredCode) log('WARN', `ignored after ${ignoredCode}: the blob exists: ${record.path}`);
        if (result === 'missing') log('WARN', `missing at the source (deleted after the listing): ${record.path}`);
        if (result === 'archived') {
          log('WARN', `archived (${archiveStatus}, not restored): ${record.path}`);
          archivedLines.push(JSON.stringify({ path: record.path, size, reason: `archived (${archiveStatus})`, ...(record.storageClass ? { storageClass: record.storageClass } : {}), ...(record.lastModified ? { lastModified: record.lastModified } : {}) }));
        }
        counts.bytesDone += size;
        ended++;
      } catch (err) {
        if (signal?.aborted) break; // interrupted, not failed: copied again on the next attempt
        const failure = failureOf(err);
        counts.failed++;
        counts.bytesDone += size;
        ended++;
        failedLines.push(JSON.stringify({ relativePath: record.path, src: `${sourceBase}/${encoded(record.path)}`, dst: `${destBase}/${encoded(record.path)}`, ...failure, size }));
        const source = [failure.sourceStatus && `HTTP ${failure.sourceStatus}`, failure.sourceErrorCode].filter(Boolean).join(' ');
        const details = [failure.operation, failure.httpStatus && `HTTP ${failure.httpStatus}`, source && `source ${source}`].filter(Boolean).join(', ');
        log('ERROR', `${record.path}: ${failure.errorCode}${details ? ` (${details})` : ''}: ${err?.message ?? err}`);
        onFailure?.(record.path, failureLabel(failure));
      }
      if (logLines.length >= 100) flushLog();
      report();
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, records.length) }, worker));
  } finally {
    if (failedLines.length > 0) fs.writeFileSync(failedFile, `${failedLines.join('\n')}\n`);
    if (archivedLines.length > 0) fs.writeFileSync(archivedFile, `${archivedLines.join('\n')}\n`);
    if (invalidNames.size > 0) log('WARN', `metadata left out (not a valid Azure metadata name): ${[...invalidNames].sort().join(', ')}`);
    const outcome = ended < records.length ? 'interrupted' : counts.failed > 0 ? 'partial' : 'success';
    log('INFO', `${outcome}: copied ${counts.copied}, ignored ${counts.ignored} (already at the target), missing ${counts.missing}, ${counts.archived > 0 ? `archived ${counts.archived} (not restored), ` : ''}failed ${counts.failed}`);
    throughput = meter.finish(now());
    if (throughput) log('INFO', `throughput ${throughputText(throughput)}`);
    flushLog();
    writeManifest({ ...manifest, startedAt, finishedAt: new Date().toISOString(), files: records.length, outcome, copied: counts.copied, ignored: counts.ignored, missing: counts.missing, archived: counts.archived, failed: counts.failed, bytesCopied, throughput });
    report(true);
  }
  const outcome = ended < records.length ? 'interrupted' : counts.failed > 0 ? 'partial' : 'success';
  return {
    outcome,
    copied: counts.copied,
    ignored: counts.ignored,
    missing: counts.missing,
    archived: counts.archived,
    failed: counts.failed,
    bytesCopied,
    throughput,
    files: { log: logFile, failed: failedLines.length > 0 ? failedFile : null, archived: archivedLines.length > 0 ? archivedFile : null },
  };
}
