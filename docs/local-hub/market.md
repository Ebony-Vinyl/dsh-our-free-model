# Hugging Face model market backend

B8 owns `packages/local-hub/market/`. The only large-file transport, resume,
atomic store and disk admission remain B1 downloads. B2 executes explicitly
acknowledged GGUF imports. No new dependency, model, engine or telemetry is bundled.
Constructors/status/import listing do not contact upstream. Capabilities stay
experimental; metadata availability does not establish real model inference.

## API and exact UI DTOs

Prefix `/api/management/local-hub`; every route requires the existing privileged
session and same-origin management fence. Use the shared `management()` helper.
The exact B7/B9 field contract is [ui-dtos.d.ts](../../packages/local-hub/market/ui-dtos.d.ts).
Unknown counts, dates, memory/context, tags-derived permission and gated status
remain null. Every success JSON response is an explicit public projection.

| Method | Suffix | Input / success |
|---|---|---|
| GET | `/market/search` | `q,sort,filter,task,library,license,gated,limit,cursor` → `SearchResponse` |
| GET | `/market/models/:id` | `:id = encodeURIComponent('owner/repo')` → `DetailResponse` |
| GET | `/market/models/:id/files` | Same encoded ID → `FilesResponse` |
| GET | `/market/models/:id/readme` | `text/markdown; charset=utf-8`, maximum 64 KiB |
| GET | `/market/facets` | `FacetsResponse`, counts scoped to last search page |
| POST | `/market/download-plan` | `Selection` → `DownloadPlan`; 16 KiB JSON body |
| POST | `/market/download` | Explicit `fileNames` or `quant`, `acknowledgeLicense:true`, optional `gatedToken` → `{jobId}`; 16 KiB |
| GET | `/market/imports` | `{imports:MarketImport[]}` |
| DELETE | `/market/imports/:id` | JSON `{}` → `{removed:id}`; 128 bytes |
| POST | `/market/token` | JSON `{token:string}` → `{configured:true}`; 1 KiB |
| DELETE | `/market/token` | JSON `{}` → `{configured:false}`; 128 bytes |

Search sort is `trendingScore` (default), `downloads`, `likes`, `lastModified` or
`createdAt`, descending. `limit` is 1–30 (default 30). `filter` may repeat for HF
pipeline/library/tag names; `task` and `library` append those same filters, while
`license` appends `license:<value>`. `gated=true|false` also filters the public
page conservatively. Cursor is an opaque HF value up to 1600 characters; retain
the other query fields on the next request. A mirror's official HF pagination
Link is parsed only for its cursor, and the next request stays mirror-first.
Unknown JSON or query keys are rejected. DELETE uses a JSON `{}` body.

`DetailResponse.model` includes the normalized row, pinned 40-character revision,
disabled flag, cardData license/language/datasets/base_model string arrays and a
12,000-character README preview. Its `readmeTruncated` tells the UI to fetch the
markdown endpoint for up to 64 KiB. The markdown response has `x-ofm-stale` and
`x-ofm-truncated` boolean headers, no-store, nosniff and a restrictive CSP. It is
untrusted text: the UI must sanitize rendering and disable remote resources,
embedded HTML/script/iframes, executable links and automatic image loads.

File trees have at most 1000 rows and 220 KiB after normalization. Larger trees
or upstream pagination that would omit members fail closed. An LFS SHA-256 comes
only from `lfs.oid`; a regular Git SHA-1 is never promoted to SHA-256. Directory
sizes and absent values are null. GGUF `Q2_K`…`Q8_0`, `IQ*`, F16/FP16 and BF16
are recognized case-insensitively; projector kind is `mmproj`.

## Download and import behavior

A plan pins file URLs to the detail revision. Selecting one GGUF shard includes
all sibling shards and validates their count. A unique projector is included;
multiple projector choices emit `PROJECTOR_SELECTION_REQUIRED`. The UI must ask
the user to select the matching projector before downloading a vision model.
`fileNames` takes precedence if also sent with `quant`. An ID-only plan previews
all weight alternatives with `SELECTION_REQUIRED`; downloading always requires
an explicit selection. Total bytes include every selected shard/projector.

Downloads use `ctx.jobs.run({kind:'market.download'})`. Poll `/jobs/:jobId` or
consume SSE, cancel with `/jobs/:jobId/cancel`. The terminal public result is
`MarketJobResult`; no paths or token are returned. `market.imports.updated`
publishes `{count}` after atomic import writes/removals and refreshes the gateway.
Stale plans cannot start a download. Every download, including permissive models,
requires `acknowledgeLicense:true`; absent confirmation is HTTP 403.

`downloads.ensureExternal({files,token?},job)` accepts host-derived HF files only.
It reuses B1's Range/If-Range/ETag journal, cancel/resume, quota, full streaming
hash, disk headroom and quarantine/atomic content address. LFS hash is mandatory.
Non-LFS uses `sha256:null`, computes a local SHA-256 after download, and returns
`upstreamSha256:null` plus `UPSTREAM_SHA256_UNAVAILABLE`. This supplies integrity
for future local reads, without claiming an upstream pin or signed provenance.

Sharded GGUF needs sibling filenames for llama.cpp. B1 builds and rehashes a
private derived layout with safe paths, no links, a disk reservation, atomic
promotion and quota accounting. `SHARD_LAYOUT_REQUIRES_EXTRA_DISK` warns that a
full additional weight copy may be needed; filesystem cloning is opportunistic.
These layouts use the existing restricted ASCII filename policy. This can reject
unusual Unicode shard filenames even when the ordinary content download is safe.
Downloaded bytes/layouts remain cache when an import is removed; removal revokes
the logical import and new inference requests, and does not delete shared files.

The persistent record is `state/market-imports.json`, maximum 250 imports / 800 KiB,
with repo, revision, file names, hashes, size, license metadata and explicit user
approval. No absolute path or credential is stored there. The private port
`ctx.marketModels.{list,isApproved,resolve}` resolves admitted files through B1.
`resolve(id)` returns `{path,sha256,size,repo,revision,file,license,userApproved:true,
trusted:false,source:'market',...}` to the host only. Non-GGUF imports remain in
the library, with `NOT_A_RUNNABLE_GGUF`, and are absent from the LLM list.

B2 model/start results carry `source:'market',trusted:false,userApproved:true`
and warning DTOs `{code}`. Builtin catalog admission and executable trust are
unchanged. Start/restart checks approval and verified files. Active model requests
check current approval without hashing the entire model for every chat request.
Removing an import hides it from model lists and rejects subsequent requests.

## Hosts, cache, token and licenses

See [NETWORK_HOSTS.md](../../packages/local-hub/market/NETWORK_HOSTS.md). Primary
is `hf-mirror.com`, fallback `huggingface.co`; HTTPS LFS redirects are restricted
to `cdn-lfs(?:-[a-z0-9]+)*.hf.co` / `.hf-mirror.com` and the host port's allowlist.
No userinfo, alternate scheme/port, unbounded redirects, cookies or ambient auth.
The narrower allowlist deliberately rejects Xet/AWS CDN hosts; some newer HF
repositories may therefore fail download rather than expanding authority.

Metadata is limited to 2 MiB per response; requests timeout after 10 seconds with
one retry per origin and three redirect hops. Retry-After is honored within a
5-second wait cap. Search cache TTL is 5 minutes, detail/tree 30 minutes, README
60 minutes, using ETag/If-None-Match. Public cache lives under
`state/market-cache`; 128 entries / 16 MiB maximum. Both memory and disk caches
serve stale data with `stale:true` after network/timeout/server failure, including
after restart. Authentication denial and unsafe/invalid responses fail closed;
cancellation never returns stale data.

Optional HF token uses only encrypted `ctx.secrets` key
`market.huggingface.token`. Token operations return status only. Download's
`gatedToken` is transient for that job and does not update the stored token.
Tokens are Bearer headers exclusively to the named HF origins; cross-host
redirects strip authorization. Authenticated responses use memory-only cache.
No tokens enter URLs, journals, events, logs or public read models. The UI should
send a token only after explicit user input, clear its input afterward and avoid
browser persistence. A gated model may still require accepting its upstream terms.
For a gated resume, submit the same selection to `/market/download` again with
the stored or transient token. The generic `/downloads/resume` does not read HF
secrets and may fail gated access; the partial range journal is retained.

Commercial permission is a conservative metadata projection: exact Apache-2.0,
MIT, BSD, CC0 and CC-BY identifiers map to true; explicit NC to false; SA, custom,
multiple or unknown licenses to null. Metadata is not a reviewed license file.
Every plan includes `LICENSE_NOT_VERIFIED` and `MARKET_UNTRUSTED`. UI labels must
say user-approved external model, show the declared license and uncertainty,
and link the pinned upstream model/license for the user to review. Neither
commercialOk nor user acknowledgment grants signed builtin catalog trust.

## UI requirements and verification

B7/B9 should provide search with debouncing/abort, sort, task/library/license/tag
filters, cards with downloads/likes/trend/unknown values and gated badge, a detail
drawer with safe markdown/cardData, files with quant/size/hash/projector selection,
download plan confirmation showing total bytes/license/warnings, progress/cancel
and an imports library with remove/start. Use `encodeURIComponent(id)` for model
paths; import IDs are the separate `market-<sha256>` form. Display stale metadata
and experimental/user-approved state. No UI code derives paths or starts engines
directly; download acknowledgment must be a deliberate user action.

Focused offline tests use tiny local assets and real captured mirror JSON in
`market/tests/fixtures/PROVENANCE.json`. Run `node --test --test-concurrency=1
packages/local-hub/market/tests/*.test.mjs`. B0 owns the remaining host seams and
runs `node --test packages/local-hub/market/tests/integration-check.mjs` after
applying the handoff patch. An explicit mirror-only live metadata smoke is
`node packages/local-hub/market/tests/live-smoke.mjs --live --capture-fixtures
--evidence <absolute-owned-evidence-directory>`. It does not download weights.
The 2026-12-12 smoke observed 30 qwen rows, the pinned Qwen 0.5B repo, 12 files,
4856 README bytes, and the published Q2_K size/hash. Model download and inference
against that real repo are not verified by this metadata-only smoke.
