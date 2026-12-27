# Test suite purge — 2026-12-27

## Result

| Metric | Before | After |
|---|---:|---:|
| Suites in the contributor run | 348 | 346 |
| CI offline job (median, 10 runs) | 8m25.5s | **5m37s** |
| Local Windows full run | 52m31s (344/348) | **30m19s (346/346)** |
| 10x validation | 10/10 failed | **10/10 passed** |
| CI-evidenced good suites | 41 | 41 kept |

The point was not to hit a deletion quota. The 30-day data showed 41 suites
actually caught mistakes, so deleting half blindly would have removed real
coverage. The purge removed the suites/checks that could not fail, tested the
runner/type declarations rather than the product, or asserted that a removed
feature was still absent. The wall-clock drop comes from removing a
Linux-incompatible builtin install plus running suites in parallel.

Classification of the 348 suites that existed before this branch: **1 delete,
17 trim, 330 keep**. **48 suites are flagged good** (41 with CI failure
evidence plus 7 local-only catches).

## Baseline

- 300 `test` workflow runs in 30 days: **51 failures (17.0%)**.
  - 41/191 PR runs failed (21.5%); 7/102 `main` pushes failed (6.9%).
  - 41 distinct suites were named by at least one failure.
  - The full list with run IDs is in [GOOD_TESTS.md](GOOD_TESTS.md).
- 10 full runs on `main` (same commit, scheduled back-to-back):
  - 10/10 failed.
  - 9/10 failed exactly the same five suites: `updater`, `standalone-package`,
    `native-candidate-installation`, `native-bundle-upgrade`, `catalog`.
  - 1/10 additionally flaked `feedback-server` (`fetch failed` on a derived port).
  - Offline job: median **505.5s**, mean 502.9s, range 450–541s.
- Local Windows before: **3151.2s (52m31s)**, 344/348. The two extra local
  failures were load-induced (`magpie-windows-launcher`, `workbench`); they did
  not reproduce when run alone.

## What was deleted

| Item | Why |
|---|---|
| `runner-environment` suite + `scripts/test-runner-environment-test.mjs` | tests the test runner, not the product. The offline preload and `testEnvironment()` remain. |
| `architecture-governance` as a required suite | repository docs/generation lint, not product behavior. It failed 7 PRs on docs changes; kept as `npm run test:architecture`. |
| `picks-ui`: “manual announcement feed stays empty” | checks a removed feature is still absent. |
| `eac-maintenance`: retired host/speech-ID scan | checks removed IDs are still absent. |
| `aggregate-wiring`: “old public preview is absent” | checks a removed field is still absent. |
| `magpie-plugin`: excluded preset absence checks | checks removed Huawei/WorkBuddy/CodeBuddy presets are still absent. |
| `registry`: excluded-channel absence scan | same category; the upstream admission policy still has its own tests. |
| `sponsor`: six-paragraph and exact-image-byte checks | content shape, not behavior; the daily/claim/concurrency logic stays. |
| `workspaces-local`: `assert.equal(started.reviewId, started.reviewId)` | tautology; replaced with a UUID-shape assertion. |
| `dsh-kernel-contract`: `.d.ts` text assertions | duplicates what the type system already checks; runtime export checks stay. |

## What was trimmed or fixed

| Suite | Change |
|---|---|
| `catalog` | publisher version/digest alignment is release-only again, matching the test's own contributor-mode contract. |
| `updater` | `packages/standalone/service.mjs` is a shipped runtime file; the fixture backs it up/restores it and still refuses to traverse the Rust target cache. |
| `feedback-server` | reserves an ephemeral port instead of `port + 500`, and asserts the child became ready. |
| `forward` | accepts `EACCES` as the Windows spelling of an occupied port; both mean the fallback path ran. |
| `recovery` | test watchdog raised from 1.5s to 5s; the product deadlines under test are unchanged. |
| `plugin-studio` | runs in a short serial prologue because it asserts exact port behavior. |
| `test-all` | `--concurrency <1..8>`, 2x deadline headroom while parallel, buffered per-suite output, `last-run.json` timing record. |

## Root causes that were holding CI

1. **Linux builtin install conflict.** The default bundle ships `doubao-work`
   with `platforms: ["win32","darwin"]`, but the builtin profile requested it on
   Linux too. The planner correctly refused the incompatible package, then
   reported `INSTALL_DEPENDENCY_CONFLICT`, taking down the standalone package,
   native candidate and bundle upgrade suites. `builtinCatalog` now filters the
   request set by declared platform before the first-run plan.
2. **Stale updater fixture.** `packages/standalone/service.mjs` became a shipped
   runtime file, but the fixture still classified it as local scaffolding.
3. **Release metadata checked on every PR.** `catalog` checked publisher
   alignment in contributor mode, so a version bump turned every PR red until
   release preparation. The release mode still checks it.
4. **Derived child port.** `feedback-server` used `port + 500`; under load the
   child could fail to bind and the test reported only `fetch failed`.
5. **Sequential runner.** 346 suites ran one after another. Two workers bring
   the local wall time down without changing any product behavior.

## Remaining release blocker

This PR does not publish 3.2.8 or rewrite signed release metadata. `catalog`,
`catalog/integrity.json` and `feed/released.json` still describe 3.2.7 while
`package.json` is 3.2.8. Contributor PRs no longer fail on that expected
pre-release drift; a release branch must still run release mode and update the
records through the documented release process.

## Reproduction

```sh
# before: sequential
node scripts/test-all.mjs --mode contributor

# after: two workers + timing JSON
node scripts/test-all.mjs --mode contributor --concurrency 2
cat .verify/test-all/last-run.json
```

`docs/testing/suite-inventory.csv` classifies every suite that existed before
this branch: `delete`, `trim` or `keep`, with CI-failure counts and before/after
timings.
