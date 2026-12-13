import { aborted, digest, fail, number, text } from './validation.mjs'

export const REFERENCE_RECIPE = 'ofm.wav/1:sinc16:rms-20dBFS:peak-2dBFS'
export function readWav(input, { maxBytes = 12 * 1024 * 1024, maxSeconds = 60 } = {}) {
  if (!(input instanceof Uint8Array) || input.length < 44 || input.length > maxBytes) fail('LH_INVALID_INPUT')
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE' || bytes.readUInt32LE(4) !== bytes.length - 8) fail('LH_UNSUPPORTED_MEDIA_TYPE', 415)
  let offset = 12, format, data
  while (offset + 8 <= bytes.length) {
    const kind = bytes.toString('ascii', offset, offset + 4), size = bytes.readUInt32LE(offset + 4), start = offset + 8, end = start + size
    if (end + size % 2 > bytes.length) fail('LH_INVALID_INPUT')
    if (kind === 'fmt ') {
      if (format || size < 16 || bytes.readUInt16LE(start) !== 1) fail('LH_UNSUPPORTED_MEDIA_TYPE', 415)
      const channels = bytes.readUInt16LE(start + 2), sampleRate = bytes.readUInt32LE(start + 4)
      if (![1, 2].includes(channels) || sampleRate < 8000 || sampleRate > 96000 || bytes.readUInt16LE(start + 14) !== 16 || bytes.readUInt16LE(start + 12) !== 2 * channels || bytes.readUInt32LE(start + 8) !== sampleRate * channels * 2) fail('LH_UNSUPPORTED_MEDIA_TYPE', 415)
      format = { channels, sampleRate }
    } else if (kind === 'data') {
      if (!format || data || !size || size % (format.channels * 2)) fail('LH_INVALID_INPUT')
      data = bytes.subarray(start, end)
    }
    offset = end + size % 2
  }
  if (!data || offset !== bytes.length || data.length / (format.sampleRate * format.channels * 2) > maxSeconds) fail('LH_INVALID_INPUT')
  return { ...format, pcm: data, durationMs: Math.round(1000 * data.length / (format.sampleRate * format.channels * 2)) }
}
export function monoSamples({ pcm, channels }) {
  const samples = new Float64Array(pcm.length / (channels * 2))
  for (let i = 0; i < samples.length; i++) {
    for (let c = 0; c < channels; c++) samples[i] += pcm.readInt16LE((i * channels + c) * 2) / (32768 * channels)
  }
  return samples
}
export function resample(samples, sourceRate, targetRate) {
  number(sourceRate, 8000, 96000); number(targetRate, 8000, 96000)
  if (sourceRate === targetRate) return Float64Array.from(samples)
  const output = new Float64Array(Math.round(samples.length * targetRate / sourceRate))
  const cutoff = Math.min(1, targetRate / sourceRate), radius = Math.ceil(16 / cutoff)
  for (let i = 0; i < output.length; i++) {
    const position = i * sourceRate / targetRate
    let sum = 0, weight = 0
    for (let k = Math.max(0, Math.ceil(position - radius)); k <= Math.min(samples.length - 1, Math.floor(position + radius)); k++) {
      const delta = (position - k) * cutoff
      const sinc = Math.abs(delta) < 1e-10 ? 1 : Math.sin(Math.PI * delta) / (Math.PI * delta)
      const window = 0.5 + 0.5 * Math.cos(Math.PI * (position - k) / radius)
      const w = sinc * window
      sum += samples[k] * w; weight += w
    }
    output[i] = weight ? sum / weight : 0
  }
  return output
}
export function encodeWav(samples, sampleRate = 24000) {
  number(sampleRate, 8000, 96000)
  if (!Number.isInteger(sampleRate) || samples.length > sampleRate * 600) fail('LH_INVALID_INPUT')
  const bytes = Buffer.alloc(44 + samples.length * 2)
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(sampleRate, 24); bytes.writeUInt32LE(sampleRate * 2, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36); bytes.writeUInt32LE(samples.length * 2, 40)
  for (let i = 0; i < samples.length; i++) {
    if (!Number.isFinite(samples[i])) fail('LH_INVALID_INPUT')
    bytes.writeInt16LE(Math.round(Math.max(-1, Math.min(32767 / 32768, samples[i])) * 32768), 44 + 2 * i)
  }
  return bytes
}
export function convertWav(bytes, rate = 24000) {
  const wave = readWav(bytes)
  return encodeWav(resample(monoSamples(wave), wave.sampleRate, rate), rate)
}

export async function prepareReference(bytes, { signal, vad, transcribe, transcript = '', rate = 24000, minSeconds = 3, maxSeconds = 10 } = {}) {
  aborted(signal)
  number(minSeconds, 1, 30); number(maxSeconds, minSeconds, 30)
  const original = readWav(bytes, { maxSeconds: 30 }), source = monoSamples(original)
  let start = 0, end = source.length, speechFraction = null
  if (vad) {
    const ranges = await vad({ samples: source, sampleRate: original.sampleRate, signal })
    aborted(signal)
    if (!Array.isArray(ranges) || !ranges.length || ranges.length > 1000) fail('LH_INVALID_INPUT')
    let lastEnd = 0, voiced = 0, longest
    for (const range of ranges) {
      if (!Number.isInteger(range.start) || !Number.isInteger(range.end) || range.start < lastEnd || range.end <= range.start || range.end > source.length) fail('LH_INVALID_INPUT')
      lastEnd = range.end; voiced += range.end - range.start
      if (!longest || range.end - range.start > longest.end - longest.start) longest = range
    }
    speechFraction = voiced / source.length
    const roll = Math.round(original.sampleRate * 0.15)
    start = Math.max(0, longest.start - roll); end = Math.min(source.length, longest.end + roll)
  }
  const segment = source.subarray(start, end), duration = segment.length / original.sampleRate
  if (duration < minSeconds || duration > maxSeconds) fail('LH_INVALID_INPUT')
  let square = 0, clipped = 0, dc = 0
  for (const sample of segment) { square += sample * sample; dc += sample; if (Math.abs(sample) >= 0.999) clipped++ }
  const rms = Math.sqrt(square / segment.length), clippingFraction = clipped / segment.length
  if (rms < 0.001) fail('LH_INVALID_INPUT')
  const samples = resample(segment, original.sampleRate, rate)
  let peak = 0
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample))
  // RMS normalization is deliberately not labeled LUFS or true-peak limiting.
  const gain = Math.min(0.1 / rms, 10 ** (-2 / 20) / peak, 4)
  for (let i = 0; i < samples.length; i++) samples[i] *= gain
  const wav = encodeWav(samples, rate), warnings = []
  if (clippingFraction > 0.001) warnings.push('clipping')
  if (Math.abs(dc / segment.length) > 0.02) warnings.push('dc_offset')
  if (original.sampleRate < 16000) warnings.push('low_source_bandwidth')
  if (speechFraction === null) warnings.push('vad_not_measured')
  else if (speechFraction < 0.65 || speechFraction > 0.95) warnings.push('speech_ratio')
  let normalizedTranscript = text(transcript, 4000, true), transcriptSource = normalizedTranscript ? 'user' : 'missing'
  if (!normalizedTranscript && transcribe) {
    const asr = encodeWav(resample(samples, rate, 16000), 16000)
    const result = await transcribe({ audio: asr, format: 'wav', signal })
    aborted(signal)
    normalizedTranscript = text(result.text, 4000); transcriptSource = 'local-asr-draft'
  }
  return {
    wav,
    metadata: { sha256: digest(wav), originalSha256: digest(bytes), transcript: normalizedTranscript, transcriptSha256: digest(normalizedTranscript), transcriptSource, sampleRate: rate, channels: 1, durationMs: Math.round(samples.length * 1000 / rate), recipe: REFERENCE_RECIPE,
      quality: { score: null, clippingFraction, speechFraction, snrDb: null, reviewed: false }, warnings },
  }
}
