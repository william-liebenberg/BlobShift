import path from 'node:path';
import process from 'node:process';

/*
 * The command line that runs a migration or a benchmark started from the wizard again, without the wizard: the options
 * it passes to migrateCommand or benchmarkCommand, as `blobshift migrate --...`. The secrets are never in it: the
 * AWS keys and the SAS URL come from the environment (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN,
 * BLOBSHIFT_TARGET_SAS_URL).
 */

const CLI = 'blobshift';

/** The options of migrateCommand that are on the command line, in the order of `migrate --help`. */
const MIGRATE_OPTIONS = [
  ['migration', 'string'],
  ['sourceBucket', 'string'],
  ['sourcePrefix', 'string'],
  ['sourceRegion', 'string'],
  ['lastCopyDate', 'string'],
  ['overwriteModified', 'boolean'],
  ['sizeProfile', 'string'],
  ['chunkFiles', 'string'],
  ['chunkBytes', 'string'],
  ['chunkMinutes', 'string'],
  ['parallel', 'string'],
  ['concurrency', 'string'],
  ['copyProcesses', 'string'],
  ['blockSize', 'string'],
  ['maxAttempts', 'string'],
  ['stopAfter', 'string'],
  ['repeat', 'boolean'],
  ['repeatUntil', 'string'],
  ['repeatMax', 'string'],
  ['outputDir', 'string'],
  ['dryRun', 'boolean'],
];

/** The options of benchmarkCommand that are on the command line, in the order of `benchmark --help`. */
const BENCHMARK_OPTIONS = [
  ['sourceBucket', 'string'],
  ['sourcePrefix', 'string'],
  ['sourceRegion', 'string'],
  ['dataPerClass', 'string'],
  ['seed', 'string'],
  ['uploadConcurrency', 'string'],
  ['stopAfter', 'string'],
  ['deleteAfter', 'boolean'],
  ['sizeProfile', 'string'],
  ['chunkBytes', 'string'],
  ['chunkMinutes', 'string'],
  ['parallel', 'string'],
  ['copyProcesses', 'string'],
  ['blockSize', 'string'],
  ['maxAttempts', 'string'],
  ['outputDir', 'string'],
  ['dryRun', 'boolean'],
];

const kebab = (s) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/**
 * Quotes a value for the shell when it needs it: PowerShell on Windows ('...' with '' for a quote), a POSIX shell
 * elsewhere ('...' with '\'' for a quote).
 */
export function shellQuote(value, platform = process.platform) {
  const text = String(value);
  const windows = platform === 'win32';
  if (text && (windows ? /^[\w@%+=:,./\\-]+$/ : /^[\w@%+=:,./-]+$/).test(text)) return text;
  return windows ? `'${text.replace(/'/g, "''")}'` : `'${text.replace(/'/g, "'\\''")}'`;
}

/**
 * `blobshift <command> ...` for the options `opts` of the command, in the order of `options`. The folders and
 * files are made absolute, so the command works from any directory; the target SAS URL, the views and the other
 * internal options are left out.
 */
function commandLine(command, options, opts, platform) {
  const values = { ...opts, outputDir: path.resolve(opts.outputDir ?? 'runs') };
  if (values.migration) values.migration = path.resolve(values.migration);
  if (values.sizeProfile) values.sizeProfile = path.resolve(values.sizeProfile);
  const args = [CLI, command];
  for (const [key, type] of options) {
    const value = values[key];
    if (type === 'boolean') {
      if (value === true) args.push(`--${kebab(key)}`);
    } else if (value !== undefined && value !== null && String(value) !== '') {
      args.push(`--${kebab(key)}`, shellQuote(value, platform));
    }
  }
  return args.join(' ');
}

/** `blobshift migrate ...` for the options `opts` of migrateCommand. */
export const migrateCommandLine = (opts, { platform = process.platform } = {}) => commandLine('migrate', MIGRATE_OPTIONS, opts, platform);

/** `blobshift benchmark ...` for the options `opts` of benchmarkCommand. */
export const benchmarkCommandLine = (opts, { platform = process.platform } = {}) => commandLine('benchmark', BENCHMARK_OPTIONS, opts, platform);
