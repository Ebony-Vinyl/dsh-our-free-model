import { assertKeys, fail, number, text } from './validation.mjs'

export const EMOTIONS = Object.freeze(['neutral', 'happy', 'sad', 'angry', 'calm', 'excited', 'fearful', 'surprised'])
export const STYLES = Object.freeze(['conversational', 'narration', 'formal', 'whisper'])
export function validateStyle(input = {}) {
  assertKeys(input, ['emotion', 'intensity', 'style', 'speed'])
  const style = { emotion: 'neutral', intensity: 0.5, style: 'conversational', speed: 1, ...input }
  if (!EMOTIONS.includes(style.emotion) || !STYLES.includes(style.style)) fail('LH_INVALID_INPUT')
  number(style.intensity, 0, 1); number(style.speed, 0.5, 2)
  return style
}

// OFM controls only. Closed spans are emitted; no SSML or engine prompt tokens.
export function parseSpeechTags(input, { maxSpans = 8 } = {}) {
  text(input, 8000)
  const segments = [], pattern = /\[([^\]\n]*)\]/g
  let at = 0, current = validateStyle(), opened = false, count = 0, match
  const append = value => {
    if (/[\[\]<>]/.test(value)) fail('LH_INVALID_INPUT')
    if (value.trim()) segments.push({ type: 'text', text: value.trim(), style: { ...current } })
  }
  while ((match = pattern.exec(input))) {
    append(input.slice(at, match.index)); at = pattern.lastIndex
    const tag = match[1]
    if (tag === '/voice') { if (!opened) fail('LH_INVALID_INPUT'); opened = false; current = validateStyle(); continue }
    const pause = /^pause ms=(\d{1,4})$/.exec(tag)
    if (pause) { segments.push({ type: 'pause', ms: number(Number(pause[1]), 0, 2000) }); continue }
    const cue = /^cue kind=(laugh|sigh|breath|cough)$/.exec(tag)
    if (cue) { segments.push({ type: 'cue', kind: cue[1] }); continue }
    const short = /^(neutral|happy|sad|angry|calm|excited|fearful|surprised|whisper)(?: intensity=(0(?:\.\d+)?|1(?:\.0+)?))?$/.exec(tag)
    if (short && !opened) {
      current = validateStyle({ emotion: short[1] === 'whisper' ? 'neutral' : short[1], style: short[1] === 'whisper' ? 'whisper' : 'conversational', intensity: short[2] === undefined ? 0.5 : Number(short[2]) })
    } else {
      const span = /^voice emotion=([a-z]+) intensity=(\d+(?:\.\d+)?)(?: style=([a-z]+))?(?: speed=(\d+(?:\.\d+)?))?$/.exec(tag)
      if (!span || opened) fail('LH_INVALID_INPUT')
      current = validateStyle({ emotion: span[1], intensity: Number(span[2]), ...(span[3] ? { style: span[3] } : {}), ...(span[4] ? { speed: Number(span[4]) } : {}) }); opened = true
    }
    if (++count > maxSpans) fail('LH_INVALID_INPUT')
  }
  append(input.slice(at))
  if (opened) fail('LH_INVALID_INPUT')
  return segments
}

export const STYLE_MAPS = Object.freeze({
  'eac-hosted': { neutral: 'Neutral', calm: 'Calm', happy: 'Happy', sad: 'Sad', angry: 'Angry', fearful: 'Fearful', surprised: 'PleasantSurprised' },
  cosyvoice3: { neutral: '请用自然的语气表达。', calm: '请用平静自然的语气表达。', happy: '请用开心的语气表达。', sad: '请用悲伤的语气表达。', angry: '请用生气的语气表达。', excited: '请用兴奋的语气表达。', fearful: '请用害怕的语气表达。', surprised: '请用惊讶的语气表达。' },
  'qwen3-tts': { neutral: 'Speak naturally.', calm: 'Speak calmly.', happy: 'Speak happily.', sad: 'Speak sadly.', angry: 'Speak angrily.', excited: 'Speak excitedly.', fearful: 'Speak fearfully.', surprised: 'Speak with surprise.' },
  chatterbox: { neutral: [0.5, 0.5], calm: [0.3, 0.5], happy: [0.7, 0.3], sad: [0.4, 0.5], angry: [0.7, 0.3], excited: [0.8, 0.3], fearful: [0.6, 0.5], surprised: [0.7, 0.3] },
  'sherpa-onnx-cpu': { controls: ['voice', 'speed'], emotions: [] },
})

export function mapStyle(engineId, requested, { voiceId, voices = [], strict = true, checkpoint = '' } = {}) {
  const style = validateStyle(requested), degraded = []
  let parameters = {}, effectiveVoice = voiceId
  if (engineId === 'eac-hosted') {
    const base = voiceId?.replace(/\.(Neutral|Calm|Happy|Sad|Angry|Fearful|PleasantSurprised)$/, '')
    const desired = `${base}.${STYLE_MAPS['eac-hosted'][style.emotion] ?? ''}`
    if (style.emotion !== 'neutral') {
      if (voices.includes(desired)) effectiveVoice = desired
      else degraded.push('emotion_unavailable')
      if (style.intensity !== 0.5) degraded.push('intensity_quantized')
    }
    if (style.speed !== 1) degraded.push('speed_unavailable')
    if (style.style !== 'conversational') degraded.push('style_unavailable')
  } else if (engineId === 'cosyvoice3') {
    parameters.instruct = `You are a helpful assistant. ${STYLE_MAPS.cosyvoice3[style.emotion]}${style.style === 'whisper' ? '请用耳语表达。' : ''}<|endofprompt|>`
    if (style.intensity !== 0.5) degraded.push('intensity_unmapped')
    if (style.speed !== 1) degraded.push('speed_unavailable')
  } else if (engineId === 'qwen3-tts') {
    if (!['CustomVoice', 'VoiceDesign'].includes(checkpoint)) {
      if (style.emotion !== 'neutral' || style.style !== 'conversational') degraded.push('checkpoint_has_no_instruct')
    } else parameters.instruct = `${STYLE_MAPS['qwen3-tts'][style.emotion]}${style.style === 'whisper' ? ' Whisper.' : ''}`
    if (style.intensity !== 0.5) degraded.push('intensity_unmapped')
    if (style.speed !== 1) degraded.push('speed_unavailable')
  } else if (engineId === 'chatterbox') {
    const [exaggeration, cfg] = STYLE_MAPS.chatterbox[style.emotion]
    parameters = { exaggeration: Math.min(1, exaggeration * (0.5 + style.intensity)), cfg_weight: cfg }
    if (style.emotion !== 'neutral') degraded.push('heuristic_emotion')
    if (style.style !== 'conversational' || style.speed !== 1) degraded.push('style_unavailable')
  } else if (engineId === 'sherpa-onnx-cpu') {
    parameters.speed = style.speed
    if (style.emotion !== 'neutral' || style.style !== 'conversational') degraded.push('emotion_unavailable')
  } else fail('LH_NOT_SUPPORTED')
  if (strict && degraded.length) fail('LH_NOT_SUPPORTED', 422)
  return { voiceId: effectiveVoice ?? null, parameters, degraded, mappingEvidence: 'SOURCE' }
}

const PARAMS = {
  'eac-hosted': {},
  'sherpa-onnx-cpu': { sid: ['integer', 0, 1023], speed: ['number', 0.5, 2] },
  cosyvoice3: { speed: ['number', 0.5, 2], seed: ['integer', 0, 2147483647] },
  'qwen3-tts': { x_vector_only_mode: ['boolean'], temperature: ['number', 0.1, 2], top_p: ['number', 0.01, 1], seed: ['integer', 0, 2147483647] },
  chatterbox: { exaggeration: ['number', 0, 1], cfg_weight: ['number', 0, 1], temperature: ['number', 0.05, 2] },
}
export function validateParameters(engineId, input) {
  const schema = PARAMS[engineId]
  if (!schema) fail('LH_NOT_SUPPORTED')
  assertKeys(input, Object.keys(schema))
  for (const [key, value] of Object.entries(input)) {
    const [type, min, max] = schema[key]
    if (type === 'boolean') { if (typeof value !== 'boolean') fail('LH_INVALID_INPUT') }
    else { number(value, min, max); if (type === 'integer' && !Number.isInteger(value)) fail('LH_INVALID_INPUT') }
  }
  return { ...input }
}
