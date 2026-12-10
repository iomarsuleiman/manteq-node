# Release checklist

Every release, in order. Do not skip a step; if one fails, stop and fix it.

1. CI is green on the commit you are releasing.
2. CHANGELOG.md has an entry for the version with every user-facing change.
3. The version in the package manifest matches the tag.
4. `node scripts/oss/export.mjs manteq-node --release` passes upstream: no secrets, no private imports, required files present, license matches, actions pinned to commit SHAs.
5. Dependabot and secret scanning alerts for the repository are closed or triaged.
6. Push a signed tag `v<version>`. The release workflow builds, generates an SBOM, attests build provenance and publishes.
7. Check the published package installs in a clean project and the release notes read correctly.
