# B0 integration patch proposal (apply by integration owner)

B4 does not modify shared service/forward/audio-http/test registration files.
These are concrete host composition edits, not a second listener or endpoint.

## Static module registration and provider wrapping

Add the import and factory once to the explicit registry/composition root:

```js
import { createVoiceModule } from '../local-hub/voice/index.mjs'
import { createNvidiaAudioPort } from '../local-hub/shared/providers.mjs'
let voicePort
const voiceFactory = ctx => createVoiceModule(ctx, { expose: value => { voicePort = value } })
// createLocalHub({factories:[...existingFactories,voiceFactory],
//   ports:{...existingPorts,providers:{nvidiaAudio:createNvidiaAudioPort(nvidiaMultimodal)}}})
// The existing nvidiaMultimodal instance already resolves aggregate credentials.
const audio = createAudioHttp({ service: voicePort.createAudioAdapter(nvidiaMultimodal) })
```

`voicePort` is host-private `{resolve,scheduler,createAudioAdapter}`. Factory return
still has exactly `{id,routes,engines,capabilities,snapshot,close}`. Expose callback
runs synchronously at factory construction; constructors do not launch/download.
Do not serialize `voicePort`, provider requests, PCM Buffers or private connections.

`createVoiceAudioAdapter` dispatches models `ofm_local/voice/<profile-id>` and
preserves legacy `speech/transcribe` for all other IDs. Retain `createAudioHttp`
for the existing JSON/multipart parsing, shared in-flight4 quota, upload bound,
request cancellation, response writer and forwardKey. `writeSpeech` already
writes `result.mediaType`/`result.bytes`; it supports returned complete raw PCM
without a second writer. Existing parser accepts standard fields; no need to
change its field allowlist for B4's buffered adapter. Format PCM is mono16LE24kHz.

Local speech must not recurse through public OFM /v1. `createAudioAdapter(fallback)`
resolves profiles and providers in-process. Do not enable a profile merely because
it exists; honor capability/real evidence at the UI and aggregate advertisement.

## Fetch streaming

Mount the module's existing `routes` via B0 API. No `forward.js` endpoint is
needed for phase1 management streaming. Route POST `/voice/stream` writes bounded
PCM directly to `res`, removes Content-Length, uses one-time Origin/session-bound
body ticket and existing privileged session auth. Preserve `req.headers.origin`,
`host`, `cookie` through the existing handler context; no token in query strings.

API response handling must accept `res.writableEnded` after `await handle()`;
never append a JSON envelope to binary bytes. On client disconnect, abort the
request signal. SSE does not carry audio/prompts/references.

## Agent port

`voicePort.scheduler.start({sessionId,profileId,input,language,provider,request,
signal})` -> host-only `{streamId,epoch,format,frames,metrics,cancel}`.
`await voicePort.resolve({profileId,engineId?,style?,speed?,signal,
cloudAuthorized?,trialAcknowledged?})` -> host-only `{provider,request,profileId}`.
`resolve` revalidates consent, reviewed references, model binding and style; it
wraps provider synthesis so revocation invalidates current API streams as well
as scheduled speech. B5 must consume the returned frames into selected playback,
not return raw provider/bytes/keys to tools; tool outputs can return duration/id.

For visible chat reply observation compose `createSpokenMiddleware` from
`voice/spoken.mjs`, passing `resolveSpeech: request => voicePort.resolve({...})`.
Only visible answer deltas, never reasoning/tool content. `beginTurn` cancels
previous audio; `observe` returns unchanged host-visible stream contract. Host
redaction is mandatory for private content; a syntax filter cannot find all secrets.

## Frozen input ports / catalog / execution

- `ctx.providers.nvidiaAudio` exactly matches B0's `createNvidiaAudioPort`; signal
  in synthesize/transcribe; listVoices returns the accepted host catalog DTO.
- `ctx.catalog.get(entryId)` returns validated signed reviewed ModelEntry or null.
  GPU packs demand commercialOk=true and exact signed file metadata. Optional
  Whisper/Silero install refuses missing/unreviewed digests. Initial catalog data
  in `engines/voice/catalog.mjs` are candidates, not signed admission by themselves.
- `ctx.downloads.ensure`, `ctx.archive.extract`, `ctx.process.spawn/reservePort`,
  `ctx.network.loopbackFetch` are awaited; absent ports fail NOT_READY. OnExit is
  `{code,signal}`. Runtime env uses only host allowlisted4 keys. Host owns process
  cleanup/trust and supplies private HOME/TEMP without inherited credentials.
- `ctx.voice.vad({samples:Float64Array,sampleRate,signal}) -> [{start,end}]` and
  `ctx.voice.localTranscribe({audio:Buffer,format:'wav',signal})->{text}` optional
  local-only reference prep ports. Do not inject NVIDIA as a silent fallback.

## Focused test registration

Register B4 focused Node test files in the shared runner by owner:

```
packages/local-hub/voice/tests/core.test.mjs
packages/local-hub/voice/tests/stream.test.mjs
packages/local-hub/voice/tests/providers.test.mjs
packages/local-hub/voice/tests/runtime.test.mjs
packages/local-hub/voice/tests/templates.test.mjs
```

Do not auto-run `cpu-smoke.mjs`; it requires explicit download and narrow exception.
Unit fixtures use a D: temporary directory. No npm install/new dependency needed.
B4 docs/UI contract: `docs/local-hub/voice.md`; catalog hashes and network hosts
are module-local. No generated frontend artifacts were edited.

Engine-facing notes for B0/B1: catalog candidates in `catalog.mjs` need signed
reviewed admission; all current entries have no executables list until real
archive review adds per-exe SHA-256. Layout is
`engines/<catalog-entry-id>/versions/<release>/<executables.path>`. Do not accept
profile-controlled digest or user-supplied plan as executable trust. CPU uses
`voice/sherpa-onnx-1.12.17-win-x64` release1.12.17; Kokoro
`voice/kokoro-int8-multi-lang-v1_0` releasev1_0. The archive has one top-level folder;
executables.path includes that folder plus `bin/sherpa-onnx-offline-tts.exe`.

B4 continuation: CPU capabilities.latency has class=cpu-offline,
firstChunkBudgetMs=20000, browserStreaming=false, playback=buffered-wav,
coldStart=true and localized warning. Browser `/voice/stream` and scheduler
reject CPU. B7 should use privileged POST `/voice/speech` for a full WAV Blob;
GPU/cloud retain firstChunkBudgetMs=3000. These deadlines are policy, not SLA.
GET `/voice/profile-templates` and POST `/voice/profiles/default` expose validated
stock bindings; see `docs/local-hub/voice.md`. CPU local templates are empty until
B1's trusted catalog supplies exact Kokoro release and engine/model binding.

Direct smoke pin (evidence, not admission): runtime1.12.17 member
`sherpa-onnx-v1.12.17-win-x64-shared/bin/sherpa-onnx-offline-tts.exe`,
2904064 bytes, SHA256 `29e655afcb285d0af8748cbdd645f7301726edc5a63322f3e65887a4df5a8a7e`.
Production install checks every supplied per-executable pin and requires the TTS
pin; the host verifier remains final authority. `catalog.get().reviewed` is the
older B4 port expectation: B1 must project trusted reviewed admission explicitly,
since a schema-valid entry from get() alone does not prove document trust.
