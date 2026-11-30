# Releasing BlobShift

A GitHub release publishes the version of `package.json` to npm through the
[release workflow](.github/workflows/release.yml), with npm trusted publishing: no npm token is stored in GitHub,
and npm attaches provenance to the package.

## Cut a release

1. On an up-to-date `main` with a green CI, move the entries under **Unreleased** in [CHANGELOG.md](CHANGELOG.md)
   to a new heading `## [X.Y.Z] - YYYY-MM-DD`, update the links at the bottom, and commit.
2. Bump the version; this commits `package.json` and `package-lock.json` and creates the tag `vX.Y.Z`:

   ```sh
   npm version minor        # or patch, or major
   git push --follow-tags
   ```

3. Create the release from the tag:

   ```sh
   gh release create vX.Y.Z --generate-notes
   ```

4. The release workflow runs the tests, checks that the tag is `v` followed by the version of `package.json`, and
   publishes. Check the run in the **Actions** tab, then <https://www.npmjs.com/package/blobshift>.

If the version is already on npm, the workflow skips the publish and succeeds. If the tag and the version differ, it
fails: delete the release and the tag, fix the version, and start again.

## The first release

npm lets you add a trusted publisher only to a package that already exists, so `1.0.0` is published by hand by a
maintainer with two-factor authentication (`npm publish`; `prepublishOnly` runs the tests first). Then:

1. On npmjs.com, **blobshift → Settings → Trusted Publisher → GitHub Actions**: user `william-liebenberg`,
   repository `BlobShift`, workflow `release.yml`, no environment.
2. Under **Publishing access**, require two-factor authentication and disallow tokens.
3. Create the GitHub release `v1.0.0`: the workflow finds `1.0.0` on npm and skips the publish.

## When a publish fails

- Authentication errors: check the trusted publisher fields on npmjs.com (the case of `BlobShift` and the workflow
  file name `release.yml` must match) and that the workflow has `id-token: write`.
- Trusted publishing needs npm 11.5.1 or later; the workflow uses Node 24, which ships it.
