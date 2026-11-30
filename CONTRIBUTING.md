# Contributing to BlobShift

Thank you for helping. Bug reports, fixes, documentation and ideas are all welcome.

## Setup

You need Node.js 22 or later and git.

```sh
git clone https://github.com/william-liebenberg/BlobShift.git
cd BlobShift
npm install
npm test
```

Run the CLI from the clone with `node bin/blobshift.js` (or `npm start -- <arguments>`).

## Tests

`npm test` runs every `test/*.test.js` file with the Node test runner; `node --test test/migrate.test.js` runs one
file. The tests use no network and no cloud account: S3 and the blob container are in-memory fakes in
[`test/fakes.js`](test/fakes.js). A change of behaviour comes with a test that shows it.

CI runs the tests on Windows, macOS and Linux with Node 22 and 24, and checks that the packed package installs and
starts.

## Code style

- Match the code around your change: ES modules, `node:` imports, 2-space indent (see
  [`.editorconfig`](.editorconfig)).
- No new dependencies without discussing them in an issue first: every user of `npx blobshift` downloads them.
- Secrets (AWS keys, SAS URLs, presigned URLs) are never written to disk or to logs.
- Keep the documentation true: the help text in [`bin/blobshift.js`](bin/blobshift.js), the [README](README.md) and
  [How it works](docs/how-it-works.md) change with the behaviour they describe.

## Pull requests

1. For a large change, open an issue first so we can agree on the approach.
2. Fork the repository and create a branch from `main`.
3. Make the change with its tests and documentation, and add a line under **Unreleased** in
   [CHANGELOG.md](CHANGELOG.md).
4. Run `npm test`, then open a pull request that says what changes and why.

Never paste access keys, SAS URLs or presigned URLs in issues, pull requests or logs; to report a vulnerability, see
[SECURITY.md](SECURITY.md).

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE), and you follow the
[code of conduct](CODE_OF_CONDUCT.md).
