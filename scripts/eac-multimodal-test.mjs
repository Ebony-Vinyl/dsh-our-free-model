import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getProvider } from '../src/providers/index.js'

const TTS = 'eac/magpie-tts-multilingual'
const ASR = 'eac/parakeet-ctc-1.1b-asr'
const VISION = 'eac_models/minimaxai/minimax-m3.1-flash'
const speech = { model: TTS, input: 'Hello, OFM.' }
const context = () => ({ signal: new AbortController().signal })

test('EAC registry advertises only the new MiniMax bare vision ID for this change', () => {
  const provider = getProvider('eac_models')
  const model = provider.models.find(({ id }) => id === VISION.slice('eac_models/'.length))
  assert.equal(model?.vision, true)
  assert.equal(provider.models.some(({ id }) => id === TTS || id === ASR), false)
})

test('production speech, transcription and probes stop before reading access or settings', async () => {
  const { createEacMultimodal } = await import('../src/multimodal.js')
  let calls = 0
  const blocked = () => { calls++; throw new Error('must not reach upstream') }
  const service = createEacMultimodal({ readAggregate: blocked, access: blocked, fetch: blocked })
  for (const action of [service.speech, service.transcribe, service.probe]) {
    await assert.rejects(action(speech, context()), { code: 'eac_service_unavailable', status: 503 })
  }
  assert.equal(calls, 0)
})
