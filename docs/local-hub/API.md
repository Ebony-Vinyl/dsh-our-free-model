# Local Studio management API v1

All routes use the existing standalone origin, prefix `/api/management/local-hub`.
They require the existing privileged management session cookie and same-origin
checks. A forwardKey or basic session alone is denied. Use the existing frontend
`management()` helper, including `x-ofm-lang: en|zh`; never put tokens in URLs.
The workflow (including task/planning, CLI plan and `ofm-workflows` MCP/one-click
agent MCP configuration), memory and code-review modules added on 2026-12-19 are
documented in [workflows-memory-code-review.md](workflows-memory-code-review.md).

| Method | Suffix | Success DTO |
| --- | --- | --- |
| GET | `/status` | `{schemaVersion:1,state:"ready",modules:[{id,state}],engines:[{descriptor,status}],jobs:{active:number}}` |
| GET | `/engines` | `{engines:[{descriptor,status}]}`; the same sanitized engine rows as `/status` |
| GET | `/capabilities` | `{capabilities:Capability[]}`; hidden omitted |
| GET | `/jobs` | `{jobs:Job[]}`; newest first, bounded |
| GET | `/jobs/:id` | `{job:Job}` |
| POST | `/jobs/:id/cancel` | `{job:Job}`; JSON `{}`; cooperative abort |
| GET | `/events` | `text/event-stream`, ordered records and keepalives |
| POST | `/llm/chat` | OpenAI-style SSE plus named `done`, `cancelled` or `error` and `[DONE]`; `{modelId,messages,tools?,maxTokens?,temperature?}` |
| POST | `/llm/bench/run` | `{job:Job}`; `{modelId,prompt?,maxTokens?,repetitions?,concurrency?}` |
| POST | `/llm/bench/compare` | `{job:Job}`; run body plus `competitor?` (`"ollama"` or `"lmstudio"`) |
| GET | `/llm/bench/:id` | `{result:{schemaVersion,id,jobId,kind,modelId,state,status,errorCode,metrics,baseline,competitor,winner,deltas,confidence,pairs,failures,caveats}}` |

LLM route limits, terminal events and benchmark metric units/defaults are defined
in [llm-runtime.md](llm-runtime.md#ui-dtos-for-models--chat--benchmarks). Bench
results persist as bounded B0 job results; pending/unavailable engine or unverified
competitor measurements remain `NOT_RUN`. Chat cancellation uses the fetch
AbortSignal; accepted benchmark jobs use `/jobs/:id/cancel`.

Jobs use the typedef in CONTRACTS.md. UI polls `/jobs/:id` or consumes events.
`progress:{done,total,unit}` may have `total:null`; unknown values are not zero.
Terminal states are `succeeded|failed|cancelled`; results and evidence are public
summaries, never absolute paths. Cancellation is requested immediately and becomes
terminal after work unwinds. Historical interrupted work is failed/LH_INTERRUPTED.

SSE records have `id: <bootUUID>:<sequence>`, `event: job.updated` (or a module
event type), `data: {"id":"...","type":"job.updated","at":"ISO8601","data":{...}}`.
Reconnect with `Last-Event-ID` header, or `?after=<id>` for fetch-based clients.
The replay buffer is bounded and boot-scoped. A stale/unknown/future cursor returns
HTTP 409 with LH_REPLAY_EXPIRED; reload status/jobs before reconnecting without a
cursor. EventSource uses the same-origin session cookie; SSE URLs have no secret.
Slow connections are closed so clients can reconnect using their last event ID.

Errors use `{error:{code:"LH_INVALID_INPUT",message:"localized safe text"}}` and
the relevant HTTP status (400 invalid JSON/keys, 401 unauthenticated, 403 insufficient
session, 404 missing job/path, 405 method, 409 conflict/replay, 413 body, 415 type,
429 capacity, 500 operation/storage, 503 closed/not-ready). `x-ofm-lang` selects
the safe message; `code` remains stable. JSON requires application/json, has a
64 KiB default bound and unknown fields are rejected. No endpoints are auto-exposed
to LAN, no runtime engine URL/token is returned.

Module routes are explicitly mounted by B0 from factory `routes`. B1..B6 publish
their exact routes/allowlists in module handoffs; UI only shows an operation when
the capability registry authorizes it. Empty modules/capabilities are a valid state,
not a failed install. Existing `/v1/*` inference stays at its current gateway and
forwardKey; models are named `ofm_local/<model>` through the shared aggregate catalog.
`ofm_local` is omitted from the manual provider editor; `/providers/{save,remove,
test,discover}` reject that ID. It has no persisted dialable endpoint or credential;
only the Local Studio host can register its live model bindings.
Archive/process/network/download ports are host-only (CONTRACTS.md); HTTP never
accepts arbitrary executable argv or an unpacker command. bz2/7z use only the system
archive reader with preflight, one quarantine extraction and exact tree validation.
Unsupported 7z installs
return `LH_UNSUPPORTED_7Z` without falling back to an external shell.
Audio/image gateway hooks remain absent until the respective module is integrated
and verified. A status response alone is not real-engine verification.
