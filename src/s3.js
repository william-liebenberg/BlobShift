import { loadSdk } from './sdk.js';
import { UsageError } from './errors.js';

/*
 * S3 access: the listing, the HEAD of each object and the presigned GET URLs that Azure reads the objects from; and,
 * for the benchmark only (see benchmark.js), the writes of new objects and the deletion of those it wrote.
 *
 *   const s3 = await createS3({ bucket, region, maxSockets });
 *   s3.region                          the region the URLs are signed for (--source-region, or HeadBucket's answer)
 *   await s3.listPage(params, opts)    a ListObjectsV2 response
 *   await s3.headObject(key, opts)     a HeadObject response, or null when the object does not exist (404)
 *   await s3.presignGet(key)           a GET URL for the object, valid for an hour; a secret: never logged
 *
 *   await s3.putObject(key, body, opts)                         PutObject of a Buffer
 *   await s3.createMultipartUpload(key, opts)                   the UploadId of a new multipart upload
 *   await s3.uploadPart(key, uploadId, partNumber, body, opts)  the ETag of the part
 *   await s3.completeMultipartUpload(key, uploadId, parts, opts)   parts: [{ PartNumber, ETag }]
 *   await s3.abortMultipartUpload(key, uploadId, opts)          drops the parts uploaded (no orphan parts stay billed)
 *   await s3.deleteObject(key, opts)                            DeleteObject (204 also when the key does not exist)
 *   await s3.deleteObjects(keys, opts)                          DeleteObjects of at most 1,000 keys: the keys that
 *                                                               failed, [{ key, code }]
 *
 * PutObject and CompleteMultipartUpload send `If-None-Match: *`: S3 refuses to replace an object that exists, which
 * is an error that names the key (ObjectExistsError).
 *
 * `opts.signal` (an AbortSignal) cancels the request. `withS3(opts, ...)` lets a test replace any of these (`opts.s3`).
 */

export const PRESIGN_SECONDS = 3600;

export const statusOf = (err) => err?.$metadata?.httpStatusCode ?? err?.$response?.statusCode;

/** A write refused because the key exists (412 PreconditionFailed of `If-None-Match: *`). */
export class ObjectExistsError extends Error {
  constructor(bucket, key) {
    super(`s3://${bucket}/${key} already exists: S3 refused to replace it (412 PreconditionFailed).`);
    this.key = key;
  }
}

/** The region of a bucket, from HeadBucket (its BucketRegion, or the x-amz-bucket-region header of a redirect). */
async function bucketRegion(sdk, client, bucket) {
  try {
    const head = await client.send(new sdk.HeadBucketCommand({ Bucket: bucket }));
    if (head.BucketRegion) return head.BucketRegion;
  } catch (err) {
    const region = err?.$response?.headers?.['x-amz-bucket-region'];
    if (region) return region;
    throw new UsageError(`Cannot find the region of bucket "${bucket}" (HeadBucket: ${err?.name ?? err?.message ?? err}${statusOf(err) ? `, HTTP ${statusOf(err)}` : ''}): check the credentials, or pass --source-region.`);
  }
  throw new UsageError(`S3 did not say the region of bucket "${bucket}": pass --source-region.`);
}

/**
 * The real S3 access, with the AWS SDK. `maxSockets` sizes the HTTPS agent: the connections open at once (the SDK's
 * default of 50 would queue most HEAD requests when many objects are copied at once), and the idle ones kept for the
 * next requests (Node's default of 256 closes the others and opens them again, a TLS handshake each). Without `region`
 * the bucket's region is looked up, unless `lookupRegion` is false (a listing only: the SDK follows the region
 * redirects itself).
 */
export async function createS3({ bucket, region, maxSockets = 50, lookupRegion = true }) {
  const sdk = await loadSdk('@aws-sdk/client-s3');
  const requestHandler = { httpsAgent: { keepAlive: true, maxSockets, maxFreeSockets: maxSockets } };
  const make = (r) => new sdk.S3Client({ region: r, followRegionRedirects: true, requestHandler });
  let resolved = region || '';
  if (!resolved && lookupRegion) resolved = await bucketRegion(sdk, make(process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1'), bucket);
  const client = make(resolved || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1');
  let presigner = null;
  const send = (command, signal) => client.send(command, { abortSignal: signal });
  /** Sends a write that must not replace an object: a 412 becomes an ObjectExistsError. */
  const create = async (key, command, signal) => {
    try {
      return await send(command, signal);
    } catch (err) {
      if (statusOf(err) === 412 || err?.name === 'PreconditionFailed') throw new ObjectExistsError(bucket, key);
      throw err;
    }
  };
  return {
    region: resolved,
    listPage: (params, { signal } = {}) => client.send(new sdk.ListObjectsV2Command(params), { abortSignal: signal }),
    async headObject(key, { signal } = {}) {
      try {
        return await client.send(new sdk.HeadObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: signal });
      } catch (err) {
        if (statusOf(err) === 404 || err?.name === 'NotFound' || err?.name === 'NoSuchKey') return null;
        throw err;
      }
    },
    async presignGet(key) {
      presigner ??= await loadSdk('@aws-sdk/s3-request-presigner');
      return presigner.getSignedUrl(client, new sdk.GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: PRESIGN_SECONDS });
    },
    putObject: (key, body, { signal } = {}) => create(key, new sdk.PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentLength: body.length, IfNoneMatch: '*' }), signal),
    async createMultipartUpload(key, { signal } = {}) {
      return (await send(new sdk.CreateMultipartUploadCommand({ Bucket: bucket, Key: key }), signal)).UploadId;
    },
    async uploadPart(key, uploadId, partNumber, body, { signal } = {}) {
      return (await send(new sdk.UploadPartCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumber: partNumber, Body: body, ContentLength: body.length }), signal)).ETag;
    },
    completeMultipartUpload: (key, uploadId, parts, { signal } = {}) =>
      create(key, new sdk.CompleteMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId, MultipartUpload: { Parts: parts }, IfNoneMatch: '*' }), signal),
    abortMultipartUpload: (key, uploadId, { signal } = {}) => send(new sdk.AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }), signal),
    deleteObject: (key, { signal } = {}) => send(new sdk.DeleteObjectCommand({ Bucket: bucket, Key: key }), signal),
    async deleteObjects(keys, { signal } = {}) {
      const answer = await send(new sdk.DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true } }), signal);
      return (answer.Errors ?? []).map((e) => ({ key: e.Key, code: e.Code }));
    },
    destroy: () => client.destroy(),
  };
}

/**
 * The S3 access of a command: `opts.s3` (a test hook) is an object with any of the functions above and region; what
 * it does not replace comes from the real client. `uses` names the functions the command needs: when the
 * hook has all of them, no real client is made.
 */
export async function withS3(opts, settings, uses = ['listPage', 'headObject', 'presignGet']) {
  const hook = opts.s3;
  if (hook && uses.every((k) => typeof hook[k] === 'function')) return { destroy() {}, ...hook, region: settings.region || hook.region || '' };
  const real = await createS3(settings);
  return { ...real, ...(hook ?? {}) };
}
