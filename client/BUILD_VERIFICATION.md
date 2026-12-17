# Client extraction verification — 2026-12-06

## Byte preservation

At extraction commit `66941a1f`, all 35 fragments concatenate to the original
936181-byte `client.js` from baseline `5a441a83`, with no changed output bytes:

`5523671e1b8bf25050efd6144350e904fc4b2b2ab0bd5eb9a48acb0a8c86edf6`

The subsequent GENERATED notice and updated file-header wording change only
the wrapper comment. The final output is 936264 bytes:

`6dc8dc9107502626904c1c14eb75f47fdffcc0274b27214f1ff724853c806b58`

The final and comparison factory function strings have the same SHA256:

`ccd148110f9fa4c0f0d8d71907a2ebadf4f73ea2176910da68e669b0c3702702`

## Determinism experiment

`node client/verify-determinism.mjs "D:\our free model\.ofm-arch-dev"`
builds the current `client.js` twice, builds standalone resources in memory
twice, and builds the comparison checkout once without writing it. The clean
comparison checkout is at `b1ca446a3bc55efa9edb624d2aea65d167afd5cc` and retains
the original client SHA256. Both trees use the installed shared dependency
junctions, Vite 7.3.7, and Node 24.11.1 on Windows.

All eight JS filenames and SHA256 values match across the three builds.
Repeating with `--bundle` also produces the same eight outputs. Historical
cross-worktree drift is **not reproduced**, so these experiments do not establish
its root cause. The native config loader avoids Vite's transient config writes
under shared `node_modules`; it does not change any observed output hash.

| Resource | SHA256 |
| --- | --- |
| `_ofm-shared-client-CJ5tVXpu.js` | `6560b47b85dff4cfb7a3197e186f4d9b16af584988a636e51329c6176a3666ff` |
| `app.js` | `23562109a6f99bc577498dd0e88602cc5c2414eb0f4be5e40d77a25adebeb3d5` |
| `channels-D7STEI9L.js` | `23daa3606d3cc8dc4671014021cbc96750b41e419e7c2cac8de244339901279e` |
| `models-DR6xW4EB.js` | `ff207f5b197bd913ccecf7337ab3933f0afe7cf0d4d18517c4b686c67d9e5df7` |
| `settings-D0nW9QVx.js` | `e6003b81af3cb21f1729209c02b2ed58db492f12cbcf5ebd77ae7a7b12254a72` |
| `sliders-horizontal-CZBTlEU1.js` | `99c740f3b2a7ff55b0517c442acdd2c0ac7c772bb12499c58764c2ccad8cd47c` |
| `usage-2txhEFJn.js` | `f38581b749deeb96970e3f046c56bde8454db5b00d5b9ad5afad750909c20d14` |
| `visibility-data-BYDZhxet.js` | `3dc948bb53bf56dcca44bcb1f42d7f70b46ed3256cabd9db92a3c4e5ed81d079` |

## Checks

- `node scripts/build-client.mjs --check`: passes, 35 fragments.
- `node scripts/client-lint.mjs`: passes, 1106 copy keys, 290 style rules.
- `node scripts/test-all.mjs --only client`: 6/6 suites pass; source tests 7,
  terminal checks 9, async/locale checks 12; async/locale browser suite skips
  because Playwright Chromium is unavailable.
- `node scripts/test-all.mjs --only plugin-nav-layout-ui`: skipped because
  Playwright Chromium is unavailable.
- `node scripts/test-all.mjs --only plugin-bench-ui`: 10/10 checks pass.
- `node scripts/test-all.mjs --only standalone-nav`: 7/7 checks pass.
- `node scripts/test-all.mjs --only sponsor`: 1/1 suite passes.
- `standalone-client-regression`, `standalone-frontend`, and `scoped-publish`:
  each passes its selected 1/1 suite, including the real-tree scoped package.
- `git diff --check`: passes.

Independent read-only review found no blocking issues. It independently checked
the byte-preserving first commit and final wrapper-only diff, and inspected
source concatenation, UTF-8 locations, sponsor write boundaries, and native
`.mjs` loading. Node 22 compatibility was inspected, not executed on this host.

An extra `node scripts/build-standalone-ui.mjs --check` reports obsolete checked-in
resources: `channels-BlBd6fvj.js`, `channels-HTv8IqtS.js`,
`_ofm-shared-client-B4B_rD2y.js`, and `_ofm-shared-client-DBc2LA0d.js`. Those same
tracked files exist in the clean comparison tree. Both trees' fresh builds
produce the eight identical outputs above. Tracked `web/` resources and release
manifests are outside this task's file domain and are not rewritten here.
