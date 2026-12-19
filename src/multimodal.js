import { MIMEType } from 'node:util'
import { EAC_PAUSED, eacUnavailable } from './eac-compat.js'

export const MAX_ASR_BYTES = 25_000_000
const messages = {
  invalid_request: 'The request has an invalid field or body.',
  request_too_large: 'The audio request exceeds its size limit.',
  request_timeout: 'The audio upload timed out.',
  model_not_found: 'This model is unavailable for the requested capability.',
  capability_disabled: 'The EAC capability is disabled.',
  upstream_credentials_missing: 'EAC is not ready.',
  unsupported_media_type: 'Use application/json for speech or multipart/form-data for transcription.',
  unsupported_audio_format: 'Send a 16 kHz mono 16-bit PCM WAV file.',
  unsupported_response_format: 'Use WAV for speech or json/verbose_json for transcription.',
  unsupported_voice: 'Choose a supported Magpie voice.',
  unsupported_speed: 'Speech speed must be 1.',
  unsupported_language: 'This transcription model supports en-US (en).',
  unsupported_timestamp_granularity: 'Transcription timestamps are unavailable for this model.',
  unsupported_operation: 'EAC does not support this probe for the selected model or configuration.',
  busy: 'All audio request slots are in use.',
  upstream_invalid_api_key: 'EAC declined the request.',
  upstream_access_denied: 'EAC denied access.',
  star_required: 'GitHub authorization and a Star on the repository are required.',
  upstream_rate_limited: 'EAC rate limit exceeded.',
  upstream_timeout: 'EAC request timed out.',
  upstream_unavailable: 'EAC is currently unavailable.',
  upstream_invalid_response: 'EAC returned an invalid response.',
}

class AudioFault extends Error {}

export function audioFault(code, param = null, retryAfter = undefined) {
  return Object.assign(new AudioFault(messages[code]), {
    code,
    param,
    ...(retryAfter === undefined ? {} : { retryAfter }),
  })
}

export function mediaType(header) {
  try {
    return new MIMEType(header ?? '').essence
  } catch {
    return null
  }
}

export function isWavMediaType(contentType) {
  return ['audio/wav', 'audio/x-wav', 'audio/wave', 'application/octet-stream'].includes(mediaType(contentType))
}

// Local audio engines continue to use the HTTP parsing helpers above. The
// retired cloud adapter never reads settings, constructs a URL or attempts a
// request, even for a profile that still contains its previous configuration.
export function createEacMultimodal() {
  const unavailable = async () => { throw eacUnavailable() }
  return Object.freeze({
    describe: () => ({
      status: 'unavailable', error: EAC_PAUSED, hasKey: false, eacEnabled: false,
      config: { enabled: false, defaultVoice: '' }, speechModels: [], asrModels: [],
    }),
    validateConfig() { throw eacUnavailable() },
    probe: unavailable, speech: unavailable, transcribe: unavailable,
  })
}
