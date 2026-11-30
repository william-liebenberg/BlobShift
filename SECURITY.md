# Security policy

## Supported versions

Security fixes are made in the latest release of BlobShift. Update to it before reporting a problem.

| Version | Supported |
| --- | --- |
| 1.x (latest) | Yes |
| Older | No |

## Reporting a vulnerability

Report vulnerabilities privately through GitHub:
[Report a vulnerability](https://github.com/william-liebenberg/BlobShift/security/advisories/new) (the **Security**
tab of the repository, then **Report a vulnerability**). Do not open a public issue.

Include what you found, how to reproduce it, and the BlobShift and Node.js versions. The fix and an advisory are
published together once a fixed version is released.

## Keep your secrets out of reports

Never paste AWS access keys, SAS URLs, presigned URLs or unredacted logs in an issue, a pull request or a report.
BlobShift redacts secrets from its logs and console output; if you find one that is not redacted, that is a
vulnerability: report it as above, and rotate the key or SAS token that leaked.
