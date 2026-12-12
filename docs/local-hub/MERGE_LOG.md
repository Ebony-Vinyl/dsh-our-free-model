# Local Hub integration records

The active integration is local branch `feat/local-hub-integration`, created from
`feat/local-hub-base` at `301e1033`. Approved deliveries were merged with --no-ff:

| Delivery | Approved head | Merge |
| --- | --- | --- |
| B0 platform/standalone | `cc557e1c` | `1238a390` |
| B6 QQ connectors | `ad743387` | `00da1ca5` |
| B1 hardware/catalog/downloads | `ed45dfab` | `7c3e573d` |
| B2 inference/bench | `9b7566d2` | `54c0e485` |
| B3 image/video | `cf9698a3` | `c18297ea` |
| B4 voice | `a0dea966` | `7f5c8218` |
| B5 agents/vision/MCP | `8355be36` | `1b8de734` |
| B6c credential onboarding | `cb0c9095` | `fe3b69a1` |
| B7 Local Studio | `fd117260` | `0f27a472` |

B0 host composition is committed at `599a8ab9`, `db3122a0` and `12499354`.
It mounts MCP on the existing listener, delegates client-scoped resources to the
existing workbench library transaction, and adapts admitted installed models and
explicitly selected voice/vision ports. All capabilities remain experimental.

Authoritative per-delivery approvals, exact head/merge SHAs, conflict decisions,
commands and evidence are recorded outside Git at
`D:/our free model/.ofm-task-data/local-hub/handoff/MERGE_LOG.md`.
Builder source is executed only after the orchestrator approves its exact SHA.
Tests are focused and serial; synthetic results never establish VERIFIED-REAL.

B7's merge includes 30 web resources regenerated with
`node scripts/build-standalone-ui.mjs` and verified with `--check`. Root and
standalone typechecks, architecture18, transport14, frontend, navigation7 and
standalone3 pass. The existing frontend tests now distinguish same-named lazy
chunks by their actual import and check the normalized Local Studio navigation.
The legacy browser-only multimodal suite is skipped without Playwright/Chromium;
B7's reviewed browser-fixture evidence is recorded separately, with its boundary.

Session 72892 ended without an aggregate summary. Its completed platform16,
secrets1 and first three connector suites are retained; the remaining registered
Local Hub suites passed in serial continuation runs. No full-run PASS is claimed
for that interrupted session. Per-suite results and exact logs are in
`D:/our free model/.ofm-task-data/local-hub/handoff/b0-final.md`.

Packaging closure passes in an isolated copied tree: CLI help, privileged auth,
all UI chunks, locked native channels and restart. The deterministic package
list contains 346 files, including 137 Local Hub runtime files and 30 web assets.
Its SHA-256 is `ec7bd723cac0bac6eea53deebb15a15903847fd285efc6fefb7e12dd41b1f778`.
No Tauri build or platform installer was run.

Builtin catalog trust remains false. Media's B1/B3 binding-shape mismatch,
production voice admission/playback, real QQ, GPU/ASR and the documented B7
feature gaps remain NOT_READY/NOT_RUN. This is an integrated experimental
candidate with synthetic verification. Media's proposed `/v1` forward seam,
Ollama facade HTTP mounting and default QQ model/media ports remain unconnected.
Final acceptance of real features is outstanding.
