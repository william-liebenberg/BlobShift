<p align="center">
  <img src="https://raw.githubusercontent.com/william-liebenberg/BlobShift/main/docs/images/logo.svg" width="128" alt="BlobShift">
</p>
<h1 align="center">BlobShift</h1>
<p align="center"><b>Move whole Amazon S3 buckets to Azure Blob Storage — server to server, resumable, append-only.</b></p>
<p align="center">
  <a href="https://www.npmjs.com/package/blobshift"><img src="https://img.shields.io/npm/v/blobshift" alt="npm"></a>
  <a href="https://github.com/william-liebenberg/BlobShift/actions/workflows/ci.yml"><img src="https://github.com/william-liebenberg/BlobShift/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/node/v/blobshift" alt="node">
  <a href="LICENSE"><img src="https://img.shields.io/npm/l/blobshift" alt="MIT"></a>
</p>
<p align="center">
  <a href="#quick-start">Quick start</a> · <a href="#features">Features</a> · <a href="#how-it-works">How it works</a> · <a href="docs/how-it-works.md">Docs</a>
</p>

```sh
npx blobshift
```

## Why BlobShift

Azure pulls each object straight from a presigned S3 URL, so the data never passes through your machine.
Copying starts while the bucket is still being listed, and every run can be stopped and continued.
Delta migrations then keep the target in sync until you cut over.

## Features

- **Server-side copies**: Put Blob From URL, and Put Block From URL for large objects; your machine only sends requests.
- **Copy while listing**: the listing is cut into chunks, and each chunk is copied as soon as it is closed.
- **Append-only and safe**: existing blobs are never replaced (unless you ask for it), and a migration never deletes anything.
- **Resumable**: stop with Ctrl+C or reboot, then continue where it left off; failed files are retried.
- **Delta migrations**: copy only what changed since the last run, repeatedly, until you are ready to cut over.
- **Live dashboard**: a step-by-step wizard and a full-screen progress view, plus timestamped logs.
- **Benchmarks**: upload generated files that follow the size classes to a new S3 prefix, migrate them and measure the throughput.

## How it works

<p align="center">
  <img src="https://raw.githubusercontent.com/william-liebenberg/BlobShift/main/docs/images/how-it-works.svg" alt="BlobShift lists the bucket into chunks and asks Azure to copy each object from a presigned S3 URL; Azure pulls the bytes directly from S3" width="800">
</p>

BlobShift lists the bucket with ListObjectsV2 into chunks and, for each object of a closed chunk, asks Azure to copy
it from a presigned S3 URL. Each migration is recorded in a folder of its own, so it can be stopped, continued and
followed by delta migrations; [How it works](docs/how-it-works.md) explains the details.

## Requirements

- Node.js 22 or later.
- AWS keys with `s3:ListBucket` and `s3:GetObject` on the source bucket.
- For a benchmark only: `s3:PutObject` and `s3:AbortMultipartUpload` on the bucket it uploads to, and optionally
  `s3:DeleteObject` to delete the uploaded objects at the end. Use separate keys for benchmarks.
- A SAS URL for the target container with write permission (`racwl` recommended).

## Install

Run it without installing:

```sh
npx blobshift --help
```

Or install it globally:

```sh
npm install -g blobshift
blobshift --help
```

Or install it globally from GitHub:

```sh
npm install -g github:william-liebenberg/BlobShift
blobshift --help
```

Or run it from a clone:

```sh
git clone https://github.com/william-liebenberg/BlobShift.git
cd BlobShift
npm install
node bin/blobshift.js --help
```

## Quick start

Bash:

```sh
export AWS_ACCESS_KEY_ID="..."
export AWS_SECRET_ACCESS_KEY="..."
export BLOBSHIFT_TARGET_SAS_URL="https://<account>.blob.core.windows.net/<container>?<sas>"

blobshift            # step-by-step wizard with a live dashboard
# or, without the wizard:
blobshift migrate --source-bucket my-bucket --source-prefix data/2024
```

PowerShell:

```powershell
# Required for every S3 migration or source listing
$env:AWS_ACCESS_KEY_ID = "<AWS access key>"
$env:AWS_SECRET_ACCESS_KEY = "<AWS secret key>"

# Required for migration and benchmark targets
# Optional for source listings
$env:BLOBSHIFT_TARGET_SAS_URL = "https://<account>.blob.core.windows.net/<container>?<sas>"

blobshift            # step-by-step wizard with a live dashboard
# or, without the wizard:
blobshift migrate --source-bucket my-bucket --source-prefix data/2024
```

For temporary AWS credentials, also set the session token:

```powershell
$env:AWS_SESSION_TOKEN = "<AWS session token>"
```

The `AWS_REGION` and `AWS_DEFAULT_REGION` variables can select a fallback AWS region.
Proxy settings are also supported:

```powershell
$env:AWS_REGION = "<region>"
$env:AWS_DEFAULT_REGION = "<region>"
$env:HTTPS_PROXY = "http://proxy.example:8080"
$env:HTTP_PROXY = "http://proxy.example:8080"
$env:ALL_PROXY = "http://proxy.example:8080"
```

To set these variables persistently for the current Windows user:

```powershell
[Environment]::SetEnvironmentVariable("AWS_ACCESS_KEY_ID", "<AWS access key>", "User")
[Environment]::SetEnvironmentVariable("AWS_SECRET_ACCESS_KEY", "<AWS secret key>", "User")
[Environment]::SetEnvironmentVariable("AWS_SESSION_TOKEN", "<optional AWS session token>", "User")
[Environment]::SetEnvironmentVariable("BLOBSHIFT_TARGET_SAS_URL", "https://<account>.blob.core.windows.net/<container>?<sas>", "User")
[Environment]::SetEnvironmentVariable("AWS_REGION", "<optional region>", "User")
[Environment]::SetEnvironmentVariable("AWS_DEFAULT_REGION", "<optional region>", "User")
[Environment]::SetEnvironmentVariable("HTTPS_PROXY", "http://proxy.example:8080", "User")
[Environment]::SetEnvironmentVariable("HTTP_PROXY", "http://proxy.example:8080", "User")
[Environment]::SetEnvironmentVariable("ALL_PROXY", "http://proxy.example:8080", "User")
```

Open a new PowerShell window after setting persistent variables. In the current PowerShell process,
use `$env:VARIABLE_NAME` as shown above.

Objects keep their layout: `s3://my-bucket/data/2024/a.txt` becomes `<container>/data/2024/a.txt`.
Each migration is recorded in a folder under `./runs`.

## Common tasks

Continue a migration after Ctrl+C, a reboot or failed files (without `--migration`, the latest one, after confirmation):

```sh
blobshift migrate --migration runs/20261113T020000Z-migration
```

Copy only what changed since the previous migration, plus what it did not copy:

```sh
blobshift migrate --source-bucket my-bucket --last-copy-date auto
```

Run a full migration, then deltas one after another until one finds few objects (then stop the writers and cut over):

```sh
blobshift migrate --source-bucket my-bucket --repeat
```

List the source without copying anything (prints `s3://bucket/key<TAB>size`; needs no SAS URL):

```sh
blobshift list --source-bucket my-bucket --source-prefix data/2024 > files.txt
```

See what a migration would do, without doing it:

```sh
blobshift migrate --source-bucket my-bucket --dry-run
```

Tune how objects of each size are copied with a size profile:

```sh
blobshift --generate-size-profile profile.json
blobshift migrate --source-bucket my-bucket --size-profile profile.json
```

Benchmark a migration on generated data: random files of each size class (as much data per class as you give) are
uploaded from this machine to a new prefix, `blobshift-benchmark/<timestamp>/`, then migrated, and the upload
and copy throughput is reported. The plan is shown and confirmed before anything is uploaded; at the end you are
offered to delete the uploaded objects from S3 (see [Benchmarks](docs/how-it-works.md#benchmarks)):

```sh
blobshift benchmark --source-bucket bench-bucket --data-per-class "very-small=1GiB,small=4GiB,medium=8GiB"
```

## Options

The main options; run `blobshift --help` for all of them.

| Option | Description |
| --- | --- |
| `--source-bucket <name>` | Source bucket: a name or an ARN (`arn:aws:s3:::bucket[/prefix]`). |
| `--source-prefix <path>` | Only copy keys under this prefix. |
| `--source-region <region>` | The bucket's region; asked from S3 when omitted. |
| `--target-sas-url <url>` | Container SAS URL; prefer the `BLOBSHIFT_TARGET_SAS_URL` variable. |
| `--last-copy-date <date>` | Delta: only objects modified on/after an ISO 8601 date (UTC), or `auto`. |
| `--overwrite-modified` | Also replace an existing blob when the S3 object is newer. |
| `--migration <dir>` | Continue this migration. |
| `--repeat` | After the migration, run deltas until one lists at most `--repeat-until` objects (default 10000). |
| `--parallel <n>` | Chunks copied at once (default 4). |
| `--size-profile <file>` | Size classes from a JSON file (see `--generate-size-profile`). |
| `--stop-after inventory` | List and analyse the source, copy nothing. |
| `--output-dir <dir>` | Where migration folders go (default `./runs`). |
| `--dry-run` | Print what would be done without doing it. |
| `-v`, `--version` | Print the version of BlobShift. |

## Exit codes

`0` ok, `1` completed with failed files, `2` failed, `64` usage error, `130` interrupted.

## Security

Credentials come from the environment (or hidden input in the wizard) only. The AWS keys, the SAS URL and the
presigned URLs are never written to disk, and secrets are redacted from logs and console output.
Copies are append-only by default, and a migration never deletes anything at the source or the target. `benchmark` is
the only command that writes to S3: it writes only new objects under a new prefix, never replaces one, and deletes
only the objects it uploaded, after you confirm it (or with `--delete-after`).

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Project status

BlobShift is covered by unit and end-to-end tests with in-memory fakes of S3 and Azure Blob Storage. It has not yet
been run at production scale against real S3 and Azure. Before a large migration, try it on a small prefix, and run
`--stop-after inventory` first to see what the bucket holds.

## Documentation

[How it works](docs/how-it-works.md): chunks and size classes, how each object is copied, failures and retries, the
migration folder, delta migrations and cutover, the dashboard, benchmarks, and tuning and limits.
Changes of each version are in the [changelog](CHANGELOG.md).

## Contributing

Issues and pull requests are welcome. The tests use no network: S3 and the blob container are in-memory fakes in
[`test/fakes.js`](test/fakes.js). [CONTRIBUTING.md](CONTRIBUTING.md) explains the setup and how changes are made;
everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE)
