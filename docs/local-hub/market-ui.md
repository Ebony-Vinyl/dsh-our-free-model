# Local Studio Model Market

Entry: **Local Studio / 本地工坊 → Models / 模型库 → Model Market / 模型市场**. The tab is a lazy chunk inside the existing Local Studio shell. It appears only when the integrated service publishes the `market` module and a visible `market.browse` capability. It uses the existing privileged management transport, session handling, locale owner, theme tokens and one hub SSE connection. No dependency, listener, model weight or engine binary is added.

## Browse and inspect

Search is debounced by 350 ms, aborts obsolete requests and renders at most 30 models per page. Trending, downloads, likes and recently updated sorts map directly to the published HF sort fields. Pipeline, library, format/tag, license and gated filters go to the service. The commercial yes/no/unknown filter applies to the **current page**, because the HF API exposes no corresponding server query. The count is explicitly “matching / returned on this page”; the UI never invents a global result count. Next/previous preserve the query and filters with the opaque upstream cursor.

Cards show the supplied ID, author, downloads, likes, trending score, last modification, pipeline, library, selected key tags, declared license and gated status. Unknown data is an em dash; a real zero stays zero. Commercial permission is labeled **metadata, unverified**. It never grants catalog trust.

Inspect a model to read its pinned revision and model card, README, file tree and download plan. README rendering supports headings, paragraphs, lists, quotes, fenced/inline code, emphasis and HTTPS links. React text nodes escape upstream HTML. Images, scripts, iframes and executable links are never created. A full README is loaded only on click through the management stream adapter, capped at 64 KiB, 1,400 lines and 4,096 characters per line; truncation is disclosed. Raw YAML front matter and unsupported Markdown remain text. Upstream links open only on explicit click with `noopener noreferrer`.

The file table exposes path, quantization, size, short upstream SHA-256, LFS and file kind. Missing sizes/hashes remain unknown. Totals distinguish a known subtotal from a complete total. File-name filtering and 40-row pagination bound the DOM even for a 1,000-file tree. Choose a GGUF quantization or individual weight files. Multiple projector choices require explicit selection. A unique projector and every sibling GGUF shard are supplied by the backend plan, rather than guessed in the browser.

## Download, token and maintenance

Previewing a plan does **not** download a weight. Review the exact pinned revision, complete shard/projector list, total bytes, declared license, current model-storage free space and warnings first. Disk values can be unknown while the hardware probe runs; the backend rechecks staging, quota and disk admission at download time. Shard layout can require another full copy. File size is not an estimate of inference RAM or speed.

Downloading requires a separate deliberate click after the license/source acknowledgement. Stale metadata/plans, changed revisions, missing selections/projectors, known insufficient disk and missing gated-token status block the action. This explicitly approved file-download path can be used while the market capability remains experimental; it never promotes that capability to available or starts inference. The host revalidates the selection and approval.

For gated repositories, open **HF Token**, type a token and save. The password input is uncontrolled, clears at submission, and is never React state, browser storage, URL content or a read DTO. Only configured/absent/unknown status is shown. The same dialog can clear the stored token. Upstream term acceptance may still be required. Existing token values are never retrieved. The service uses its encrypted secrets port; the UI has no credential-discovery logic.

GGUF plans use **Download and import for engine** and explicitly state that starting and verification are later steps. Other formats use **Download only** and explain that the user must place them in the corresponding engine manually. All downloaded records remain external, `source=market`, `trusted=false`, `userApproved=true`.

Market jobs use the existing job authority and shared SSE updates, real phase/progress, cancellation confirmation and terminal states. “Review and resume” restores the current session's original selection, requires a fresh plan and acknowledgement, and submits to `/market/download` again so stored HF authorization is used. B1's Range/ETag journal decides which bytes can resume. After leaving/reloading the tab, the public job DTO does not carry the original repository/selection: search for the original model and choose the same files, as the page explains. No browser persistence or secondary download authority is introduced.

The market import library shows the trust/approval warning, commercial-license metadata, warnings and remove action. Removal revokes the import; shared files stay cached. Start/stop reuse `/llm/start` and `/llm/stop` only when the installed model has real evidence, a matching available `llm.chat` capability and a ready/running llama.cpp engine. Unverified combinations show an explanation and omit the action. No catalog trust is inferred from user approval. A link returns to the existing Models installed tab.

## Exact DTO dependencies

The frontend imports types from `packages/local-hub/market/ui-dtos.d.ts`. Route authority is `packages/local-hub/market/index.mjs`; fields, envelopes and limitations are described in [market.md](market.md). All paths are relative to `/api/management/local-hub`:

| Operation | Published dependency |
| --- | --- |
| Search | `GET /market/search` → `SearchResponse`; `q,sort,task,library,filter,license,gated,limit,cursor` only |
| Detail/files | Encoded repository ID in `/market/models/:id` and `/files` → `DetailResponse` / `FilesResponse` |
| Full README | `GET /market/models/:id/readme` → bounded markdown stream, `x-ofm-stale`, `x-ofm-truncated` |
| Plan/download | `POST /market/download-plan` with `Selection {id,fileNames}` → `DownloadPlan`; `POST /market/download` adds `acknowledgeLicense:true` → `DownloadResponse {jobId}`; the UI sends no derived URLs or paths |
| Token | `POST /market/token {token}` or `DELETE /market/token {}` → `{configured}`; initial status from the market module snapshot |
| Imports | `GET /market/imports` → `ImportsResponse`; `DELETE /market/imports/:id {}` → `{removed}` |
| Host status | Core `/status`: market module `state.downloadSupported` / `tokenConfigured`; `market.browse` / `market.download` capabilities; `llamacpp` engine descriptor and status; matching `llm.chat` capability |
| Storage and inference facts | B1 `GET /model-location` → `LocationDto.location.availableBytes`; B2 `GET /llm/models` → `{models:LlmModel[]}` with `id,installed,loaded,evidence`; `POST /llm/start {modelId}` / `/llm/stop {}` use the existing Job response |
| Jobs and events | Shared Job DTOs from `/jobs` and `/jobs/:id`, `POST /jobs/:id/cancel {}` → `{job}`, and the existing hub SSE subscription; no additional event listener or download state store |

`MarketModel` counts and gated/commercial facts preserve nullable values. Detail adds `revision,disabled,cardData,readme,readmeTruncated`. File rows use `path,size,sha256,type,isLfs,quant,kind`; the UI never substitutes a Git SHA-1 for a missing SHA-256. Plans depend on `revision,files,totalBytes,warnings,license,commercialOk,gated,stale`. Imports retain the backend's `userApproved:true,trusted:false,source:'market'` projection. The frontend adds no competing DTO definitions or backend routes.

The UI does not construct download URLs or filesystem paths and never uses raw `fetch`. Metadata errors display a localized reason and bounded fixed code. Failed refreshes and offline caches are disclosed. This UI adds no egress destination: backend destinations remain in `packages/local-hub/market/NETWORK_HOSTS.md`. README links require user action and never automatically load resources.

## Validation

Use installed dependencies in the task worktree; do not install through dependency junctions. Focused commands:

```powershell
npm --prefix packages/standalone run typecheck
node --import ./scripts/lib/offline-preload.mjs --test --test-concurrency=1 packages/standalone/tests/local-hub-market-ui.test.mjs
node scripts/build-standalone-ui.mjs
node scripts/build-standalone-ui.mjs --check
node --import ./scripts/lib/offline-preload.mjs scripts/architecture-governance-test.mjs
node packages/standalone/tests/local-hub-market-ui-browser.mjs --live --evidence 'D:\our free model\.ofm-task-data\local-hub\evidence\marketui'
```

The automated suite covers search/sort/filter/cursor adaptation, bounded result/file rendering, null versus zero, hostile Markdown, download admission, explicit selections/projectors, DELETE and safe token errors. The Edge acceptance script starts the real integrated service in its own sandbox HOME and blocks external traffic except HF mirror metadata GETs. It captures real qwen search, the official Qwen 0.5B GGUF README/files/Q2_K plan in light/dark and narrow viewports. It intercepts only explicitly labeled fixture responses for mutation/negative-state checks. No real token, model download or inference is exercised. A real metadata result is not evidence of real inference or a gated account.

Final validation on 2026-12-12 used the final source, including the modal keyboard/focus changes. Logs are under workspace-root `.ofm-task-data/local-hub/evidence/marketui/`:

| Check | Result / evidence |
| --- | --- |
| Standalone typecheck | PASS, exit 0; `final-typecheck.log` |
| Focused UI suite | PASS 10/10, zero failures/skips; `final-ui-tests.log` |
| UI generation and full `--check` | PASS, 31 local resources in both commands; `final-build.log`, `final-build-check.log` |
| Architecture governance | PASS 18/18; `final-architecture-governance.log` |
| Existing Edge acceptance | PASS 27/27, 20 screenshots, zero runtime exceptions; `edge-qa.json`, recorded 2026-12-12 01:23–01:24 UTC |

The Edge result is reused: every one of its 31 recorded asset hashes matches the final rebuilt files, and all 20 screenshot hashes match the files on disk. No UI source changed during the final continuation. The build emits two nonfatal dependency warnings about ignored `use client` directives in lucide-react; both build commands exit 0.

The Edge entry is the real `packages/desktop/service-host.mjs` → standalone service, with isolated HOME/data directories and live mirror metadata. Representative screenshots are `market-results-light.png`, `market-results-dark.png`, `market-readme-light.png`, `market-files-dark.png`, `market-plan-light.png`, `market-plan-dark-narrow.png` and `fixture-gated-token-status.png`. The evidence separates live metadata from intercepted fixture mutations. Real gated access, token persistence, weight transfer/resume, imported-model lifecycle and inference remain **NOT_RUN** in this UI acceptance; they require dedicated authorized access and an explicitly chosen real model/engine.

The final branch, worktree, commit list and delivery HEAD are recorded in workspace-root `.ofm-task-data/local-hub/handoff/market-ui.md`. **Generated `packages/standalone/web/**` is committed in this delivery**, in a separate generator-output-only commit, including removal of obsolete hashed chunks. Integrate that commit along with source, tests and docs. The 31 generated assets reproduce the accepted UI; rebuild only if integration changes their inputs, then use the same `--check` command.

Remaining DTO limitations: no global search count or server commercial filter; no original download selection in persisted public jobs; no reviewed upstream license content or exact inference-fit budget in a market plan. These remain explicitly unknown/manual rather than being fabricated by the browser.
