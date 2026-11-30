# Changelog

All notable changes to BlobShift are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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
