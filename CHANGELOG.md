# Changelog

All notable changes to BlobShift are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- An object is counted *ignored* only when its blob exists at the target. Azure's `BlobAlreadyExists` and
  `ConditionNotMet` mean it does; any other 409 or 412 is checked with Get Blob Properties, and is a failure when the
  blob is not there. Before, every 409 or 412 counted as ignored, so such objects were neither retried nor carried by a
  delta. A new full migration of the same source and target copies the ones a migration missed this way (see
  [How it works](docs/how-it-works.md#how-one-object-is-copied)).
- An S3 error without a body (a `HeadObject` error) is recorded as `HTTP<status>`, such as `HTTP403`, instead of
  `Unknown`.

### Added

- The lines of `failed-<ts>.jsonl` have the request that failed (`operation`) and its `httpStatus`, and, for
  `CannotVerifyCopySource`, what S3 answered Azure (`sourceStatus`, `sourceErrorCode`). The `ERROR` lines of
  `copy-<ts>.log` say the same, and the dashboards group failures by code and request, such as
  `HTTP403 (S3 HeadObject)`.

## [1.0.0] - 2026-11-30

First public release.

### Added

- `migrate`: server-side copies from presigned S3 URLs to Azure Blob Storage (Put Blob From URL, and Put Block From
  URL for large objects), started while the source is still being listed.
- Resumable migrations, each recorded in a folder of its own, with retries of failed files.
- Delta migrations (`--last-copy-date`, `--repeat`) until cutover; append-only by default
  (`--overwrite-modified` also replaces blobs whose S3 object is newer).
- Size classes and size profiles (`--size-profile`, `--generate-size-profile`).
- `list` to print the objects of the source, and `benchmark` to measure a migration on generated data.
- An interactive wizard (`ui`) with a live dashboard, and timestamped logs.
- `--version` to print the version.

[Unreleased]: https://github.com/william-liebenberg/BlobShift/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/william-liebenberg/BlobShift/releases/tag/v1.0.0
