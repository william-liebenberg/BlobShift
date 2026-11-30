import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { UsageError } from '../src/errors.js';
import { DEFAULT_SIZE_CLASSES } from '../src/size-classes.js';
import {
  benchmarkCommand, canDelete, classBounds, cleanupBenchmark, DELETE_CHECK_KEY, parseDataPerClass, planBenchmark, planLines, suggestedAmounts, uploadBenchmark,
} from '../src/benchmark.js';
import { readMigration } from '../src/migration.js';
import { fakeContainer, fakeS3, httpError } from './fakes.js';

const SAS = 'https://acct.blob.core.windows.net/cont?sv=2022-11-02&sp=racwl&se=2099-01-01T00:00:00Z&sig=SECRETSIG123';
const KiB = 2 ** 10;
const MiB = 2 ** 20;
const GiB = 2 ** 30;
const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'blobshift.js');

/** Two small classes, so that the tests upload little: tiny (1 KiB – < 4 KiB) and big (4 KiB – 8 KiB). */
const SMALL_CLASSES = [
  { name: 'tiny', below: 4 * KiB, chunkFiles: 10, concurrency: 4 },
  { name: 'big', chunkFiles: 5, concurrency: 2 },
];

const sink = () => {
  const chunks = [];
  return { isTTY: false, write: (c) => chunks.push(String(c)), text: () => chunks.join('') };
};

/** A fresh output folder, a fake bucket and container, and the options of a benchmark of the small classes. */
function setup(objects = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blobshift-bench-'));
  Object.assign(process.env, { AWS_ACCESS_KEY_ID: 'AKIATESTTESTTEST', AWS_SECRET_ACCESS_KEY: 'awssecretawssecretawssecret' });
  delete process.env.AWS_SESSION_TOKEN;
  const s3 = fakeS3(objects);
  const container = fakeContainer(s3);
  const base = { outputDir: dir, targetSasUrl: SAS, sourceBucket: 'bkt', sourceRegion: 'ap-southeast-2', s3, container, sizeClasses: SMALL_CLASSES, dataPerClass: 'tiny=40KiB,big=60KiB', seed: '7', yes: true, putLimit: 5 * KiB };
  const benchDir = () => fs.readdirSync(dir).filter((f) => f.endsWith('-benchmark')).map((f) => path.join(dir, f))[0];
  const record = () => JSON.parse(fs.readFileSync(path.join(benchDir(), 'benchmark.json'), 'utf8'));
  return { dir, s3, container, base, benchDir, record };
}

/** The keys of the objects a run of `setup` planned (the ones under the benchmark prefix). */
const benchmarkKeys = (s3) => [...s3.store.keys()].filter((k) => k.startsWith('blobshift-benchmark/'));

/** Runs `fn` with process.stdin.isTTY set to `value`. */
async function withStdinTty(value, fn) {
  const saved = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true, writable: true });
  try {
    return await fn();
  } finally {
    if (saved) Object.defineProperty(process.stdin, 'isTTY', saved);
    else delete process.stdin.isTTY;
  }
}

// ------------------------------------------------------------- the plan

test('planBenchmark: the same seed gives the same plan; sizes in their class; each total at most its amount and within one file of it', () => {
  const amounts = { 'very-small': 64 * MiB, small: 512 * MiB, medium: 4 * GiB, large: 8 * GiB, 'very-large': 0 };
  const plan = planBenchmark({ classes: DEFAULT_SIZE_CLASSES, amounts, seed: 48213, bucket: 'bkt', prefix: 'p/ts' });
  assert.deepEqual(planBenchmark({ classes: DEFAULT_SIZE_CLASSES, amounts, seed: 48213, bucket: 'bkt', prefix: 'p/ts' }), plan);
  assert.notDeepEqual(planBenchmark({ classes: DEFAULT_SIZE_CLASSES, amounts, seed: 48214, bucket: 'bkt', prefix: 'p/ts' }).objects, plan.objects);
  DEFAULT_SIZE_CLASSES.forEach((c, i) => {
    const { low, high } = classBounds(DEFAULT_SIZE_CLASSES, i);
    const objects = plan.objects.filter((o) => o.sizeClass === c.name);
    for (const o of objects) assert.ok(o.size >= low && o.size < high, `${o.key}: ${o.size} not in [${low}, ${high})`);
    const total = objects.reduce((s, o) => s + o.size, 0);
    assert.equal(total, plan.byClass[c.name].bytes);
    assert.ok(total <= amounts[c.name], `${c.name} total ${total} above ${amounts[c.name]}`);
    assert.ok(amounts[c.name] - total < high, `${c.name} total ${total} not within one file of ${amounts[c.name]}`);
    assert.equal(objects.length, plan.byClass[c.name].files);
  });
  assert.equal(plan.byClass['very-large'].files, 0);
  assert.equal(plan.objects[0].key, 'p/ts/very-small/000001.bin');
  assert.equal(plan.files, plan.objects.length);
  assert.ok(plan.requests > plan.files, 'the objects above 64 MiB are multipart: more requests than files');
});

test('planBenchmark: an amount below the smallest file of a class gives no file, with a warning; the last class goes up to twice its bound', () => {
  const plan = planBenchmark({ classes: DEFAULT_SIZE_CLASSES, amounts: { medium: 10 * MiB, 'very-small': 100 * KiB }, seed: 1, bucket: 'bkt', prefix: 'x' });
  assert.equal(plan.byClass.medium.files, 0);
  assert.ok(plan.byClass['very-small'].files > 0);
  const lines = planLines(plan);
  assert.match(lines[0], /^Benchmark plan: s3:\/\/bkt\/x\/ \(seed 1\)$/);
  assert.ok(lines.some((l) => /Warning: medium: 10 MiB is less than its smallest file \(64 MiB\): no file\./.test(l)));
  assert.match(lines.find((l) => l.trim().startsWith('Total')), /files, about [\d,]+ S3 write requests/);
  assert.deepEqual(classBounds(DEFAULT_SIZE_CLASSES, 4), { low: 100 * GiB, high: 200 * GiB });
  assert.deepEqual(classBounds(DEFAULT_SIZE_CLASSES, 0), { low: KiB, high: MiB });
  const large = planBenchmark({ classes: DEFAULT_SIZE_CLASSES, amounts: { 'very-large': 2 ** 41 }, seed: 1, bucket: 'bkt', prefix: 'x' });
  assert.ok(planLines(large).some((l) => /Warning: [\d.]+ TiB is a large upload/.test(l)));
});

test('parseDataPerClass: sizes and 0, classes not named get 0; an unknown class, a bad size or a missing option is refused', () => {
  assert.deepEqual(parseDataPerClass('very-small=1GiB, small=0,medium=1.5GiB', DEFAULT_SIZE_CLASSES), { 'very-small': GiB, small: 0, medium: 1.5 * GiB, large: 0, 'very-large': 0 });
  assert.throws(() => parseDataPerClass('tiny=1GiB', DEFAULT_SIZE_CLASSES), (e) => e instanceof UsageError && /unknown size class "tiny" \(the classes are very-small, small, medium, large, very-large\)/.test(e.message));
  assert.throws(() => parseDataPerClass('small=lots', DEFAULT_SIZE_CLASSES), UsageError);
  assert.throws(() => parseDataPerClass('small', DEFAULT_SIZE_CLASSES), /use class=size/);
  assert.throws(() => parseDataPerClass('small=1GiB,small=2GiB', DEFAULT_SIZE_CLASSES), /given twice/);
  assert.throws(() => parseDataPerClass(undefined, DEFAULT_SIZE_CLASSES), /Missing --data-per-class/);
  assert.deepEqual(suggestedAmounts(DEFAULT_SIZE_CLASSES), { 'very-small': GiB, small: 4 * GiB, medium: 8 * GiB, large: 16 * GiB, 'very-large': 0 });
  assert.deepEqual(suggestedAmounts(SMALL_CLASSES), { tiny: GiB, big: 0 });
});

test('benchmark command line: an unknown class or a missing --data-per-class exits 64', () => {
  const run = (...args) => spawnSync(process.execPath, [BIN, 'benchmark', '--source-bucket', 'bkt', ...args], { encoding: 'utf8', env: { ...process.env, AWS_ACCESS_KEY_ID: '', AWS_SECRET_ACCESS_KEY: '' } });
  let r = run('--data-per-class', 'huge=1GiB');
  assert.equal(r.status, 64, r.stderr);
  assert.match(r.stderr, /unknown size class "huge"/);
  r = run();
  assert.equal(r.status, 64, r.stderr);
  assert.match(r.stderr, /Missing --data-per-class/);
  r = run('--data-per-class', 'small=1GiB', '--chunk-files', '10');
  assert.equal(r.status, 64);
  assert.match(r.stderr, /--chunk-files does not apply to benchmark/);
});

// ------------------------------------------------------------- the upload

const smallPlan = (prefix = 'bench/ts') => planBenchmark({ classes: SMALL_CLASSES, amounts: { tiny: 40 * KiB, big: 60 * KiB }, seed: 3, bucket: 'bkt', prefix });

test('uploadBenchmark: every planned key exists with its size; objects above the limit go through multipart uploads', async () => {
  const s3 = fakeS3();
  const plan = smallPlan();
  const progress = [];
  const result = await uploadBenchmark({ s3, plan, concurrency: 3, putLimit: 5 * KiB, onProgress: (st) => progress.push(st.bytes) });
  assert.equal(result.outcome, 'success');
  assert.equal(result.files, plan.files);
  assert.equal(result.bytes, plan.bytes);
  assert.deepEqual([...result.keys].sort(), plan.objects.map((o) => o.key).sort());
  for (const o of plan.objects) assert.equal(s3.store.get(o.key)?.size, o.size, o.key);
  const multipart = plan.objects.filter((o) => o.size > 5 * KiB);
  assert.ok(multipart.length > 0, 'the plan has objects above the limit');
  for (const o of multipart) {
    assert.deepEqual(s3.writes.filter((w) => w.key === o.key).map((w) => w.op).filter((op, i, a) => a.indexOf(op) === i), ['create', 'part', 'complete'], o.key);
  }
  for (const o of plan.objects.filter((x) => x.size <= 5 * KiB)) assert.deepEqual(s3.writes.filter((w) => w.key === o.key).map((w) => w.op), ['put']);
  assert.equal(s3.uploads.size, 0);
  assert.equal(progress.at(-1), plan.bytes);
});

test('uploadBenchmark: a key that exists fails the upload; a non-empty prefix is refused before any write', async () => {
  const plan = smallPlan();
  const first = plan.objects[0].key;
  const s3 = fakeS3({ [first]: { size: 1 } });
  await assert.rejects(uploadBenchmark({ s3, plan, putLimit: 5 * KiB }), (e) => e instanceof UsageError && /bench\/ts\/ is not empty/.test(e.message));
  assert.deepEqual(s3.writes, []);

  // The prefix looked empty when it was checked (a listing that hides it), then the write meets the existing key.
  const hidden = { ...s3, listPage: async () => ({ Contents: [] }) };
  const result = await uploadBenchmark({ s3: hidden, plan, concurrency: 1, putLimit: 5 * KiB });
  assert.equal(result.outcome, 'failed');
  assert.match(result.error, /already exists/);
  assert.equal(s3.store.get(first).size, 1, 'never replaced');
  assert.equal(result.files, 0);
});

test('uploadBenchmark: an abort (Ctrl+C) stops it and leaves no open multipart upload; a failed part aborts its upload', async () => {
  const s3 = fakeS3();
  s3.writeDelayMs = 30;
  const plan = smallPlan();
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 40);
  const result = await uploadBenchmark({ s3, plan, concurrency: 4, putLimit: 2 * KiB, signal: abort.signal });
  assert.equal(result.outcome, 'interrupted');
  assert.ok(result.files < plan.files);
  assert.equal(s3.uploads.size, 0, 'every multipart upload in flight was aborted');
  assert.ok(s3.aborted.length > 0);

  const s3b = fakeS3();
  s3b.failWrite = (key, op) => (op === 'part' ? httpError(500, 'InternalError') : null);
  const failed = await uploadBenchmark({ s3: s3b, plan: smallPlan('other/ts'), putLimit: 2 * KiB });
  assert.equal(failed.outcome, 'failed');
  assert.equal(s3b.uploads.size, 0);
  assert.ok(s3b.aborted.length > 0);
});

// ------------------------------------------------------------- the clean-up

test('canDelete: allowed or denied, and the probe leaves no object; cleanupBenchmark deletes exactly the keys, 1,000 per request', async () => {
  const s3 = fakeS3({ 'p/ts/a': { size: 1 }, 'p/keep': { size: 1 } });
  assert.deepEqual(await canDelete(s3, 'p/ts'), { result: 'allowed' });
  assert.deepEqual(s3.writes, [{ op: 'delete', key: `p/ts/${DELETE_CHECK_KEY}` }]);
  assert.ok(!s3.store.has(`p/ts/${DELETE_CHECK_KEY}`));
  s3.denyDelete = true;
  assert.deepEqual(await canDelete(s3, 'p/ts'), { result: 'denied' });
  const odd = { deleteObject: async () => { throw httpError(500, 'InternalError'); } };
  assert.equal((await canDelete(odd, 'p/ts')).result, 'unknown');

  const keys = Array.from({ length: 2500 }, (_, i) => `p/ts/${i}`);
  const many = fakeS3(Object.fromEntries([...keys, 'p/keep'].map((k) => [k, { size: 1 }])));
  assert.deepEqual(await cleanupBenchmark({ s3: many, keys }), { deleted: 2500, failed: 0, codes: [] });
  assert.deepEqual([...many.store.keys()], ['p/keep']);
  many.denyDelete = true;
  many.put('p/ts/0', { size: 1 });
  assert.deepEqual(await cleanupBenchmark({ s3: many, keys: ['p/ts/0'] }), { deleted: 0, failed: 1, codes: ['AccessDenied'] });
});

// ------------------------------------------------------------- benchmark

test('benchmark end to end: uploads the plan, migrates it to the container, records both; "yes" deletes exactly the planned keys', async () => {
  const { s3, container, base, record, benchDir } = setup({ 'blobshift-benchmark/other.bin': { size: 5 }, 'data/keep.bin': { size: 5 } });
  const out = sink();
  const questions = [];
  const code = await benchmarkCommand({ ...base, confirm: async (q, o) => (questions.push([q, o]), true) }, out);
  assert.equal(code, 0, out.text());
  const r = record();
  const keys = Object.keys(Object.fromEntries(container.blobs)).filter((k) => k !== 'blobshift-benchmark/other.bin');
  assert.equal(r.kind, 'benchmark');
  assert.match(r.prefix, /^blobshift-benchmark\/\d{8}T\d{6}Z$/);
  assert.equal(r.seed, 7);
  assert.deepEqual(r.upload.outcome, 'success');
  assert.equal(r.upload.files, r.plan.tiny.files + r.plan.big.files);
  assert.equal(keys.length, r.upload.files, 'the container holds every planned object');
  for (const k of keys) assert.ok(k.startsWith(`${r.prefix}/`), k);
  assert.equal(r.migration.outcome, 'success');
  assert.equal(r.migration.copied, r.upload.files);
  assert.equal(readMigration(r.migration.dir).prefix, r.prefix);
  assert.deepEqual(r.cleanup, { check: 'allowed', allowed: true, deleted: r.upload.files, failed: 0 });
  // One question, the deletion (--yes answered the upload); only the planned keys are gone.
  assert.equal(questions.length, 1);
  assert.match(questions[0][0], /^Delete the \d+ benchmark objects \(.+\) from s3:\/\/bkt\/blobshift-benchmark\/\d{8}T\d{6}Z\/\?$/);
  assert.deepEqual(questions[0][1], { initial: false });
  assert.deepEqual([...s3.store.keys()].sort(), ['blobshift-benchmark/other.bin', 'data/keep.bin']);
  const text = out.text();
  assert.match(text, /Clean up: s3:DeleteObject is allowed/);
  assert.match(text, /Benchmark \d{8}T\d{6}Z\n {2}Upload {5}\d+ files, .* from this machine\n {2}Migration {2}success: \d+ copied/);
  assert.match(text, /Deleted \d+ objects from S3\. The copies in the container stay\./);
  assert.ok(!text.includes('SECRETSIG123'));
  assert.ok(fs.existsSync(path.join(benchDir(), 'benchmark.log')));
});

test('benchmark: --delete-after deletes without a question; without it and without a terminal nothing is deleted', async () => {
  let { s3, base } = setup();
  let out = sink();
  assert.equal(await benchmarkCommand({ ...base, deleteAfter: true, confirm: async () => assert.fail('no question') }, out), 0);
  assert.deepEqual(benchmarkKeys(s3), []);

  ({ s3, base } = setup());
  out = sink();
  assert.equal(await withStdinTty(false, () => benchmarkCommand(base, out)), 0);
  assert.ok(benchmarkKeys(s3).length > 0);
  assert.match(out.text(), /No terminal to ask: .* stay in S3 \(--delete-after deletes them\)/);
  assert.match(out.text(), /aws s3 rm "s3:\/\/bkt\/blobshift-benchmark\/\d{8}T\d{6}Z\/" --recursive/);
});

test('benchmark: keys that may not delete: the plan says so, no question, the command is printed', async () => {
  const { s3, base, record } = setup();
  s3.denyDelete = true;
  const out = sink();
  assert.equal(await benchmarkCommand({ ...base, confirm: async () => assert.fail('no question') }, out), 0);
  assert.match(out.text(), /Clean up: s3:DeleteObject is not allowed for these keys: the objects stay; remove them later with aws s3 rm/);
  assert.match(out.text(), /stay in S3: s3:DeleteObject is not allowed for these keys\. Remove them with:\n {2}aws s3 rm/);
  assert.equal(record().cleanup.check, 'denied');
  assert.ok(benchmarkKeys(s3).length > 0);
});

test('benchmark: a migration that does not succeed gives no offer; --stop-after upload keeps the data and migrates nothing', async () => {
  let { s3, container, base, record } = setup();
  container.fail = () => httpError(500, 'InternalError');
  let out = sink();
  const code = await benchmarkCommand({ ...base, maxAttempts: '1', confirm: async () => assert.fail('no question') }, out);
  assert.notEqual(code, 0);
  assert.notEqual(record().migration.outcome, 'success');
  assert.match(out.text(), /continuing the migration needs them\. Continue it first/);
  assert.ok(benchmarkKeys(s3).length > 0);

  ({ s3, container, base, record } = setup());
  out = sink();
  assert.equal(await benchmarkCommand({ ...base, stopAfter: 'upload', targetSasUrl: undefined, confirm: async () => assert.fail('no question') }, out), 0);
  assert.equal(container.blobs.size, 0);
  assert.equal(record().migration, undefined);
  assert.equal(record().upload.outcome, 'success');
  assert.match(out.text(), /Clean up: the objects stay for later migrations/);
  assert.match(out.text(), /blobshift migrate --source-bucket bkt --source-prefix blobshift-benchmark\/\d{8}T\d{6}Z/);
  await assert.rejects(benchmarkCommand({ ...base, stopAfter: 'inventory' }, sink()), /Invalid --stop-after "inventory" for benchmark/);
});

test('benchmark: no terminal and no --yes is a usage error before anything; --dry-run prints the plan and uploads nothing; "no" uploads nothing', async () => {
  const { s3, base, dir } = setup();
  await withStdinTty(false, () => assert.rejects(benchmarkCommand({ ...base, yes: undefined }, sink()), (e) => e instanceof UsageError && /No terminal to confirm the upload: pass --yes/.test(e.message)));
  assert.deepEqual(s3.writes, []);

  const out = sink();
  assert.equal(await benchmarkCommand({ ...base, dryRun: true }, out), 0);
  assert.match(out.text(), /^Benchmark plan: s3:\/\/bkt\/blobshift-benchmark\/\d{8}T\d{6}Z\/ \(seed 7\)\n {2}tiny/);
  assert.match(out.text(), /Dry run: nothing is uploaded/);
  assert.deepEqual(s3.writes, []);

  const asked = [];
  const no = sink();
  assert.equal(await benchmarkCommand({ ...base, yes: undefined, confirm: async (q, o) => (asked.push([q, o]), false) }, no), 0);
  assert.equal(asked.length, 1);
  assert.match(asked[0][0], /^Upload \d+(\.\d+)? KiB to S3\?$/);
  assert.deepEqual(asked[0][1], { initial: true });
  assert.match(no.text(), /Nothing uploaded\./);
  assert.deepEqual(s3.writes.map((w) => w.op), ['delete'], 'only the probe');
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('benchmark: an interrupted upload exits 130, migrates nothing and prints the clean-up command', async () => {
  const { s3, container, base, record } = setup();
  s3.writeDelayMs = 20;
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 30);
  const out = sink();
  assert.equal(await benchmarkCommand({ ...base, abortSignal: abort.signal }, out), 130);
  assert.equal(record().upload.outcome, 'interrupted');
  assert.equal(container.blobs.size, 0);
  assert.equal(s3.uploads.size, 0);
  assert.match(out.text(), /Upload interrupted\.[^]*aws s3 rm/);
});
