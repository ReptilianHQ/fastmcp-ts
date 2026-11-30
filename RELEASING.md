# Releasing the ReptilianHQ repack

`@reptilianhq/fastmcp-ts` is distributed only as a public GitHub Release from
the `ReptilianHQ/fastmcp-ts` fork. It is not published to npm.

## Publish workflow

Run **Publish ReptilianHQ GitHub release** from GitHub Actions with:

- the exact package version committed in `package.json`
- the matching `v<version>` GitHub tag
- `confirm_release` enabled

The workflow verifies package, tag, repository identity, and that the declared
upstream release is an ancestor of the fork; installs from the
lockfile; typechecks; runs the complete test suite and publish-time artifact
checks; packs the npm-compatible tarball; writes `SHA256SUMS`; and creates a
public GitHub release using the repository `GITHUB_TOKEN`.

No npm account, npm token, repository secret, or trusted-publisher setup is
used. The package is marked private to block npm publication. Release assets
are immutable; rerunning the workflow for an existing release fails.

The `1.15.0-reptilian.0` candidate incorporates upstream `v1.15.0`
(`bc9e27c87a0ce2b2dcaabb7045184a32843e2045`) and the subsequent action-pin
commit `f48fdc547a7c32c25b37607fef3dc7650914936c`. It retains the fork's
static-token checks, HTTP session recovery, safe introspection-status
diagnostics, and mounted component authorization and removal behavior.
The fork's mount authorization also applies to upstream Skills discovery
and resource reads.

The `1.15.0-reptilian.1` candidate adds request-scoped HTTP proxy sessions.
Ops MCP can adopt them and retire its local session-recovery patch after release.

Run `node scripts/check-upstream-base.mjs` locally to verify the same ancestry.
It fetches the upstream tag derived from the package version. A fork patch
release advances only the Reptilian suffix; refreshing upstream advances the
upstream version prefix and imports that exact tag. Consumer pins and deployed
versions are separate evidence and must be reported explicitly.

## Versioning

Repack versions append a ReptilianHQ identifier to the upstream version, for
example `1.7.3-reptilian.1`. Runtime changes must remain separate from an
upstream refresh and must be documented explicitly. Consumers can move back to
`@prefecthq/fastmcp-ts` after upstream provides equivalent static-token, session-recovery, metadata, and verification-failure contracts.
