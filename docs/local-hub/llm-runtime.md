# Local Studio LLM runtime

The default adapter runs an official, pinned llama.cpp release as an owned
loopback sidecar. OFM performs catalog admission, hash verification, planning,
queueing and protocol forwarding. Inference remains in llama.cpp. There are zero
new npm dependencies and no bundled binaries or model weights.

## Status and engine matrix

| Engine | Delivery | Current evidence | Product state |
| --- | --- | --- | --- |
| llama.cpp CPU, Windows x64 | Implemented install/verify/start/stream/cancel/stop adapter | TESTED with synthetic HTTP/process fixtures; real smoke evidence recorded separately | Experimental until the exact model/build evidence is reviewed |
| llama.cpp CUDA/Vulkan/Metal | Same adapter with catalog-selected official assets | TESTED planning only; backend execution unverified | Experimental |
| ik_llama.cpp | Optional future external adapter | SOURCE research only; divergent flags and quants | Hidden |
| MLX-LM | Optional future Apple text adapter | SOURCE research only; does not imply MLX vision | Hidden |
| Lemonade | Optional future AMD/heterogeneous adapter | SOURCE research only | Hidden |
| user-installed Ollama / LM Studio | Existing OFM external-runner seam retained | Existing seam has its own evidence; no new inference claim | Existing product policy |

No benchmark here establishes that OFM is faster than Ollama or LM Studio.
Synthetic fixtures establish mechanisms and arithmetic, never a performance win.
The result schema is `packages/local-hub/bench/result.schema.json`; raw CPU smoke
evidence is kept outside the repository under the task's `evidence/llm` directory.

## Catalog and lifecycle

`createLlmModule(ctx)` is the sole LLM module factory. `resolveEngine` must return
`{trusted:true,entryId,version,backend,file:{name,size,sha256,url[]},
executables:[{path,sha256,size}],capabilities}`. `version` is the immutable build
(such as b12977), not a semantic alias. Missing trust, executable hashes or a
required host port fails closed. The adapter never resolves “latest”.

All downloads use `ctx.downloads.ensure`. Archives use `ctx.archive.extract` with
a nonexistent destination, byte/file/ratio bounds and B0's traversal/link guards.
The archive hash is checked before extraction; reviewed executable hashes are
checked before installation. The immutable target is
`engines/<entryId>/versions/<version>/<executables.path>`. The adapter keeps a
separate private active receipt and rehashes every installed file before launch.
A running version is never overwritten; duplicate target installs return LH_BUSY.

The process port receives one argv array, a hub-owned cwd and `env:{}`. B0 supplies
the restricted system/home/tmp environment. Session tokens are random for each
launch and never persisted. Readiness checks public `/health`, authenticated
`/v1/models`, and rejection of a deliberately wrong token. `/health` alone cannot
prove authentication. Ports, token headers, executable paths and argv stay private.
Raw stderr is never a public log; bounded fixed log codes are exposed instead.

Stop awaits the owned process tree. Unexpected exits clear readiness and permit
at most two restarts per minute, with backoff; exhausted retries remain error.
Restart does not claim an interrupted request succeeded. File integrity failure,
failed stop, failed load and absent endpoint remain explicit failures.

## Tuning shown to users

The GGUF reader parses v2/v3 headers, all KV types, bounded arrays and tensor
directories without reading tensor payloads. Oversized tokenizer arrays/strings
are skipped with their lengths retained. Unknown GGML types have unknown size;
they cannot pass admission. Quantized sizes use stored block-row sizes.

The planner budgets the actual tensor directory, attention KV at the allocated
context/slots, scratch, projector/vision buffers, optional draft memory and host
reserve. Available memory is refreshed on load. Dedicated GPU reserves start at
max(512 MiB, 8% total), with at least 1 GiB on display GPUs; host reserve starts at
max(2 GiB, 15% physical). These are estimates, not guaranteed allocations or speed.
Apple unified memory shares one budget across CPU and GPU.

Context is specified per slot. The argv contains total context = per-slot × slots.
The original request is retained as `requestedContext`, and a reduced allocation
adds a warning. `0` never silently requests a model's million-token training window.
Hybrid/recurrent architectures require a supplied recurrent-state estimate;
vision requires projector and activation estimates. Unknown memory is a refusal.

Dense placement maximizes safe GPU layers after preserving context. Reviewed MoE
expert tensor names can be assigned to CPU using anchored exact-name patterns.
This does not prune experts or change top-k routing. Tensor splitting uses layer
mode and proportional budgets; two T4 cards are independent 16 GiB devices.
The T4 baseline uses f16 KV and flash attention off, with no bf16 or FA2 assumption;
llama.cpp-specific flash kernels can be calibrated later.

Flags for load-mode versus legacy mmap/mlock, speculative draft, n-gram lookup,
and prompt caching require the pinned build's capability lock. Generic
`cacheType` maps to both `-ctk` and `-ctv`; no unsupported `--cache-type` alias is
invented. Quantized V with flash disabled requires explicit backend proof. Jinja
templates and tool definitions are forwarded; OFM never executes generated tools.

| Tier | Initial model suggestion | Context and limits |
| --- | --- | --- |
| tier0 CPU / shared Iris Xe | Tiny SmolLM2-135M for verification; a licensed 0.5–2B instruct GGUF for use | Start 2–4K, one slot; CPU/Vulkan comparison requires measurements |
| 8 GiB dedicated | 2–4B Q4_K_M or similar reviewed variant | 4K initial; projector/KV can dominate spare memory |
| 12 GiB | 4–9B quantized candidate | 4K initial; use actual file/tensor bytes |
| 16 GiB | 8–14B quantized candidate | Context/quant depend on measured headroom |
| 24 GiB | 14–27B quantized candidate | Avoid sizing a MoE by activated parameters |
| 32 GiB+ or multi-GPU | 27B or selected MoE with CPU experts | Host RAM, per-card buffers and all shards still required |
| Apple unified | Select against current available/recommended working set | Never add “GPU memory” to system RAM |

These are unverified selection suggestions, not model-quality/compatibility
certifications. Qwen4-35B-A3B includes large auxiliary embedding/MTP tables; R3
records roughly 32.9 GB Q4_K_M shards plus projector. It is not an ordinary 35B-A3B
download. Qwen3.5 Q4_K_M also exceeds the approximate 20 GB Kaggle scratch budget.
Each weight license is checked separately from llama.cpp's MIT code license.

## Router and VRAM leases

One model is active by default. FIFO queueing drains active callbacks before
swaps; requests for the same active model can share the configured slot limit.
A lease lasts until the callback has consumed or cancelled its entire stream.
Queued and loading requests observe cancellation. Failed swaps leave none after
confirmed cleanup, rather than pretending a previous model was restored. Idle
unload defaults to five minutes and explicit start/stop use B0 jobs.

`engine.withModel(modelId,fn,{signal})` is the host-only gateway hook. It returns
the callback result; it can fail LH_NOT_READY (missing ports), LH_NOT_FOUND
(uninstalled model), LH_BUSY (active external VRAM lease), LH_RATE_LIMITED (queue
full), LH_CANCELLED, LH_CLOSED or a fixed load/stop error. B0 must retain this
callback around the full upstream response consumption and propagate its signal.

The frozen arbitration protocol is `vram.request
{leaseId,jobId,engineId,kind,minimumBytes}` followed by `vram.granted
{leaseId,jobId,granted:true}` or `vram.denied {leaseId,jobId,reason}`. Idle LLM
workers stop and confirm before granting enough estimated VRAM; busy workers or
unknown/insufficient memory deny. With no LLM active, the responder grants without
claiming it created memory. A five-second release deadline suppresses late grants.
After a grant, LLM loading remains blocked until the requester stops/confirms its
worker and emits `vram.released {leaseId,jobId}`. Whole-system free memory is still
B1 admission's responsibility. This responder does not prove another GPU is free.

## Gateway and compatibility proposal

`client.chat(body,onFrame,{signal})` and `client.completions` carry OpenAI frames,
fragmented tools, usage and cancellation. Vision requires an active projector
and supplied image data; arbitrary URLs/files are rejected. `client.complete`
projects through OFM's existing stream decoder for the existing forward layer.
Anthropic/Gemini conversion remains that layer's responsibility.

`createOllamaFacade(...).request({method,path,body,signal,onData})` is a B0 patch
proposal, not a second listener. Supported paths are tags/show/ps/chat/generate;
streaming emits NDJSON objects. Unknown digest, size, context, memory and counters
remain null/omitted. Context changes, template overrides and unsupported thinking
are explicit errors. `/api/pull` returns 501 and directs users to the Models page.
All mounting must remain behind OFM's existing inference authentication.

## Benchmarks and honest interpretation

`llamaBenchArgv` supplies pp512/tg128 and a build-validated subset of tuning flags.
`runStreamGrid` runs all requested C=1/2/4 lanes, records every failure, and keeps
server counts separate from SSE frame count. TTFT is first nonempty semantic
delta, TTFC is first content, and client decode rate is (tokens−1)/(last−first).
The server prefill/decode rates use its timings. Missing counts/rates are null.
GPU telemetry is an optional injected probe with fixed `NVIDIA_MEMORY_ARGS`;
sampled system-wide peaks can miss short allocations and are not process VRAM.

Comparison detects user-installed Ollama at its default numeric loopback port.
The host must authorize same-GGUF import and verify effective context/KV settings.
If that proof is unavailable, the competitor result is NOT_RUN/unknown. Existing
daemon KV settings are not silently changed. This phase provides that injected
comparison seam, not an unverified importer or a command that restarts Ollama.
LM Studio can be measured through the OpenAI client; automated LM Studio control
is not implemented.

A verdict needs complete matched artifacts, tokenizer/template/projector hashes,
hardware, context, KV, seed, cache state and output cap. At least three matched
real trials are required. A decode win requires >=10% geometric-mean gain, paired
95% bootstrap confidence excluding parity and <=5% p95 TTFT regression. Otherwise
the result is tie/unknown. Thinking settings and cold/warm cache states stay
separate. The Markdown report shows failures alongside successful trials.

## UI DTOs for Models / Chat / Benchmarks

The module registers `/api/management/local-hub/llm/models`, `/llm/runtime`,
`/llm/metrics`, `/llm/slots`, `/llm/logs`, plus POST `/llm/install` (version,
backend,os,arch), `/llm/verify` (empty), `/llm/start` and `/llm/stop` (modelId).
Long operations return B0 Job DTOs immediately. Every current capability remains
experimental. Constructors do not download or spawn.

Model rows contain `{id,displayName,family,quant,size,context,installed,loaded,
vision,evidence,state,license}`. `vision:null` means projector present but no
reviewed real vision proof; unknown sizes/contexts/commercialOk are null.
Runtime contains `{engine,inference:{state,modelId,activeRequests,queuedRequests,
expiresAt,counters,swaps}}`. Counters distinguish completed/failed/cancelled and
last load latency. Benchmarks use the trial schema plus verdict
`{winner,deltas,confidence,caveats,failures,pairs}`. No DTO exposes a private path,
port, session token, command environment or raw prompt log.

### Management chat SSE

`POST /api/management/local-hub/llm/chat` accepts
`{modelId,messages,tools?,maxTokens?,temperature?}` with the same privileged
management cookie and same-origin fence as other hub routes. No inference
forwardKey is sent by the UI. The host uses `client.chat` and the private router
connection; it holds the model lease until the upstream stream is consumed or
cancelled. `messages` uses OpenAI roles, text, assistant tool calls/tool results,
and optionally caller-supplied image data URLs. Remote URLs/local files are
rejected; image input still requires a loaded projector. Tools are declarations,
never commands executed by OFM.

The request body is bounded to 64 KiB, messages to 256, tool definitions/calls to
64, `maxTokens` to 1..32768, and temperature to 0..2. Unknown envelope, message,
part and tool fields are rejected. Each output frame is at most 256 KiB and the
route waits for downstream drain with a 15-second bound. Upstream nonpublic
metadata is discarded by an explicit OpenAI projection. Content, reasoning,
fragmented function arguments, finish reasons and usage remain streaming.

Normal frames are unnamed `data: <OpenAI chat.completion.chunk>` events. The
terminal named event is `done` with `{status:"done",modelId,usage}`, then
`data: [DONE]`. Cancellation emits `cancelled` with
`{status:"cancelled",error:{code:"LH_CANCELLED",message}}`, then `[DONE]` when the
response is still connected. Browser AbortSignal/client disconnect cancels the
upstream and releases the lease; a disconnected browser cannot receive a
terminal event. Errors before headers use the standard JSON error envelope;
errors after the first chunk emit `event: error` with `{error:{code,message}}`
and `[DONE]`. The UI must treat that event as failed, even if it saw content.
This stream has no event replay and is separate from the hub job event feed.

### Management benchmark jobs

All paths below have the same `/api/management/local-hub` prefix and privilege
fence. The run/compare POST response is `{job:Job}` immediately; use its `id` to
poll the result or cancel with `POST /jobs/:id/cancel` and `{}`. Closing the POST
response does not cancel an already accepted background job.

| Method | Suffix | Request / response |
| --- | --- | --- |
| POST | `/llm/bench/run` | `{modelId,prompt?,maxTokens?,repetitions?,concurrency?}` -> `{job}` |
| POST | `/llm/bench/compare` | Run body plus `competitor?` (`"ollama"` or `"lmstudio"`) -> `{job}` |
| GET | `/llm/bench/:id` | `{result:{schemaVersion:1,id,jobId,kind,modelId,state,status,errorCode,metrics,baseline,competitor,winner,deltas,confidence,pairs,failures,caveats}}` |

Defaults are a fixed short prompt, maxTokens=128, repetitions=3,
concurrency=[1,2,4], and competitor="ollama". Prompt bytes are bounded to 8192;
maxTokens is 1..4096, repetitions 1..5, and concurrency is a unique nonempty
subset of [1,2,4]. The job deadline is ten minutes; each upstream request has
the existing two-minute harness timeout. Only the engine's measured effective
context/KV configuration is used; clients cannot submit paths, URLs, tokens or
argv. One router lease covers the entire grid. Requested concurrency is offered
against the existing engine slot/queue configuration; it does not reconfigure
the engine's parallelism.

`metrics` contains `{trialCount,ok,error,cancelled,ttftMs:{median,p95},
ttfcMs:{median,p95},prefillTokS,decodeTokS,clientDecodeTokS,aggregateTokS,loadMs}`.
Time units are ms and rate units are tok/s. Missing measurements are null.
Rates are arithmetic means of successful measured lanes; failed lane counts
remain visible. The summary combines requested concurrency lanes; the raw
bench harness/trial schema is required for detailed lane analysis.

`baseline` and `competitor` contain `{engineId,status,reasonCode,metrics}`;
competitor is null for a standalone run. Result status is
`NOT_RUN|ok|partial|error|cancelled`; the separate B0 `state` is
`queued|running|succeeded|failed|cancelled`. A succeeded measurement job can
honestly return `NOT_RUN` if the model/runtime/effective context is unavailable,
or `partial` if a competitor is unverified. Pending jobs are `NOT_RUN`;
failed/cancelled jobs expose their fixed error code and no invented rates.
The full bounded result (<=4096 bytes) persists in B0 job history and follows
its retention, restart/interruption and cancellation semantics. No raw prompt,
response, upstream metadata, private path or unbounded result files are saved.

Ollama comparison reuses detection and the owner-authorized same-GGUF/effective
KV/context verifier. Missing daemon or verifier leaves the competitor
`NOT_RUN`, winner `unknown` and an explanatory caveat. LM Studio automation
returns `NOT_RUN/LH_NOT_SUPPORTED`. Neither path downloads/installs a competitor
or restarts/configures an existing daemon. Host-only
`benchmarkOptions:{prepareOllama,runOllama}` can supply reviewed local adapters;
neither callback is supplied by HTTP. Management measurements remain TESTED
experimental evidence, so this route cannot promote a performance win. The
existing raw verdict function supports reviewed matched real evidence separately.

## Provenance

No Strata code, assets, branded fonts/icons, installers or config writers were
copied. No upstream inference code was embedded. Runtime API/flag references:
llama.cpp `common/arg.cpp` and `tools/server/README.md` at
`3118aeab4c604f6a9bb958e0230b377101ae1357`; b12977 release pins are independently
recorded in R3 and the smoke manifest. Source-era flags are not assumed present
in b12977 without its capability lock. Network hosts are in
`packages/local-hub/engines/llm/NETWORK_HOSTS.md`.
