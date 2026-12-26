# Tests that caught a real failure (last 30 days)

Source: 300 `test` workflow runs between 2026-11-27 and 2026-12-26, plus the local
`.verify/test-all/` failure logs. A suite is listed when its failure summary named
it in a real CI run; the count is the number of failed runs, not the number of checks.

| Count | Suite | Last failing run | Branch / context | What it caught |
|---:|---|---|---|---|
| 8 | `standalone-package` | [51976904679](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/51976904679) | `main` | packed standalone source did not start on Linux (`INSTALL_DEPENDENCY_CONFLICT`) |
| 8 | `catalog` | [51976904679](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/51976904679) | `main` | catalog version stayed 3.2.7 after package.json moved to 3.2.8 |
| 7 | `architecture-governance` | [51277030147](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/51277030147) | `feat/eac-catalog-highlights` | governance docs and generated-source authority drifted |
| 7 | `native-candidate-installation` | [51976904679](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/51976904679) | `main` | builtin bundle could not be installed on Linux |
| 6 | `client-lint` | [51277030147](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/51277030147) | `feat/eac-catalog-highlights` | client source/generated-asset contract drift |
| 5 | `native-bundle-upgrade` | [51976904679](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/51976904679) | `main` | same Linux builtin-install conflict during upgrade |
| 5 | `updater` | [51976904679](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/51976904679) | `main` | backup/restore coverage fell behind the shipped package layout |
| 4 | `release-package` | [51971598503](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/51971598503) | `main` | release file set, tarball contents or platform bundle went stale |
| 2 | `desktop` | [51969118818](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/51969118818) | `main` | `packages/standalone/web/splash.html` was missing |
| 2 | `desktop-engine-resources` | [51969118818](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/51969118818) | `main` | same missing desktop splash asset |
| 2 | `transition-upgrade` | [51971598503](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/51971598503) | `main` | old-version upgrade path broke |
| 2 | `subscription-wiring` | [50463148799](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/50463148799) | `fix/combo-routing-availability-v2` | subscription bridge wiring regression |
| 2 | `workbench-management` | [50579950834](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/50579950834) | `feat/workflow-studio-live-agent-20261220` | workbench management route/start failure |
| 2 | `tui` | [50560223033](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/50560223033) | `fix/magpie-workbench-wiring` | TUI startup/backend failure |
| 2 | `bun-fetch` | [51750242770](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/51750242770) | `codex/ofm-c14-issues-pr-20261225` | Bun worker error mapping (`worker_error` vs `invalid_request`) |
| 2 | `magpie-posix-launcher` | [51809120893](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/51809120893) | `main` | POSIX launcher lifecycle failure |
| 1 | `upgrade-crash` | [50560223033](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/50560223033) | `fix/magpie-workbench-wiring` | crash-recovery path |
| 1 | `stable-channel` | [50467763467](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/50467763467) | `fix/updater-windows-recovery` | stable-channel discovery/update |
| 1 | `standalone-management` | [50463148799](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/50463148799) | `fix/combo-routing-availability-v2` | standalone management route |
| 1 | `standalone-management-transport` | [50507540554](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/50507540554) | `feat/local-studio-ui` | management transport |
| 1 | `upgrade-ui` | [50494642757](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/50494642757) | `feat/local-studio-runtime` | upgrade UI state |
| 1 | `standalone-lan` | [50052325757](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/50052325757) | `fix/windows-helper-storage-startup` | LAN listener/helper startup |
| 1 | `standalone-channels` | [50467045988](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/50467045988) | `fix/eac-diagnostics-egress-settings` | channel page/runtime wiring |
| 1 | `standalone` | [50463148799](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/50463148799) | `fix/combo-routing-availability-v2` | standalone service startup |
| 1 | `standalone-visibility-ui` | [50047391209](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/50047391209) | `fix/channel-configuration-status-20261217` | visibility UI state |
| 1 | `offline` | [50494642757](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/50494642757) | `feat/local-studio-runtime` | offline lane behavior |
| 1 | `picker` | [50494642757](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/50494642757) | `feat/local-studio-runtime` | model picker |
| 1 | `channel-pack-loader` | [50494642757](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/50494642757) | `feat/local-studio-runtime` | channel-pack load |
| 1 | `native-trae-bundle` | [51811430967](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/51811430967) | `fix/sdk-schema-memoize` | TRAE bundle identity |
| 1 | `vault` | [50494642757](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/50494642757) | `feat/local-studio-runtime` | credential vault |
| 1 | `model-guide` | [50510293135](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/50510293135) | `feat/model-discovery` | model guide data |
| 1 | `local-hub-standalone` | [51811430967](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/51811430967) | `fix/sdk-schema-memoize` | Local Hub standalone mount |
| 1 | `legacy-upgrade` | [51971598503](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/51971598503) | `main` | legacy package upgrade closed over missing files |
| 1 | `legacy-payload` | [50481021803](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/50481021803) | `feat/task-model-guide` | generated legacy payload drift |
| 1 | `kilo` | [50560223033](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/50560223033) | `fix/magpie-workbench-wiring` | Kilo lane failure |
| 1 | `forward-boot` | [50560223033](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/50560223033) | `fix/magpie-workbench-wiring` | forward boot/port path |
| 1 | `factory-contract` | [51811430967](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/51811430967) | `fix/sdk-schema-memoize` | production factory contract |
| 1 | `eac-maintenance` | [51811430967](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/51811430967) | `fix/sdk-schema-memoize` | EAC maintenance state |
| 1 | `eac-capability-catalog` | [51811430967](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/51811430967) | `fix/sdk-schema-memoize` | EAC capability catalog |
| 1 | `channel-source` | [51813959639](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/51813959639) | `fix/issue-1402-output-continuation` | source-mode channel pack |
| 1 | `channel-pack-response-body` | [50081605065](https://github.com/Ebony-Vinyl/dsh-our-free-model/actions/runs/50081605065) | `fix/channel-connectivity-20261217` | response-body cleanup |

Local-only catches in the last 30 days (`.verify/test-all/`):

- `release-package` caught a stale generated platform bundle after the
  `builtin-catalog` change.
- `legacy-upgrade` caught a legacy install importing
  `packages/standalone/agent-sessions.mjs` that the old package did not contain.
- `native-candidate-installation` caught a cache path that did not survive a
  rebuilt bundle.
- `catalog` caught version/provenance drift during release preparation.
- `aggregate-wiring`, `native-product-models` and `plugins` caught route,
  failover and plugin-surface regressions in local agent runs.
