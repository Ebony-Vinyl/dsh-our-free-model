# Voice stack

B4 owns `packages/local-hub/voice/**` and `engines/voice/**`. The module is Node
builtins plus existing OFM code; no npm dependencies, engines, weights or Python
environments are bundled. The factory returns B0's registry contract. It creates
no listener and performs no network operation or engine launch at construction.

Missing profile directories or `profile.json` return HTTP 404 `LH_NOT_FOUND`,
including `POST /voice/speech`. Existing malformed profile JSON remains a 500
`LH_STORAGE_FAILED`; unsafe filesystem objects retain their fail-closed checks.

## State and provider matrix

| Path | Implementation / evidence | UI state | Limit |
| --- | --- | --- | --- |
| Profiles, consent, WAV preparation | TESTED with local synthetic fixtures | experimental | ACL-private, encrypted=false; no biometric protection claim |
| Emotion grammar and speech normalization/chunking | TESTED golden corpus | experimental | mappings are source-derived; subjective emotion unverified |
| Fetch PCM framing and ordered scheduler | TESTED with fake provider | experimental | actual speaker/device latency not measured |
| NVIDIA stock Magpie/Parakeet wrapper | TESTED through existing host port fake | experimental | BYO key, explicit trial acknowledgement, no clone, full WAV upstream |
| sherpa-onnx CPU + Kokoro | VERIFIED-REAL direct pinned CLI TTS; host adapter TESTED with fixtures | experimental, buffered WAV | CPU cold start 11.96s EN / 14.07s ZH; signed catalog / executable trust still required |
| Whisper tiny ASR | SOURCE guarded adapter | hidden | reviewed digest and exact CLI result schema required |
| Silero VAD | SOURCE catalog | hidden | VAD inference port not integrated; WAV code accepts injected vad() |
| CosyVoice3 / Qwen3-TTS / Chatterbox | SOURCE adapter/worker scaffold | experimental | no install/inference run; reviewed offline uv environment required |
| Clone job | SOURCE consent/readiness checks | hidden | returns NOT_READY until engine prepareClone is verified |
| Device playback / continuous duplex | absent in B4 | hidden | UI AudioWorklet and acoustic tests owned by B7/integration |

No provider is `available` from unit tests or merely downloading weights. Real
CLI smoke evidence, if produced, is narrower than host entry/UI integration and
cannot promote streaming, ASR, cloning or device playback. See the handoff for
actual run state. The current host entry is not edited by B4.

## Licenses and provenance

| Component | Code grant / source pin | Weight grant | commercial_ok |
| --- | --- | --- | --- |
| OFM adapter, WAV/text/queue implementation | MIT, original OFM implementation | n/a | true |
| sherpa-onnx v1.12.17 | Apache-2.0 [LICENSE](https://github.com/k2-fsa/sherpa-onnx/blob/v1.12.17/LICENSE) | per model | null for packaged binaries until dependency grants reviewed |
| Kokoro ONNX multilingual v1_0 int8 | sherpa runtime; Kokoro [dfb907a02bba8152ca444717ca5d78747ccb4bec](https://github.com/hexgrad/kokoro/blob/dfb907a02bba8152ca444717ca5d78747ccb4bec/LICENSE) | Apache-2.0 publisher declaration; ONNX conversion and lexicon/data audit pending | null for full pack |
| Whisper tiny multilingual | sherpa Apache / OpenAI [MIT](https://github.com/openai/whisper/blob/main/LICENSE) | MIT; exact converted artifact provenance pending | true upstream; hidden artifact |
| Silero VAD | [MIT at 446da2ad95fc90d67a3b12e12ea3f5410b9b3ec4](https://github.com/snakers4/silero-vad/blob/446da2ad95fc90d67a3b12e12ea3f5410b9b3ec4/LICENSE) | MIT | true, exact artifact still reviewed separately |
| CosyVoice3 | [Apache-2.0 at 06becc8476ae40d1cb9afe8143e7311e650a301c](https://github.com/FunAudioLLM/CosyVoice/blob/06becc8476ae40d1cb9afe8143e7311e650a301c/LICENSE) | Apache declaration, auxiliary grant audit pending | null for assembled pack |
| Qwen3-TTS | [Apache-2.0 at 022e286b98fbec7e1e916cb940cdf532cd9f488e](https://github.com/QwenLM/Qwen3-TTS/blob/022e286b98fbec7e1e916cb940cdf532cd9f488e/LICENSE) | selected Base/CustomVoice models Apache declaration | null until full offline pack reviewed |
| Chatterbox | [MIT at ab55923c27757c90cfcc407baa57dc25a7d25217](https://github.com/resemble-ai/chatterbox/blob/ab55923c27757c90cfcc407baa57dc25a7d25217/LICENSE) | MIT declaration; codec audit pending; preserve Perth watermark | null for assembled pack |
| SenseVoice | MIT code; research source pin 7d59e67a269ef4067a1a00374ab96c93f4882e3e | FunASR Model License v1.1, custom terms | null; hidden |
| NVIDIA hosted speech | Existing MIT OFM adapter | hosted API Trial Terms/service agreement separate from weights | false for production under trial |

R5 snapshots are the primary-source research ledger, not proof of real inference.
No third-party inference implementation is copied into the package. The documented
Magpie voice IDs are factual catalog data from the NVIDIA 26.11 support matrix;
`magpie-voices.json` preserves its source and SOURCE/UNVERIFIED status. UI choices
come only from the host port's accepted voices, never that larger doc inventory.
Restricted/GPL/NC model/runtime code is not imported. Historical sherpa binaries
may contain GPL espeak-related components: they are external user downloads, not
redistributed in OFM, and cannot receive blanket permissive-pack approval.

## Voice Studio DTOs and operations

All suffixes below are `/api/management/local-hub` relative, require the existing
privileged management session and same-origin fence, and return fixed LH errors.
Profile records never contain credentials, engine URLs, ports or executable paths.

- `GET /voice/profiles` -> `{profiles: VoiceProfile[]}`; `GET /voice/profiles/:id`
  -> `{profile}`. POST `{profile}`; PUT `{profile,expectedRevision}`; DELETE `{}`.
- `GET /voice/profile-templates` -> `{templates:[{engineId,voiceId,language,
  version,source,state,latency,binding,notice?}]}`. Each binding contains
  `{engineId,modelId,modelDigest,voiceId,parameters,capabilities}` and is ready for
  the stock profile schema. Local templates require `catalog.resolveModel`
  `trusted:true`, the exact Kokoro archive hash/size, a `tts` model binding to
  `sherpa-onnx-cpu`, `params.weights` naming that archive and release `v1_0`.
  Missing/untrusted catalog produces no local templates. NVIDIA templates use
  only the existing configured host provider's accepted speech model and voices;
  their modelDigest/version are null and source is `host-provider`. No guessed
  model, GPU clone stock template or caller-supplied executable metadata is used.
- `POST /voice/profiles/default {id,name,engineId,voiceId,consent,
  trialAcknowledged?}` -> `{profile}` constructs the binding and remaining valid
  schema on the server. Consent must be explicit `stock-license`; NVIDIA requires
  `allowsCloud:true`, purpose `evaluation-only`, `allowRedistribution:false` and
  `trialAcknowledged:true`. All profiles retain `realRun:UNVERIFIED`. Template
  creation does not install a model. Stock TTS resolution revalidates its binding
  against the current template, so a removed or changed model fails NOT_READY.
- `POST /voice/profiles/:id/revoke {}` cancels active speech, persists a revoked
  tombstone, removes recordings/derived features. DELETE removes the entire record.
- `POST /voice/profiles/:id/reference {referenceId,wavBase64,transcript,language,
  rights,provenance,expectedRevision,autoTranscript?}` -> `{job}`. JSON is <=1 MiB;
  raw PCM16 WAV <=720000 bytes. For larger recordings use a shorter 3–10 s clip.
- Clone wizard: (1) choose engine/license; (2) attest self/explicit permission,
  consent text hash/time/purpose and cloud choice; (3) create empty local clone
  profile; (4) upload WAV, inspect warnings/play selected recording; (5) edit the
  verbatim transcript and set quality.reviewed=true using CAS PUT; (6) bind the
  chosen engine/reference; (7) real engine audition. `POST .../clone {engineId}`
  remains NOT_READY until a verified prepareClone API exists; never show a success
  checkmark for a validated consent record alone.
- `GET /voice/providers` -> `{providers:[{id,descriptor,status,capabilities,voices}]}`.
  Status has engine lifecycle only. Capabilities include evidence, supported
  languages, `clone`, `streamAudio`, max text and NVIDIA notice. Descriptor is
  B0's contract; no private connection fields. Individual `/providers/:id/status`
  returns `{id,status,capabilities}`.
- POST `/voice/providers/:id/{install,verify,start,stop}` returns `{job}`; install
  takes `{plan}`. Missing catalog/download/archive/trust ports fail NOT_READY.
- `POST /voice/speech {profileId,engineId?,text,language?,style?,
  trialAcknowledged?,cloudAuthorized?}` returns a complete binary `audio/wav`,
  with no-store and Content-Length. This privileged same-origin management route
  is the browser fallback for CPU offline playback; use a Blob/audio element only
  after generation. It accepts <=300 text chars, <=2 requests, request cancellation
  and each provider's first-chunk deadline. The existing `/v1/audio/speech` adapter
  also supports full WAV/PCM through host composition. No PCM streaming is claimed.
- Emotion chips: neutral, calm, happy, sad, angry, excited, fearful, surprised;
  separate whisper style. POST `/voice/emotion/preview {engineId,voiceId,style,
  strict?,checkpoint?}` -> `{mapping:{voiceId,parameters,degraded,mappingEvidence}}`.
  This previews mapping metadata, not rendered audio. Strict rejects unsupported
  controls. Permissive fallback keeps the same speaker and lists degradation.
- NVIDIA has no continuous intensity/speed controls here; Kokoro has no learned
  emotion/clone. Pinned sherpa CLI supports speed 1 only. Qwen Base has no instruct
  endpoint. Chatterbox emotion presets are heuristic and unverified.

VoiceProfile schema is `voice/profile.schema.json`; `profiles.mjs` is the executable
validator for conditional consent, hashes, selected-engine parameters and CAS.
`storage.encrypted` must be false: this implementation provides existing ACL-private
storage, not at-rest encryption. Clone consent needs a real evidenceSha256; stock
license consent can have null evidence. Synthetic/public-domain tests are restricted
to evaluation-only. Cloud consent plus per-request authorization are both required.

WAV pipeline is pure JS, PCM16 mono/stereo only, VAD hook chooses one continuous
segment with 150 ms roll, resamples via windowed sinc, limits duration, and measures
clipping/DC/source bandwidth. RMS normalization targets -20 dBFS / sample peak -2
with <=4x gain; it is not LUFS/true-peak mastering. No inferred SNR, MOS, speaker
identity or consent. `speechFraction` is null without a VAD result; transcript is
missing/user/local-asr-draft. Automatic local transcription requires an injected
`ctx.voice.localTranscribe` port; no silent cloud upload.

## Streaming and spoken reply contract

Phase 1 uses authenticated same-origin POST fetch, not a new WebSocket listener.
POST `/voice/stream/ticket {}` -> `{ticket,expiresAt,format}`. Ticket is 30 s,
one-use, exact Origin plus existing session cookie bound. Put it only in the JSON
body of POST `/voice/stream {ticket,sessionId,profileId,engineId?,text,language?,
style?,trialAcknowledged?,cloudAuthorized?}`; never in URL/query or persisted UI
storage. The management fence still authorizes the session; the ticket is additional.

Headers: `Content-Type: application/vnd.ofm.voice+pcm;version=1`,
`X-OFM-Audio-Format: pcm_s16le;rate=24000;channels=1;header=32`,
`X-OFM-Stream-Id`, `X-OFM-Epoch`, `Cache-Control:no-store`. No Content-Length.
Body is concatenated OFVA frames. Fetch chunk boundaries are arbitrary: buffer
partial headers/payloads, validated by `createFrameDecoder` as a UI reference.
Header: bytes 0–3 OFVA; 4 version1; 5 kind2; 6 u16 flags; 8 streamId u32; 12 epoch
u32; 16 seq u32; 20 ptsSamples u64; 28 payloadBytes u32, all little endian. Flags
END=1, DISCONTINUITY=2; zero-payload END|DISCONTINUITY is cancel. PCM mono16LE is
24 kHz, output blocks <=1920 bytes (40 ms), protocol max payload64KiB. Sequence and
sample offsets are strict unless discontinuity. Drop stale epoch; reject gaps.

On a new turn/stop, the player increments its epoch and drains immediately before
waiting for POST `/voice/stream/:id/cancel {}` or upstream cancellation. An old
stream's close cannot cancel a newer stream. Decoder buffers <=1 frame; AudioWorklet
ring <=1 s, initial target60–120ms. B4 scheduler prefetches2 sentences with <=1 s
per producer (max3s configuration); backpressure stops synthesis reads. First-PCM
production timeout3s for GPU/cloud, wall/audio max120s, max16 sessions. CPU concurrency is1. Larger
prefetch is explicit; no latency SLA. Request disconnect aborts the bound stream.

`createSpokenMiddleware` accepts ONLY visible answer deltas; explicit complete
`<speak emotion="calm">short sentence</speak>` preferred, otherwise abbreviation-safe
first complete sentence. It bounds chars, skips URLs/code/recognizable credentials,
uses optional host redact veto, dedupes for30s, cancels old turn and returns a stream
to the host. It never edits chat deltas, speaks reasoning/tool content, calls a
summarizer or invents generic success. A reply without a safe complete sentence is
skipped. Arbitrary unknown secrets cannot be detected from syntax alone; the host
must supply its existing privacy/redaction policy for sensitive content.

Latency readout DTO: `{firstAudioMs:number|null,durationMs:number,sentences:number,
cancelled:boolean}` from host-only stream.metrics. `firstAudioMs` is first PCM
production after sentence schedule; device first audible sample is a separate UI
measurement. TTFB is null for complete-file CLI smoke; `firstProgressMs` is a runtime
callback marker, not delivered audio. Do not copy synthetic timing into real engine
cards. Goldens currently give P50=16/P90=35 chars over9 chunks.

Per-engine capabilities expose `latency:{class,firstChunkBudgetMs,browserStreaming,
playback,coldStart,warning?}`. CPU uses class `cpu-offline`, budget20000,
browserStreaming=false, playback=`buffered-wav`, coldStart=true, and localized
`warning.zh/en` explaining the 12–14s measured cold start. Both `/voice/stream`
and the scheduler reject CPU with LH_NOT_SUPPORTED before writing PCM headers.
GPU/cloud classes use budget3000 with sentence-buffered PCM; this is a timeout
policy, not real latency proof or a claim of upstream streaming.

The manual CPU run on 2026-12-12 used pinned sherpa1.12.17/Kokoro int8, two CPU
threads, one process at a time and no network. EN first deliverable validated PCM
was11960.49ms (2.134s WAV); ZH14069.71ms (2.377s WAV). Each includes cold model load,
CLI synthesis and complete-file read. No speaker/device audibility or subjective
quality was measured. It is an offline TTS path with a cold start. A persistent
sherpa process/server with an admitted streaming protocol is the next optimization;
none is integrated in B4. Evidence: workspace `.ofm-task-data/local-hub/evidence/voice/`
`cpu-smoke.json`, `cpu-en.wav`, `cpu-zh.wav`, stdout/stderr and executable pin.

## NVIDIA owner setup

1. Obtain an authorized NVIDIA developer/evaluation or production speech account.
   Review the displayed NVIDIA API Trial Terms before enabling this optional provider.
   Trial service and generated content cannot be used as OFM production output.
2. Use OFM's EXISTING NVIDIA NIM provider settings to enter your own key. B4 never
   reads settings/credentials and creates no second credential store. No pool key or
   default NVIDIA provider is selected by Local Hub.
3. Enable the existing multimodal speech capability and choose its accepted Aria
   EN-US / Siwei ZH-CN stock voice. The current host provider accepts only these
   voices; documented emotion variants remain unverified/unsupported.
4. Acknowledge the trial notice on each authorized speech request. Perform an explicit
   short non-sensitive TTS/ASR test; save evidence before promoting any capability.
   Parakeet current path is EN/16kHz mono PCM WAV; Chinese ASR is not inferred from TTS.
5. A production service agreement/endpoint and per-function access are owner tasks.
   Zero-shot needs an assigned documented deployment; ordinary Magpie is never clone.
   Reference audio upload stays forbidden without recorded cloud consent and a new
   explicit request authorization. No key is sent to the browser or query string.

## Disk, quota and verification

Pinned metadata candidates: sherpa shared26,288,576 bytes + Kokoro int8 multi
132,353,410 bytes =158,641,986 compressed bytes. Disk admission includes extraction,
ONNX runtime, voices, lexicons and staging; reserve >=1 GiB and use D: or selected
model root. Production model storage is host/B1 authority; no downloads to C: here.
Use one CPU job / one warm GPU worker,2 CPU threads; no full product builds. GPU
packs are installed only on user action with signed reviewed files and complete
licenses. The B4 GPU installer caps one archive at2GiB even though B0's merged
authority supports16GiB; oversized GPU packs remain NOT_READY pending verified
pack admission and an appropriate install budget.

Focused tests: `node --test --test-concurrency=1 packages/local-hub/voice/tests/*.test.mjs`.
Manual CPU smoke (not part of tests): `node packages/local-hub/voice/tests/cpu-smoke.mjs download`,
then `inspect`, then set `OFM_LH_SMOKE=1` and run `... cpu-smoke.mjs run` after
orchestrator review. All assets under D: cache; evidence under local-hub/evidence/voice.
The manual smoke cleans its D: archives/extracted assets/session after execution,
leaving only evidence. No GPU, NVIDIA account or microphone run was performed.

Frozen install layout is `engines/<catalog-entry-id>/versions/<release>/<member>`.
Runtime uses `voice/sherpa-onnx-1.12.17-win-x64` / release`1.12.17`; Kokoro uses
`voice/kokoro-int8-multi-lang-v1_0` / release`v1_0`. No model-root override is
silently accepted; B1 owns model-root relocation/content addressing. Optional ASR
uses `voice/whisper-tiny-multilingual` / `tiny`; Silero uses `voice/silero-vad` /
`onnx-v1`. GPU code/environment/model catalog IDs each own their pinned commit
release directory. Constructors don't create the directories until a status or
explicit operation needs storage. Real executable trust is still B1/B0 authority.
