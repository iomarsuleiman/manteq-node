# Contributing to manteq-node

Thanks for helping. This repository is exported from Manteq's main codebase, so pull requests are reviewed here and then applied upstream by a maintainer. Your authorship is kept in the commit.

## Before you start

- For anything larger than a small fix, open an issue first so we can agree on the approach.
- Security problems go to security@wareed.io, never to a public issue. See SECURITY.md.
- By contributing you agree your work is licensed under this repository's license (MIT).

## Making a change

1. Fork the repository and create a branch.
2. Install: `npm install`
3. Make the change with a test that fails without it.
4. Run: `npm test --if-present`
5. Open a pull request using the template. Describe the problem, the change, and how you checked it.

## Style

- Keep changes focused. One pull request, one purpose.
- No dead code, commented-out code or unrelated reformatting.
- Public APIs need documentation and a CHANGELOG entry under "Unreleased".
- Write plainly. No em dashes.

## Developer Certificate of Origin

Sign off each commit (`git commit -s`) to certify that you wrote it or have the right to submit it under the project license, as described at https://developercertificate.org.
