# Local Studio image and video module

All engines, models and capabilities in this module are **experimental**.
Focused offline tests exercise authored fake HTTP/WS services and the real B0
Jobs/Events/Registry/API code. Real engine inference, GPU quality/performance,
portable runtime layout and live Comfy node capture are **NOT_RUN**. Source and
synthetic TESTED evidence do not establish INTEGRATED or VERIFIED-REAL product
behavior. B0 owns product entry, packaging, forward routing and final promotion.

## Engines, install identity and license boundary

OFM's authored JavaScript and JSON contain no inference implementation or copied
ComfyUI Python code. Engines/weights are user-triggered sidecars and never enter
the desktop installer. Zero new npm/runtime dependencies are introduced.

| Engine/backend | Code license | Immutable archive identity | Download bytes | Unpack admission budget |
| --- | --- | --- | ---: | ---: |
| Light Windows x64 CPU | MIT | sd.cpp `master-1221-9e2415c`, `sd-master-9e2415c-bin-win-cpu-x64.zip` | 20,597,740 | 4 GiB cap, not measured size |
| Light Windows x64 Vulkan | MIT | Same release, `sd-master-9e2415c-bin-win-vulkan-x64.zip` | 32,625,056 | 4 GiB cap, not measured size |
| Light Windows x64 CUDA12 | MIT | Same release, `sd-master-9e2415c-bin-win-cuda12-x64.zip` | 441,745,528 | 4 GiB cap, not measured size |
| Light Linux x64 CUDA | MIT | No reviewed vendor release asset found | unknown | **ASSET_UNAVAILABLE**, no invented digest |
| Pro Windows x64 CUDA12.6 | GPL-3.0-only, separate user-downloaded process | ComfyUI `v0.48.0`, `ComfyUI_windows_portable_nvidia_cu126.7z` | 1,940,385,665 | 12 GiB cap, not measured size |

Published release-asset SHA256s are pinned in `engines/media/descriptors.mjs`:

- CPU: `26b0f5d6f8c3c76be01638011837bbcf0a5a6c60036287ce265f374f49bb649b`
- Vulkan: `3e4ae0485222a6e4a74cb2403a33340f69045a01f8e963db44ba76c6e9f55bbe`
- CUDA12: `d1113ee454c9f4304b27096e98c2b276bf3b3b69c7dcc504bd45512fb36e30ad`
- Comfy portable: `0b30c6538e235521bf38e0cf751c45fb4bc756a1e8aaae4e3115cfd8c7e50684`

Metadata identities came from anonymous GitHub release API GETs; no archive was
downloaded or executed. sd.cpp release revision is
`9e2415c1b05ae79ca0edea86c9c443e50426aaa8`; API research source pin is
`91b4977e78f70adb32ed5ffb5a6eb973ce15b4f5`. Their runtime compatibility is
UNVERIFIED and must be captured before promotion. CUDA DLL/driver dependencies,
the exact executable path in each vendor archive, Comfy portable Torch/T4
compatibility and per-executable publisher hashes remain admission work. The
upstream CUDA runtime archive is not silently downloaded. B1's signed catalog
must admit each required artifact independently before a functioning install can
be claimed.

Installation calls only `ctx.downloads.ensure({entryId,fileNames},job)` and
`ctx.archive.extract(archive,dest,{...limits,signal})`. It rehashes downloaded bytes, rejects
outside-hub paths, creates a per-install immutable directory, hashes every regular
extracted file and atomically updates the active pointer. Old versions remain for
recovery. Archive extraction must reject links/reparse points, hardlinks, ADS,
traversal, duplicate/case collisions and bombs before writing members. No shell,
git/pip update or downloaded installer is executed. Engine start rehashes the
whole installation; B0 additionally requires executable trust before spawning.

B0 checkpoint `cc557e1c4d7cc2046741ed3481ad3bff753d69c3` is merged here.
Its shared extraction contract admits up to 16 GiB / 100000 entries, with disk
preflight, cancellation, a missing destination and one system-tar extraction.
This resolves the former shared 2 GiB limit for Light's 4 GiB ceiling. B3 still
passes a conservative 10000-entry limit. The inert TAR integration test proves
exact immutable bytes pass through `ctx.archive.extract`; it does not establish
vendor ZIP/7z portability. Comfy install retains explicit `UNSUPPORTED_7Z`
before download and exposes the same blocker in its release DTO: this is B3's
portable admission guard, while the shared reader now supports 7z where the OS
reader does. Clearing it still needs review/verification of the real portable
layout, extracted size/count, trusted executables and runtime dependencies.
No custom decoder or 7-Zip helper download exists. Missing asynchronous host
ports fail closed with `LH_NOT_READY`.

Both engines use a host-side token proxy. Its randomly generated per-session
secret is retained in a closure, never a DTO/query string. Comfy WS authenticates
using subprotocols; `clientId` is routing only. Proxy routes have fixed allowlists,
bounded bodies, redirects disabled, browser-Origin rejection and no arbitrary
workflow, DGL, URL download, Manager or cloud endpoint forwarding. sd.cpp also
uses its native private key file. Comfy launches with loopback, explicit isolated
base/input/output/temp/user/models directories, `--disable-all-custom-nodes`,
`--offline`, partner nodes disabled, no Manager-enable flag and conservative
fp16/math-attention flags.

**Isolation limitation:** token authentication protects the proxy. Comfy's raw
random loopback listener remains unauthenticated and can be reached by same-user
local processes that discover its port. This is defense in depth, not an OS
security boundary. Backend URLs/ports are never exposed by OFM. Real ownership,
origin/isolation and GPU-process cleanup must be reviewed before promotion.

Primary code license evidence:

- sd.cpp MIT: https://github.com/leejet/stable-diffusion.cpp/blob/91b4977e78f70adb32ed5ffb5a6eb973ce15b4f5/LICENSE
- Comfy GPL: https://github.com/Comfy-Org/ComfyUI/blob/5be6a557ff5171ae6a289b4e00c1794ee0c532c3/LICENSE
- sd.cpp native API: https://github.com/leejet/stable-diffusion.cpp/blob/91b4977e78f70adb32ed5ffb5a6eb973ce15b4f5/examples/server/api.md
- Comfy server/flags: https://github.com/Comfy-Org/ComfyUI/blob/5be6a557ff5171ae6a289b4e00c1794ee0c532c3/server.py and `comfy/cli_args.py` at that revision.

## Weight policy, fit and defaults

`commercial_ok` here is the model-specific research policy result. Shared
`ModelEntry.license.commercialOk` remains **null** until every chosen checkpoint,
encoder, VAE/conversion and grant has passed B1's concrete artifact admission.
Every row is currently `installable:false`; this is an honest research ledger,
not a second signed download catalog. Conditional/unknown grants are never
cleared merely by a checkbox. No Wan2GP code/workflow is shipped (its Community
License prohibits the contemplated paid embedding without separate permission).

All fit numbers below are **UNVERIFIED planning estimates** with batch 1 and
offload. Download bytes and runtime memory are different. CPU/Vulkan on Iris Xe
and CUDA/T4 performance have not been measured. T4 has no native BF16 or FP8
tensor arithmetic; no FA2/FA3/Sage/Triton/fast-FP8 profile is advertised.

| Model | Weight grant / commercial_ok | Engine candidates | VRAM plan | Host RAM plan | Default proof/preset |
| --- | --- | --- | ---: | ---: | --- |
| SD1.x/1.5 | CreativeML OpenRAIL-M; exact artifact text pending / unknown | Light | 3–6 GiB | 8+ GiB | 512², 20 steps, cfg7 |
| SDXL base1.0 | CreativeML Open RAIL++-M / conditional | Light, Pro | 7–12 GiB | 16+ GiB | 1024², 20 steps, cfg6, Euler |
| SD3.5 Medium | Stability Community exact grant unresolved / unknown | Light | 8–14 GiB offload | 24+ GiB | no unverified default recipe |
| FLUX.1 schnell | Apache-2.0 transformer; component audit / yes subject to chain | Light GGUF; Pro core fp16 if budget | 6–12 GiB GGUF, 12–16 offload fp16 | 24+ GiB | 768², 4 steps, cfg1 |
| Z-Image-Turbo | Apache-2.0 declaration/repo; encoder/VAE audit / yes subject to chain | Light | 4–8 GiB quantized | 24+ GiB | no R4 Comfy graph to fabricate |
| Qwen-Image | Apache-2.0; VL-encoder audit / yes subject to chain | Light | 12–16 GiB heavy offload | 48+ GiB | not the T4 baseline |
| Wan2.1 T2V1.3B | Apache-2.0; UMT5 audit / yes subject to chain | Light, Pro | 8–13 GiB fp16 | 24+ GiB | 512×288, 17f, 24fps, 20 steps, cfg6 |
| Wan2.2 TI2V5B | Apache-2.0; UMT5 audit / yes subject to chain | Light, Pro | 12–16+ GiB | 32+ GiB | 512×288, 17f, 24fps, 20 steps, cfg5 |
| LTX-Video2B v0.9.5 | Version-specific Open RAIL-M / conditional | Pro only | 5–10 GiB | 16+ GiB | 512×288, 25f, 24fps, 20 steps, cfg3 |
| Real-ESRGAN | BSD-3-Clause code, exact weight grant pending / unknown | Pro | 1+ GiB | 4+ GiB | reviewed ×4 template only |

LTX v0.9.6+/LTX-2 have different revenue conditions; they do not inherit the old
2B grant or template. FLUX dev/Kontext noncommercial model operation is excluded
from default generation despite distinct commercial-output clauses. The exact
license URLs/revisions and known SDXL/Wan byte identities live in `media/models.mjs`
and the Kaggle table below. None was downloaded by B3.

Image prompt default: `A red ceramic teapot on a wooden table, soft daylight`.
Video prompt default: `A red paper boat floating slowly in a calm pond, locked
camera, gentle motion`. Negative default is the template's plain text; OFM does
not expand or rewrite prompts. Seeds are explicit JS-safe nonnegative integers.
Image dimensions are bounded/multiples of 8; Wan frames obey 4n+1, legacy LTX
8n+1. Sampler progress is per pass; postprocess/save are separate phases.
Inpaint uses an owned mask image: white/red-channel 1 regenerates the selected
area and black/0 preserves it; the core graph composites the original outside
the mask. Mask polarity/compositing must also be checked in the real SDXL trial.

## Protocols and workflows

Light uses `/sdcpp/v1/img_gen` and `/vid_gen`, never the prompt-embedded extra-args
escape hatch. Requests persist upstream IDs, select only live opaque model-file
IDs/recipes and poll bounded status. Cancellation polls for terminal state or
confirms owned-process termination. Compatibility options/checkpoints/VAE/upscale
lists are queried without exposing absolute upstream paths. The standalone
Light upscale route is absent from R4's native contract: the adapter requires
an explicitly advertised future A1111 `extra-single-image` route and otherwise
fails `ENGINE_INCOMPATIBLE`. Pro's reviewed core upscale graph is the current
implemented upscale path. No raw DGL execution is exposed.

Pro opens WS before submission where possible and reconciles history after
`executing`, `executed` or WS drop. It reconnects at most twice after the first
connection; polling continues without resubmitting a prompt. `progress` is step
progress, not proof of final decode/export. Queue-full/error/interrupt/targeted
delete are explicit. Ambiguous submission errors terminate the managed engine;
no automatic blind retry creates duplicate media. Artifact fetches and aggregate
outputs are bounded, MIME/signature checked, and limited to reviewed save nodes
under the owned `ofm` subfolder.

Ten JSON graphs are imported byte-for-byte from R4 with their original SHA256
manifest: SDXL T2I/I2I/inpaint; FLUX schnell T2I; Real-ESRGAN upscale; Wan2.1
1.3B T2V; Wan2.2 5B T2V/I2V; legacy LTX2B T2V/I2V. R4 supplied no valid Wan1.3B
I2V or Z-Image/Qwen core graph, so none is invented. Video graphs save **WEBM**;
MP4 mux and ZIP export are later work, not advertised controls.

`schemas.json` defines defaults, model-file requirements and exact field bindings.
The validator rejects custom/missing classes, bad required fields, unsupported
enums, mismatched output slots/types, dangling/cyclic links and arbitrary params.
It always checks live `/object_info` before submission. The shipped fixture is
explicitly `SYNTHETIC_SOURCE_PROJECTION`, not a captured engine response. A real
core-only fixture at the selected release is still NOT_RUN and is part of ops
acceptance. Graph hashes describe both original template and injected run graph.

## Jobs, GPU contract and owned gallery

`ctx.jobs.run({kind,phase},handler)` is the sole job authority. `media/jobs.mjs`
only schedules resource access: one generation lane across both engines and
at most one active request per engine. B0 owns status/persistence/cancel/SSE.
Media stores private replay request data separately, without duplicating job
state. Navigation does not affect jobs. Retry requires a failed/cancelled job and
creates a new ID; automatic replay after a host restart is deliberately refused.

GPU handshake through B0 Events (no B2 private calls):

| Event | Payload / meaning |
| --- | --- |
| `vram.request` | `{leaseId,jobId,engineId,kind,minimumBytes:number|null}`; wait for arbiter |
| `vram.granted` | `{leaseId,jobId,granted:true}`; arbiter has confirmed LLM release and capacity |
| `vram.denied` | Matching lease/job IDs; fail before generation |
| `vram.cancelled` | Request timed out/aborted/denied; arbiter must withdraw any late grant |
| `vram.released` | Matching IDs + engineId + `reason:finished|cancelled`; emitted only after confirmed sidecar stop |
| `media.progress` | `{jobId,phase,step,steps,percent,etaSeconds}`; no prompt or media bytes |

Default lease wait is 15s. CPU backend bypasses GPU handshaking. Unconfirmed
stop blocks later generations in this session and never reports a VRAM release.
The arbiter must not forcibly kill active chat; it drains/unloads with real proof.
Real LLM→media→LLM VRAM behavior remains NOT_RUN. `minimumBytes` is a planning
input, never a measured free-VRAM promise or a request to pool two T4s.

Gallery originals and private JSON sidecars live under `<hub>/gallery`; handles
are `gallery/<UUID>`, never an OS path or raw sidecar URL. Sidecars retain prompt,
negative, seed, model/workflow/component hashes and resolved params. Default
quota is 4 GiB, per-artifact/aggregate transfer cap 64 MiB; disk admission keeps
512 MiB headroom. Saves are serialized, atomic and cancellation-cleaned. Reads
rehash bounded bytes, reject links/hardlinks and detect tampering. There is no
new thumbnail/image library: images use authenticated originals as previews;
video thumbnails are absent. Format signatures are sanity checks; ops must still
decode/ffprobe real output to establish media validity and quality.

## UI DTOs and API routes for B7

All management routes below are relative to `/api/management/local-hub` and use
the existing privileged same-origin session. Unknown JSON keys are rejected.

| Method / suffix | Request / result |
| --- | --- |
| GET `/media/status` | `{experimental,queue:{active,waiting,queuedByEngine},engines:[{id,state,version?,backend?,errorCode?}]}` |
| GET `/engines/media` | Engine descriptors/status + pinned release size/unavailability summaries |
| GET `/engines/media/:id/models` | `{models:[{id,category,experimental:true}]}` from the running engine; empty when stopped |
| POST `/engines/media/:id/install` | `{entryId}` → `{job}` |
| POST `/engines/media/:id/verify`, `/start`, `/stop` | `{}` → `{job}` |
| GET `/media/models` | Research rows: `{id,family,state,license:{code,weights,commercial_ok,commercialOk:null},minVramGB,minRamGB,installable:false,...}` |
| GET `/media/workflows` | `{workflows:[{id,kind,modelId,state,inputs,modelFiles,sha256}]}` |
| POST `/media/images`, `/media/videos` | `{engineId,modelId,workflowId,params,inputId?,maskId?}` → `{job}` |
| POST `/media/jobs/:id/retry` | `{}` → `{job}` with a new ID |
| GET `/media/gallery?limit=60&offset=0&kind=image` | `{items,total,quotaBytes,usedBytes}` |
| GET `/media/gallery/:id` | `{item:{...summary,metadata}}` |
| GET `/media/gallery/:id/file` | Bounded original binary, authenticated, no-store |
| POST `/media/gallery/import` | `{b64,mime}` image only, at most 750 KiB decoded / 1 MiB JSON → `{item}` |
| POST `/media/gallery/:id/delete` | `{}` → `{id,deleted:true}` |

Gallery summary: `{id,handle,kind,mime,size,sha256,createdAt,experimental:true,
width:number|null,height:number|null,frames:number|null,fps:number|null,
preview:original|null}`. Show original images via the authenticated file route;
never attempt to interpret `handle` as a URL. The import size limit is deliberate;
large-input streaming and server-side file pickers are not implemented here.

The live inventory is advisory and refreshed on every request. Light reads
`/sdcpp/v1/model-files`; Pro reads the core checkpoint, diffusion, CLIP/dual-CLIP,
VAE and upscale loader enums from `/object_info`. Categories include
`checkpoints`, `diffusion_models`, `text_encoders`, `vae` and `upscale_models`.
Only relative IDs and safe categories are projected; raw upstream paths,
settings and credentials are excluded. Duplicate category/ID pairs are removed,
IDs are bounded to 300 UTF-8 bytes, and at most 512 rows are returned per request.
Malformed top-level inventory fails with `LH_NOT_SUPPORTED`; unsupported or
unsafe individual entries are omitted. Request cancellation reaches the
sidecar read. An inventory row does not admit weights, clear a license or make
an unverified workflow available; `/media/models` remains the research ledger.

Use core `/jobs/:id`, `/jobs/:id/cancel` and `/events`. UI phases are
`preflight/load/generate/postprocess/save`; unknown progress/ETA is null. Only
capability-authorized controls are enabled. All model memory figures carry an
estimate label. Gallery metadata/reuse are subject to the same model installation
and license policy; they do not bypass it.

Model resolution calls B1's exact port:
`catalog.resolveModel({modelId,engineId}) -> {trusted,entryId,files,bindings}`.
Missing trust/files/bindings fails before creating generation work. For Light,
`bindings.component={recipe,models:{slot:opaqueEngineFileId}}`; for Pro it maps
schema model parameter names to installed filenames (`checkpoint`, `diffusion`,
`textEncoder`, `clipL`, `vae`, `upscaleModel`). `bindings.params` contains reviewed
preset defaults. B1 still must create/review the physical installed model view;
the module does not infer a path or silently copy/download weights.

The host-only `createMediaGateway(module)` supports synchronous
`images({model,prompt,n,size,response_format,ofm},{signal})` with
`response_format=b64_json|file_path`. Standard OpenAI `url` response mode is
explicitly unsupported; `file_path` is the OFM opaque-handle extension. Images
return `{created,data:[{b64_json}|{file_path}]}` after completion. Video accepts
`{model,prompt,negative,width,height,frames,fps,seed,steps,cfg,ofm}` and returns
`{id,object:video.job,status,experimental:true}` for a 202 response. Neither
function installs a raw `/v1` route itself. Exact B0 forward patch proposal:
`packages/local-hub/media/forward-seam.patch.md`. ForwardKey video polling is a
separate narrow proposed seam; management polling is already supplied by B0.

## Exact Kaggle verification handoff

Ops alone uses the existing Kaggle credential, official CLI and designated lab.
No credential is read by this module; no live tunnels/public listeners or uploads
of unrelated local files. Save evidence to
`.ofm-task-data/local-hub/evidence/media-kaggle/<run-id>/`. Active GPU budget:
at most 10h, reserve 2h for failures/artifacts under a 12h session. Start with one
T4; the second GPU does not automatically increase Comfy's usable memory.

1. Record UTC timestamp, GPU UUID/driver/free memory via `nvidia-smi`, CPU/RAM,
   disk free, Python/Torch/CUDA versions, device capability and BF16 support.
   Confirm SM75 and no BF16/FA2 assumptions. Record only named fields, no env dump.
2. Admit a reproducible native SM75 binary or verify the pinned Comfy portable/
   Linux environment with preinstalled Torch. Do not fetch a Windows portable on
   Linux or assume this missing Linux CUDA asset works. If a compatible immutable
   native build is unavailable, mark Light NOT_RUN; independently test Pro.
   Resolve any wheel-host exception through the orchestrator; no floating pip
   upgrade or custom nodes. Capture binary/package hashes before execution.
3. Run only argv arrays in a private lab cwd, loopback listen, no Manager/custom/
   partner nodes, offline flags. Capture real `/system_stats`, `/object_info`,
   sd.cpp `/capabilities`, `/sdapi/v1/options`, `/sd-models`; preserve SHA256 of
   every capture. Run this module's validator against that actual object_info.
4. For each phase, admit weights + largest staging file + environment/cache +
   outputs + at least 2 GiB headroom against measured free disk. Download once
   to partial content storage, hash, atomic rename; avoid an HF-cache duplicate.

| Order / watchdog budget | Exact immutable artifacts | Trial / pass criteria |
| --- | --- | --- |
| A SDXL, 30–90 min | `stabilityai/stable-diffusion-xl-base-1.0@462165984030d82259a11f4367a4eed129e94a7b/sd_xl_base_1.0.safetensors`; **6,938,078,334 B**, SHA256 `31e35c80fc4829d14f90153f4c74cd59c90b779f6afe05a74cd6120b893f7e5b` | Same teapot prompt, seed42; 512²/2step loading smoke then 1024²/20step/cfg6/Euler. Drive through OFM facade→engine→gallery; valid decoded PNG/exact dimensions/nonflat finite pixels + visual object match. Queue2, cancel pending/running, generate again. |
| B Wan2.1 T2V1.3B, 45–150 min | `Comfy-Org/Wan_2.1_ComfyUI_repackaged@d6258323e18f14c60d37899da97ca555f3118259`: `split_files/diffusion_models/wan2.1_t2v_1.3B_fp16.safetensors` **2,838,303,560 B**, `be531024cd9018cb5b48c40cfbb6a6191645b1c792eb8bf4f8c1c6e10f924dc5`; UMT5 **11,366,399,385 B**, `7b8850f1961e1cf8a77cca4c964a358d303f490833c6c087d0cff4b2f99db2af`; Wan2.1 VAE **253,815,318 B**, `2fc39d31359a4b0a64f55876d8ff7fa8d780956ae2cb13463b0223e15148976b` | Delete exact owned SDXL scratch after saving evidence. Total weights **14,458,518,263 B**; skip if env+headroom fails disk. Paper-boat prompt, seed42, 512×288/17f/24fps/20step/cfg6. `ffprobe` frame/dimension/fps/duration + contact sheet and human motion review; history/file SHA256. Verify cancellation and normal next run. |
| C Wan2.2 5B, only if budget, 45–180 min | Reviewed DiT **9,999,658,848 B**, `456f901338bd9eadbded3828b819109a9b68e8a525ca5cf8d0049a69fcfeca1e`; `city96/umt5-xxl-encoder-gguf@b535255bee98c2b0a59ea7c0ae2dcd0c6657b3b7/umt5-xxl-encoder-Q4_K_M.gguf` **3,655,145,312 B**, `17cf97a5bbbc60a646d6105b832b6f657ce904a8a1ad970e4b59df0c67584a40`; Wan2.2 VAE **1,409,400,960 B**, `e40321bd36b9709991dae2530eb4ac303dd168276980d3e9bc4b6e2b75fed156` | Prefer Light with reviewed quantized encoder, total **15,064,205,120 B**. Pro core cannot load GGUF merely by extension; no custom loader. Full fp16 chain **22,775,459,193 B** exceeds a 20GB working disk. Run T2V then I2V 512×288/17f/24fps/20step/cfg5; optional49f480p only after proof. Skip with NOT_RUN if disk/engine missing. |

The Wan2.2 repack revision for its DiT/VAE is
`Comfy-Org/Wan_2.2_ComfyUI_Repackaged@5df3a4a3ed0628002308022198249dbbbd045d09`.
Model/encoder conversion provenance and all grants must be retained; hashes alone
do not clear licensing. Later optional FLUX/LTX trials require their unresolved
component manifests and do not displace the SDXL/Wan2.1 baseline.

For each run preserve exact non-secret argv, engine commit/build/hash, GPU/driver/
Torch version, weight names/revisions/hashes, resolved request/template/run graph
hashes, raw API/history/stage logs, cold/warm encode/sample/decode times, peak
per-GPU VRAM/RSS and disk, output checksums/PNG/WEBM/contact sheet/ffprobe JSON.
Induce WS loss without duplicate submission; test model-missing, disk-full,
oversize-output, pending/running cancellation and restart reconciliation. Real
LLM arbitration uses an already available verified LLM and confirms memory falls
before grant and sidecar exits before release. If no LLM exists, retain synthetic
TESTED status for that seam. Same seed across backends is not a pixel-equality or
performance claim. A short low-resolution proof does not establish 720p quality.
