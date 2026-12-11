// Fixed public metadata, not runtime discovery. Digest source: official GitHub
// release API snapshots saved 2026-12-12 in evidence/voice. Release packaging may
// include differently licensed frontend data; these candidates are NOT cleared
// or signed merely because their upstream SHA-256 is known.
const release = (tag, name, size, sha256) => ({ name, size, sha256, url: [`https://github.com/k2-fsa/sherpa-onnx/releases/download/${tag}/${name}`] })
export const SHERPA_VERSION = '1.12.17'
export const VOICE_CATALOG_CANDIDATES = Object.freeze([
  {
    id: 'voice/sherpa-onnx-1.12.17-win-x64', family: 'sherpa-onnx', params: 0, quant: 'cpu', minVramGB: 0, minRamGB: 1, ctxMax: null,
    files: [release('v1.12.17', 'sherpa-onnx-v1.12.17-win-x64-shared.tar.bz2', 26288576, 'd4c82afb56b108b3c9b0c77de60abf33da9e515b91078169467c1d951a171bd4')],
    license: { code: 'Apache-2.0; packaged dependency grants pending', weights: 'none', commercialOk: null }, capabilities: [], tiers: ['cpu'],
  },
  {
    id: 'voice/kokoro-int8-multi-lang-v1_0', family: 'kokoro', params: 82000000, quant: 'int8', minVramGB: 0, minRamGB: 1, ctxMax: null,
    files: [release('tts-models', 'kokoro-int8-multi-lang-v1_0.tar.bz2', 132353410, '72c347230107ef8a31098ec4d468a605244beef5f1ed00db97efa13518800653')],
    license: { code: 'Apache-2.0', weights: 'Apache-2.0 declaration; frontend data grants pending', commercialOk: null }, capabilities: ['tts'], tiers: ['cpu'],
  },
  {
    id: 'voice/silero-vad', family: 'silero-vad', params: 0, quant: 'fp32', minVramGB: 0, minRamGB: 0.1, ctxMax: null,
    files: [release('asr-models', 'silero_vad.onnx', 643854, '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6')],
    license: { code: 'MIT', weights: 'MIT', commercialOk: true }, capabilities: ['vad'], tiers: ['cpu'],
  },
])
export const ASR_CANDIDATES = Object.freeze([
  { id: 'voice/whisper-tiny-multilingual', state: 'hidden', size: 116204861, sha256: null, reason: 'official_release_digest_missing', license: { code: 'MIT', weights: 'MIT', commercialOk: true } },
  { id: 'voice/sensevoice-int8', state: 'hidden', size: 163002883, sha256: '7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e', reason: 'custom_weight_license_not_cleared', license: { code: 'MIT', weights: 'FunASR Model License v1.1', commercialOk: null } },
])

