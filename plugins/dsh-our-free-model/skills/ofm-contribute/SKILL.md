---
name: ofm-contribute
description: Contribute to Ebony-Vinyl/dsh-our-free-model with the repo's offline gates, commit style, and release-signing boundaries. Use when editing this repository, opening a PR, running tests, or when AGENTS.md / CONTRIBUTING.md apply.
---

# Contribute to Our Free Model

Root `AGENTS.md` outranks `CONTRIBUTING.md`. Follow both. `client.js` is generated
from `client/src/`: edit the sources, never `client.js`, then run
`npm run build:client` and `node scripts/build-client.mjs --check`. Other generated
files listed in `AGENTS.md` are likewise rebuilt only by their generators. Do not
rename the bare package to a scoped name in-tree; npm scoped publishing is a
scripted rename.

## Environment

Node `^22.19.0 || >=24.0.0`. No runtime install is required to run the plugin
from a checkout.

## Pre-submit checks (contributor)

These stay offline and do not spend free quota:

```sh
npm run test:contributor
npm install && npm run typecheck
git diff --check
```

- `test:contributor` runs the offline suites plus structure / source / adapter
  isolation checks (`node scripts/test-all.mjs --mode contributor`).
- `typecheck` covers the `adapter/` seam only (`tsc --noEmit -p tsconfig.json`).
- Prefer `npm run test:contributor` over `npm test`. Plain `npm test` also runs
  release suites that need signed release records and will fail for ordinary
  contributors.

Live upstream self-test (network + free quota; deliberate only):

```sh
node scripts/host-selftest.mjs
```

## Do not touch signed release trees

Leave these alone unless you are a maintainer preparing a signed release:

- `feed/manifest.json`
- `catalog/integrity.json`
- `catalog/dsh-plugin.json`
- `catalog/provenance.json`

Changing published files without rebuilding and re-signing the manifest breaks
one-click upgrades. Contributors should not hold the release private key.
Signing workflow notes: `docs/contributor-ci-signing.md`. Release process:
`docs/RELEASING.md`.

## Commits and PRs

Commit form: `type: 简述` with `type` in
`feat` | `fix` | `docs` | `test` | `chore` | `refactor`. One concern per
commit. Body: what changed, why, and how it was verified.

Behaviour changes need tests that fail when the fix is reverted. User-visible
behaviour updates go in `README.md` / `README_EN.md` and `docs/features.md`;
install-path changes go in `docs/install.md`. Docs-only changes do not require
re-signing release records.

Security issues: do not open a public issue; use the repository Security
advisory flow or contact maintainers privately (see `CONTRIBUTING.md`).
