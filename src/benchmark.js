import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { buildSourceUrl, buildTargetBase, Redactor } from './urls.js';
import { EXIT, UsageError } from './errors.js';
import { fileTimestamp, formatBytes, formatCount, formatDuration } from './format.js';
import { askYesNo, outputRoot, readTarget, requireAwsCredentials, resolveSource } from './commands.js';
import { parseCount, parseSize } from './chunks.js';
import { DEFAULT_SIZE_CLASSES, rangeText, readSizeProfile } from './size-classes.js';
import { statusOf, withS3 } from './s3.js';
import { writeFileAtomic } from './files.js';
import { runOneMigration } from './migration.js';

/*
 * `benchmark`: measures a migration on generated data. It plans random files for each size class (as much data per
 * class as asked), uploads them from this machine to a new prefix of the bucket, <parent>/<timestamp>/<class>/000001.bin,
 * then runs one ordinary migration of that prefix with the same size classes and reports the upload and copy
 * throughput. At the end it offers to delete the objects it uploaded, when the keys may delete.
 *
 * It is the only command that writes to S3. It never replaces an object (a new prefix that must be empty, and
 * `If-None-Match: *` on every write) and deletes only the keys it uploaded, after the user said yes (or
 * --delete-after). Its record is <output-dir>/<timestamp>-benchmark/benchmark.json, beside benchmark.log; the
 * migration has its own folder, as any other.
 */

const KiB = 2 ** 10;
const MiB = 2 ** 20;
const GiB = 2 ** 30;
const TiB = 2 ** 40;
const CLI = 'blobshift';

export const BENCHMARK_PREFIX = 'blobshift-benchmark';
export const MIN_FILE_SIZE = KiB; // no empty objects
export const PUT_LIMIT = 64 * MiB; // larger objects go through a multipart upload
const MAX_PARTS = 10_000; // S3's limit of parts in a multipart upload
const PART_CONCURRENCY = 4; // parts of one object uploaded at once
export const UPLOAD_CONCURRENCY = 16;
export const LARGE_PLAN = TiB; // from this total, the plan warns and the wizard's confirmation defaults to No
const DELETE_BATCH = 1000; // keys per DeleteObjects
export const DELETE_CHECK_KEY = '.blobshift-delete-check';
const PROGRESS_INTERVAL_MS = 5000;
const STOP_AFTER = ['upload'];
const SUGGESTED = { 'very-small': GiB, small: 4 * GiB, medium: 8 * GiB, large: 16 * GiB, 'very-large': 0 };

/** The S3 functions the benchmark uses (see s3.js). */
const USES = ['listPage', 'putObject', 'createMultipartUpload', 'uploadPart', 'completeMultipartUpload', 'abortMultipartUpload', 'deleteObject', 'deleteObjects'];

/** A size without useless decimals: 1 KiB, 1.5 GiB. */
const sizeText = (bytes) => formatBytes(bytes).replace(/\.00 /, ' ');

const rate = (bytes, seconds) => `${formatBytes(bytes / Math.max(seconds, 0.001)).replace(/(\.\d)\d /, '$1 ')}/s`;

// ---------------------------------------------------------------- the plan

/** An amount of data: a size (parseSize), or 0. */
export function parseAmount(text, name) {
  if (/^\s*0+(\.0*)?\s*(b|kib|mib|gib|tib|pib)?\s*$/i.test(String(text))) return 0;
  return parseSize(text, name);
}

/**
 * `--data-per-class "very-small=1GiB,small=4GiB"`: the amount of data of each class, `{ [name]: bytes }`. Classes it
 * does not name get 0. Required: no hidden default uploads data.
 */
export function parseDataPerClass(text, classes) {
  const names = classes.map((c) => c.name);
  if (text === undefined || text === null || String(text).trim() === '') {
    throw new UsageError(`Missing --data-per-class: how much data to generate for each size class, e.g. --data-per-class "${names.slice(0, 2).map((n) => `${n}=1GiB`).join(',')}" (the classes are ${names.join(', ')}).`);
  }
  const amounts = Object.fromEntries(names.map((n) => [n, 0]));
  const seen = new Set();
  for (const entry of String(text).split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = /^([^=]+)=(.*)$/.exec(entry);
    if (!m) throw new UsageError(`Invalid --data-per-class entry "${entry}": use class=size, e.g. small=4GiB.`);
    const name = m[1].trim();
    if (!names.includes(name)) throw new UsageError(`--data-per-class: unknown size class "${name}" (the classes are ${names.join(', ')}).`);
    if (seen.has(name)) throw new UsageError(`--data-per-class: the class "${name}" is given twice.`);
    seen.add(name);
    amounts[name] = parseAmount(m[2], `amount of class "${name}" in --data-per-class`);
  }
  return amounts;
}

/** The text of `--data-per-class` for amounts typed as texts (`{ [name]: text }`), leaving out the classes at 0. */
export const dataPerClassText = (texts) => Object.entries(texts).filter(([, t]) => parseAmount(t, 'amount') > 0).map(([n, t]) => `${n}=${String(t).trim()}`).join(',');

/** The suggested amounts: 1, 4, 8, 16 GiB and 0 for the default classes; 1 GiB for a class of a profile, 0 for its last. */
export function suggestedAmounts(classes) {
  const defaults = classes.length === DEFAULT_SIZE_CLASSES.length && classes.every((c, i) => c.name === DEFAULT_SIZE_CLASSES[i].name && c.below === DEFAULT_SIZE_CLASSES[i].below);
  return Object.fromEntries(classes.map((c, i) => [c.name, defaults ? SUGGESTED[c.name] : i === classes.length - 1 ? 0 : GiB]));
}

/** The sizes the files of class `i` are drawn from: `low` ≤ size < `high`; the last class goes up to twice its lower bound. */
export function classBounds(classes, i) {
  const low = Math.max(MIN_FILE_SIZE, i > 0 ? classes[i - 1].below : 0);
  return { low, high: classes[i].below ?? 2 * low };
}

/** A seeded generator of numbers in [0, 1) (mulberry32): the same seed gives the same plan. */
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** A seed from --seed: a whole number from 0 to 2^32 - 1. */
export function parseSeed(value) {
  const seed = parseCount(value, '--seed', 0);
  if (seed >= 2 ** 32) throw new UsageError(`Invalid --seed "${value}": at most ${2 ** 32 - 1}.`);
  return seed;
}

/** The part size of a multipart upload of `size` bytes: at least `putLimit`, and at most 10,000 parts. */
const partSizeOf = (size, putLimit = PUT_LIMIT) => Math.max(putLimit, Math.ceil(size / MAX_PARTS));

/** The S3 write requests of an object: one PutObject, or CreateMultipartUpload, its parts and CompleteMultipartUpload. */
const requestsOf = (size) => (size <= PUT_LIMIT ? 1 : Math.ceil(size / partSizeOf(size)) + 2);

/**
 * The files of a benchmark: for each class, sizes drawn log-uniformly between its bounds (classBounds) until the next
 * would pass its amount; the last one is trimmed to what is left when that still fits in the class.
 * Returns `{ bucket, prefix, seed, classes, objects: [{ key, size, sizeClass }], byClass: { [name]: { amount, files,
 * bytes, low, high, min?, max? } }, files, bytes, requests }`; keys are <prefix>/<class>/000001.bin, ...
 */
export function planBenchmark({ classes, amounts, seed, bucket = '', prefix = '' }) {
  const random = seeded(seed);
  const objects = [];
  const byClass = {};
  classes.forEach((c, i) => {
    const { low, high } = classBounds(classes, i);
    const amount = amounts[c.name] ?? 0;
    const sizes = [];
    let total = 0;
    while (high > low && total < amount) {
      const drawn = Math.floor(Math.exp(Math.log(low) + random() * (Math.log(high) - Math.log(low))));
      const size = Math.min(high - 1, Math.max(low, drawn));
      if (total + size > amount) {
        const rest = amount - total;
        if (rest >= low) {
          sizes.push(rest);
          total += rest;
        }
        break;
      }
      sizes.push(size);
      total += size;
    }
    const width = Math.max(6, String(sizes.length).length);
    let [min, max] = [Infinity, 0];
    sizes.forEach((size, n) => {
      objects.push({ key: `${prefix ? `${prefix}/` : ''}${c.name}/${String(n + 1).padStart(width, '0')}.bin`, size, sizeClass: c.name });
      [min, max] = [Math.min(min, size), Math.max(max, size)];
    });
    byClass[c.name] = { amount, files: sizes.length, bytes: total, low, high, ...(sizes.length > 0 ? { min, max } : {}) };
  });
  const bytes = objects.reduce((s, o) => s + o.size, 0);
  const requests = objects.reduce((s, o) => s + requestsOf(o.size), 0);
  return { bucket, prefix, seed, classes, objects, byClass, files: objects.length, bytes, requests };
}

/** The plan as lines: the header, one line per class, the total and the warnings. */
export function planLines(plan) {
  const { classes, byClass } = plan;
  const nameWidth = Math.max(...classes.map((c) => c.name.length), 'Total'.length) + 2;
  const ranges = classes.map((c, i) => rangeText(classes, i));
  const rangeWidth = Math.max(...ranges.map((r) => r.length)) + 2;
  const row = (name, range, amount, rest) => `  ${name.padEnd(nameWidth)}${range.padEnd(rangeWidth)}${amount.padStart(10)}  ${rest}`;
  const lines = [`Benchmark plan: s3://${plan.bucket}/${plan.prefix}/ (seed ${plan.seed})`];
  const warnings = [];
  classes.forEach((c, i) => {
    const b = byClass[c.name];
    const files = b.files > 0 ? `${formatCount(b.files).padStart(9)} files   ${sizeText(b.min)} – ${sizeText(b.max)}` : '-'.padStart(9);
    lines.push(row(c.name, ranges[i], formatBytes(b.bytes), files));
    if (b.amount > 0 && b.files === 0) warnings.push(`  Warning: ${c.name}: ${sizeText(b.amount)} is less than its smallest file (${sizeText(b.low)}): no file.`);
  });
  lines.push(row('Total', '', formatBytes(plan.bytes), `${formatCount(plan.files).padStart(9)} files, about ${formatCount(plan.requests)} S3 write requests`));
  if (plan.bytes >= LARGE_PLAN) warnings.push(`  Warning: ${sizeText(plan.bytes)} is a large upload: it goes up from this machine, and is stored (and billed) in S3 until removed.`);
  return [...lines, ...warnings];
}

// ---------------------------------------------------------------- the upload

/** Refuses a prefix that holds anything: the benchmark only writes new objects. */
export async function checkEmptyPrefix(s3, plan) {
  const page = await s3.listPage({ Bucket: plan.bucket, Prefix: `${plan.prefix}/`, MaxKeys: 1 });
  if ((page.Contents ?? []).length > 0) {
    throw new UsageError(`s3://${plan.bucket}/${plan.prefix}/ is not empty: the benchmark only writes to a new prefix. Run it again (a new timestamp), or choose another --source-prefix.`);
  }
}

const abortError = () => Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });

/**
 * Uploads the objects of `plan`, `concurrency` at once: a PutObject up to `putLimit` bytes, a multipart upload above
 * (parts of partSizeOf, 4 at once). The bodies are slices of one random buffer, at an offset that differs per object:
 * nothing is written to the local disk. The first failure stops the upload, as does `signal` (Ctrl+C); the multipart
 * uploads in flight are then aborted, so no part stays billed. `onProgress({ files, bytes, totalFiles, totalBytes,
 * startedAt })` follows the objects and parts as they end.
 * Returns `{ outcome: success | failed | interrupted, files, bytes, keys, startedAt, finishedAt, error? }`; `keys` are
 * those of the objects uploaded.
 */
export async function uploadBenchmark({ s3, plan, concurrency = UPLOAD_CONCURRENCY, signal, onProgress, putLimit = PUT_LIMIT }) {
  await checkEmptyPrefix(s3, plan);
  const startedAt = new Date();
  const { objects } = plan;
  const largest = objects.reduce((max, o) => Math.max(max, o.size <= putLimit ? o.size : partSizeOf(o.size, putLimit)), 0);
  const random = crypto.randomBytes(largest);
  const body = (n, length) => {
    const room = random.length - length;
    const offset = room > 0 ? (n * 7919) % (room + 1) : 0;
    return random.subarray(offset, offset + length);
  };
  const stop = new AbortController();
  const onAbort = () => stop.abort();
  if (signal?.aborted) stop.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const state = { files: 0, bytes: 0, totalFiles: objects.length, totalBytes: plan.bytes, startedAt };
  const uploaded = [];
  let error = null;

  const multipart = async (o, n) => {
    const partSize = partSizeOf(o.size, putLimit);
    const count = Math.ceil(o.size / partSize);
    const uploadId = await s3.createMultipartUpload(o.key, { signal: stop.signal });
    try {
      const parts = new Array(count);
      let next = 0;
      let failed = false;
      const worker = async () => {
        while (next < count && !failed) {
          if (stop.signal.aborted) throw abortError();
          const i = next++;
          const length = Math.min(partSize, o.size - i * partSize);
          try {
            parts[i] = { PartNumber: i + 1, ETag: await s3.uploadPart(o.key, uploadId, i + 1, body(n + i, length), { signal: stop.signal }) };
          } catch (err) {
            failed = true; // no other part of it is started
            throw err;
          }
          state.bytes += length;
          onProgress?.(state);
        }
      };
      // Every part ends before the upload is aborted, so none lands after it.
      const results = await Promise.allSettled(Array.from({ length: Math.min(PART_CONCURRENCY, count) }, worker));
      const rejected = results.find((r) => r.status === 'rejected');
      if (rejected) throw rejected.reason;
      await s3.completeMultipartUpload(o.key, uploadId, parts, { signal: stop.signal });
    } catch (err) {
      await s3.abortMultipartUpload(o.key, uploadId).catch(() => {}); // no signal: it must run after Ctrl+C too
      throw err;
    }
  };

  let next = 0;
  const worker = async () => {
    while (!stop.signal.aborted && next < objects.length) {
      const n = next++;
      const o = objects[n];
      try {
        if (o.size <= putLimit) {
          await s3.putObject(o.key, body(n, o.size), { signal: stop.signal });
          state.bytes += o.size;
        } else {
          await multipart(o, n);
        }
      } catch (err) {
        if (!stop.signal.aborted) error = err; // the first failure; the errors after it come from the stop
        stop.abort();
        return;
      }
      uploaded.push(o);
      state.files++;
      onProgress?.(state);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, objects.length) }, worker));
  signal?.removeEventListener('abort', onAbort);
  const outcome = error ? 'failed' : signal?.aborted ? 'interrupted' : 'success';
  return {
    outcome,
    files: uploaded.length,
    bytes: uploaded.reduce((s, o) => s + o.size, 0),
    keys: uploaded.map((o) => o.key),
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    ...(error ? { error: error.message ?? String(error) } : {}),
  };
}

// ---------------------------------------------------------------- the clean-up

/**
 * Whether the keys may delete in the benchmark prefix: a DeleteObject of a key that does not exist, which S3 answers
 * with 204 when s3:DeleteObject is allowed and 403 AccessDenied when it is not, touching no object.
 * `{ result: allowed | denied | unknown, reason? }`; `unknown` (any other error) is treated as denied.
 */
export async function canDelete(s3, prefix) {
  try {
    await s3.deleteObject(`${prefix}/${DELETE_CHECK_KEY}`);
    return { result: 'allowed' };
  } catch (err) {
    if (statusOf(err) === 403 || err?.name === 'AccessDenied') return { result: 'denied' };
    return { result: 'unknown', reason: `${err?.name ?? 'Error'}: ${err?.message ?? err}` };
  }
}

/** Deletes exactly `keys` (DeleteObjects, 1,000 keys per request): `{ deleted, failed, codes }`. */
export async function cleanupBenchmark({ s3, keys }) {
  let deleted = 0;
  const failed = [];
  for (let i = 0; i < keys.length; i += DELETE_BATCH) {
    const batch = keys.slice(i, i + DELETE_BATCH);
    try {
      const errors = await s3.deleteObjects(batch);
      failed.push(...errors);
      deleted += batch.length - errors.length;
    } catch (err) {
      failed.push(...batch.map((key) => ({ key, code: err?.name ?? 'Error' })));
    }
  }
  return { deleted, failed: failed.length, codes: [...new Set(failed.map((f) => f.code))] };
}

// ---------------------------------------------------------------- benchmark

/** The size classes: --size-profile, or the defaults (or `opts.sizeClasses`, already resolved). No uniform chunking. */
function benchmarkClasses(opts) {
  for (const [key, flag] of [['chunkFiles', '--chunk-files'], ['concurrency', '--concurrency']]) {
    if (opts[key] !== undefined) throw new UsageError(`${flag} does not apply to benchmark: its plan needs size classes (the defaults, or --size-profile).`);
  }
  if (opts.sizeClasses) return opts.sizeClasses;
  if (opts.sizeProfile !== undefined) return readSizeProfile(path.resolve(String(opts.sizeProfile)));
  return DEFAULT_SIZE_CLASSES.map((c) => ({ ...c }));
}

/** The options of migrate that a benchmark refuses, since its migration is always a new, full one. */
const REFUSED = [['migration', '--migration'], ['lastCopyDate', '--last-copy-date'], ['repeat', '--repeat'], ['repeatUntil', '--repeat-until'], ['repeatMax', '--repeat-max'], ['overwriteModified', '--overwrite-modified']];

/** `aws s3 rm` of the benchmark prefix: what removes the objects by hand. */
const removeCommand = (plan) => `aws s3 rm "s3://${plan.bucket}/${plan.prefix}/" --recursive`;

/**
 * `benchmark`: plan, confirm, upload, migrate, report, clean up (see the top of this file). Returns the exit code: the
 * migration's, 2 when the upload failed, 130 when it was interrupted, 0 after --dry-run, a "no", or --stop-after upload.
 *   opts.confirm(question, { initial })   asks a yes/no question (the wizard); default: on a terminal, y/N
 *   opts.showPlan(lines)                  shows the plan (the wizard's note); default: printed
 *   opts.view, opts.makeView              the view of the migration (see migrateCommand)
 * Test hooks: `opts.s3`, `opts.container`, `opts.abortSignal` (as Ctrl+C, for the upload and the migration),
 * `opts.putLimit` (the size above which an upload is multipart).
 */
export async function benchmarkCommand(opts, out = process.stdout) {
  const redactor = new Redactor();
  for (const [key, flag] of REFUSED) if (opts[key] !== undefined && opts[key] !== false) throw new UsageError(`${flag} does not apply to benchmark: it migrates a new prefix once.`);
  if (opts.stopAfter !== undefined && !STOP_AFTER.includes(opts.stopAfter)) throw new UsageError(`Invalid --stop-after "${opts.stopAfter}" for benchmark: use upload (upload the files and stop, to migrate them later).`);
  const stopAfter = opts.stopAfter;
  const source = resolveSource({ sourceBucket: opts.sourceBucket, sourcePrefix: opts.sourcePrefix });
  const bucket = source.bucket;
  buildSourceUrl(bucket, '', opts.sourceRegion); // checks the region
  const classes = benchmarkClasses(opts);
  const amounts = parseDataPerClass(opts.dataPerClass, classes);
  const seed = opts.seed === undefined ? crypto.randomInt(0, 2 ** 31) : parseSeed(opts.seed);
  const concurrency = opts.uploadConcurrency === undefined ? UPLOAD_CONCURRENCY : parseCount(opts.uploadConcurrency, '--upload-concurrency');
  const confirm = opts.confirm ?? (process.stdin.isTTY ? (question) => askYesNo(`${question} [y/N] `) : null);
  if (!opts.dryRun && !opts.yes && !confirm) throw new UsageError('No terminal to confirm the upload: pass --yes to upload without the question (--dry-run shows the plan).');

  const startedAt = new Date();
  const ts = fileTimestamp(startedAt);
  const prefix = [source.prefix || BENCHMARK_PREFIX, ts].join('/');
  const plan = planBenchmark({ classes, amounts, seed, bucket, prefix });
  if (plan.files === 0) throw new UsageError('The plan has no file: give at least one class, with --data-per-class, at least the size of its smallest file.');

  // The migration of the benchmark prefix, checked now (a dry run creates nothing) so that a bad option fails before the upload.
  const { dataPerClass, seed: _seed, uploadConcurrency, deleteAfter, stopAfter: _stop, sizeProfile, yes, confirm: _confirm, showPlan, dryRun, putLimit, ...passed } = opts;
  const migrateOpts = { ...passed, sourceBucket: bucket, sourcePrefix: prefix, sizeClasses: classes };
  let target = null;
  if (!stopAfter) {
    target = readTarget(opts, redactor, out);
    await runOneMigration({ ...migrateOpts, dryRun: true }, { write() {} });
  }
  const to = stopAfter ? 'kept in S3 to migrate later (--stop-after upload)' : `then migrated to ${buildTargetBase(target, prefix)}/`;
  const show = (lines) => (opts.showPlan ? opts.showPlan(lines) : out.write(lines.map((l) => `${l}\n`).join('')));

  if (opts.dryRun) {
    show([...planLines(plan), `The files would be uploaded from this machine (needs s3:PutObject), ${to}.`, 'Dry run: nothing is uploaded. Whether the keys may delete the objects (s3:DeleteObject) is checked when it runs.']);
    return EXIT.OK;
  }

  requireAwsCredentials(redactor);
  const s3 = await withS3(opts, { bucket, region: opts.sourceRegion, maxSockets: concurrency * PART_CONCURRENCY + 8 }, USES);
  try {
    await checkEmptyPrefix(s3, plan);
    const check = await canDelete(s3, prefix);
    const cleanupText = {
      allowed: 's3:DeleteObject is allowed, so you will be offered to delete these objects from S3 at the end.',
      denied: `s3:DeleteObject is not allowed for these keys: the objects stay; remove them later with ${removeCommand(plan)}`,
      unknown: `whether s3:DeleteObject is allowed could not be checked (${check.reason}): the objects stay; remove them later with ${removeCommand(plan)}`,
    }[check.result];
    show([...planLines(plan), `The files are uploaded from this machine (needs s3:PutObject), ${to}.`, `Clean up: ${stopAfter && check.result === 'allowed' ? `the objects stay for later migrations; remove them later with ${removeCommand(plan)}` : cleanupText}`]);
    if (!opts.yes && !(await confirm(`Upload ${sizeText(plan.bytes)} to S3?`, { initial: plan.bytes < LARGE_PLAN }))) {
      out.write('Nothing uploaded.\n');
      return EXIT.OK;
    }

    // ---- the record and the log
    const dir = path.join(outputRoot(opts), `${ts}-benchmark`);
    fs.mkdirSync(dir, { recursive: true });
    const recordFile = path.join(dir, 'benchmark.json');
    const record = {
      kind: 'benchmark',
      startedAt: startedAt.toISOString(),
      bucket,
      prefix,
      region: opts.sourceRegion ?? s3.region ?? '',
      seed,
      sizeClasses: classes,
      plan: Object.fromEntries(classes.map((c) => [c.name, { amount: plan.byClass[c.name].amount, files: plan.byClass[c.name].files, bytes: plan.byClass[c.name].bytes }])),
      upload: { outcome: 'running', files: 0, bytes: 0 },
      cleanup: { check: check.result, allowed: check.result === 'allowed', deleted: 0, failed: 0 },
    };
    const save = () => writeFileAtomic(recordFile, `${JSON.stringify(record, null, 2)}\n`);
    save();
    const logStream = fs.createWriteStream(path.join(dir, 'benchmark.log'), { flags: 'a' });
    const log = (line) => logStream.write(`${new Date().toISOString()} ${redactor.redact(line)}\n`);
    const say = (line) => {
      log(line);
      out.write(`${line}\n`);
    };
    planLines(plan).forEach(log);
    log(`clean up: ${check.result}${check.reason ? ` (${check.reason})` : ''}`);

    try {
      // ---- the upload
      const abort = new AbortController();
      opts.abortSignal?.addEventListener('abort', () => abort.abort(), { once: true });
      if (opts.abortSignal?.aborted) abort.abort();
      const onSigint = () => {
        if (abort.signal.aborted) return;
        say('Interrupt received - stopping the upload and aborting the multipart uploads in flight...');
        abort.abort();
      };
      process.on('SIGINT', onSigint);
      say(`Uploading ${formatCount(plan.files)} files (${sizeText(plan.bytes)}), ${concurrency} at once...`);
      let lastShown = Date.now();
      const progress = (st) => {
        const now = Date.now();
        if (now - lastShown < PROGRESS_INTERVAL_MS) return;
        lastShown = now;
        const seconds = (now - st.startedAt.getTime()) / 1000;
        const left = st.bytes > 0 ? ((st.totalBytes - st.bytes) * seconds) / st.bytes : NaN;
        say(`  Upload  ${formatCount(st.files)}/${formatCount(st.totalFiles)} files, ${sizeText(st.bytes)} of ${sizeText(st.totalBytes)}, ${rate(st.bytes, seconds)}, about ${formatDuration(left)} left`);
      };
      let upload;
      try {
        upload = await uploadBenchmark({ s3, plan, concurrency, signal: abort.signal, onProgress: progress, putLimit });
      } finally {
        process.off('SIGINT', onSigint);
      }
      const { keys, ...uploadRecord } = upload;
      record.upload = uploadRecord;
      save();
      const uploadSeconds = (Date.parse(upload.finishedAt) - Date.parse(upload.startedAt)) / 1000;
      const uploadLine = `  Upload     ${formatCount(upload.files)} files, ${sizeText(upload.bytes)} in ${formatDuration(uploadSeconds)} (${rate(upload.bytes, uploadSeconds)}), from this machine`;

      if (upload.outcome !== 'success') {
        say(upload.outcome === 'failed' ? `Upload failed: ${redactor.redact(upload.error)}` : 'Upload interrupted.');
        say(uploadLine);
        say(`${formatCount(upload.files)} object(s) were uploaded and stay in S3 (a benchmark is not continued: run it again). Remove them with:`);
        say(`  ${removeCommand(plan)}`);
        return upload.outcome === 'failed' ? EXIT.FAILED : EXIT.INTERRUPTED;
      }

      const again = `${CLI} migrate --source-bucket ${bucket} --source-prefix ${prefix}${opts.sourceRegion ? ` --source-region ${opts.sourceRegion}` : ''} --target-sas-url "<container>/<new-dir>?<sas>"`;
      if (stopAfter) {
        [`Benchmark ${ts}`, uploadLine, `  Record     ${recordFile}`, '  Migrate    the data, each time to a new target directory (existing blobs are skipped):', `             ${again}`, `The objects stay in S3 for later migrations. Remove them with: ${removeCommand(plan)}`].forEach(say);
        return EXIT.OK;
      }

      // ---- the migration
      say(`Migrating s3://${bucket}/${prefix}/ to ${buildTargetBase(target, prefix)}/...`);
      const migration = await runOneMigration({ ...migrateOpts, sourceRegion: opts.sourceRegion ?? (s3.region || undefined) }, out);
      const { m } = migration;
      const sum = (field) => m.chunks.reduce((s, c) => s + (Number(c[field]) || 0), 0);
      const elapsedMs = Date.parse(m.finishedAt ?? new Date().toISOString()) - Date.parse(m.startedAt);
      record.migration = { dir: migration.dir, outcome: migration.outcome, elapsedSeconds: Math.round(elapsedMs / 1000), copied: sum('copied'), bytesCopied: sum('bytesCopied') };
      save();

      say('');
      say(`Benchmark ${ts}`);
      say(uploadLine);
      say(`  Migration  ${migration.outcome}: ${formatCount(record.migration.copied)} copied, ${sizeText(record.migration.bytesCopied)} in ${formatDuration(elapsedMs / 1000)} (${rate(record.migration.bytesCopied, elapsedMs / 1000)}), listing included`);
      const nameWidth = Math.max(...classes.map((c) => c.name.length)) + 1;
      for (const c of classes) {
        const b = plan.byClass[c.name];
        if (b.files === 0) continue;
        const rates = m.chunks.filter((ch) => ch.sizeClass === c.name && ch.throughput?.bytesPerSecond).map((ch) => ch.throughput.bytesPerSecond);
        const avg = rates.length > 0 ? `   chunks avg ${rate(rates.reduce((s, r) => s + r, 0) / rates.length, 1)}` : '';
        say(`  ${c.name.padEnd(Math.max(nameWidth, 10))}${formatCount(b.files).padStart(8)} files ${sizeText(b.bytes).padStart(11)}${avg}`);
      }
      say(`  Record     ${recordFile}`);
      say('  Again      migrate the same data to a new target directory:');
      say(`             ${again}`);

      // ---- the clean-up
      const objectsText = `${formatCount(keys.length)} benchmark objects (${sizeText(upload.bytes)})`;
      if (migration.outcome !== 'success') {
        say(`The ${objectsText} stay in S3: continuing the migration needs them. Continue it first (${CLI} migrate --migration "${migration.dir}"), then remove them with:`);
        say(`  ${removeCommand(plan)}`);
      } else if (check.result !== 'allowed') {
        say(`The ${objectsText} stay in S3: ${check.result === 'denied' ? 's3:DeleteObject is not allowed for these keys' : 'whether s3:DeleteObject is allowed could not be checked'}. Remove them with:`);
        say(`  ${removeCommand(plan)}`);
      } else {
        let remove = Boolean(opts.deleteAfter);
        if (!remove && confirm) {
          out.write('On a versioned bucket, the deleted objects stay as noncurrent versions (still billed) until its lifecycle rules remove them.\n');
          remove = await confirm(`Delete the ${objectsText} from s3://${bucket}/${prefix}/?`, { initial: false });
        } else if (!remove) {
          say(`No terminal to ask: the ${objectsText} stay in S3 (--delete-after deletes them). Remove them with:`);
          say(`  ${removeCommand(plan)}`);
        }
        if (remove) {
          const result = await cleanupBenchmark({ s3, keys });
          Object.assign(record.cleanup, { deleted: result.deleted, failed: result.failed });
          save();
          say(`  Deleted ${formatCount(result.deleted)} objects from S3. The copies in the container stay.`);
          if (result.failed > 0) {
            say(`  ${formatCount(result.failed)} object(s) could not be deleted (${result.codes.join(', ')}). Remove them with:`);
            say(`  ${removeCommand(plan)}`);
          }
        } else if (confirm) {
          say(`The ${objectsText} stay in S3. Remove them later with: ${removeCommand(plan)}`);
        }
      }
      return migration.code;
    } finally {
      await new Promise((resolve) => logStream.end(resolve));
    }
  } finally {
    s3.destroy?.();
  }
}
