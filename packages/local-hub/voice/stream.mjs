import { randomInt, randomBytes, timingSafeEqual } from 'node:crypto'
import { aborted, fail, id, number, text } from './validation.mjs'
import { chunkSpeech, normalizeSpeech } from './text.mjs'

export const AUDIO_FORMAT = Object.freeze({ encoding: 'pcm_s16le', sampleRate: 24000, channels: 1, frameMs: 40, headerBytes: 32 })
export const FRAME = Object.freeze({ END: 1, DISCONTINUITY: 2, MAX_PAYLOAD: 65536 })
export function encodeFrame({ streamId, epoch, seq, ptsSamples = 0n, flags = 0, kind = 2, pcm = Buffer.alloc(0) }) {
  for (const value of [streamId, epoch, seq]) if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) fail('LH_INVALID_INPUT')
  if (![1, 2].includes(kind) || flags & ~3 || !(pcm instanceof Uint8Array) || pcm.length > FRAME.MAX_PAYLOAD || pcm.length % 2 || (!pcm.length && !(flags & FRAME.END))) fail('LH_INVALID_INPUT')
  const pts = BigInt(ptsSamples)
  if (pts < 0n || pts > 0xffffffffffffffffn) fail('LH_INVALID_INPUT')
  const bytes = Buffer.alloc(32 + pcm.length)
  bytes.write('OFVA'); bytes[4] = 1; bytes[5] = kind; bytes.writeUInt16LE(flags, 6)
  bytes.writeUInt32LE(streamId, 8); bytes.writeUInt32LE(epoch, 12); bytes.writeUInt32LE(seq, 16)
  bytes.writeBigUInt64LE(pts, 20); bytes.writeUInt32LE(pcm.length, 28); bytes.set(pcm, 32)
  return bytes
}
export function decodeFrame(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 32) fail('LH_INVALID_INPUT')
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), length = b.readUInt32LE(28)
  if (b.toString('ascii', 0, 4) !== 'OFVA' || b[4] !== 1 || ![1, 2].includes(b[5]) || b.readUInt16LE(6) & ~3 || length > FRAME.MAX_PAYLOAD || length % 2 || length !== b.length - 32 || (!length && !(b.readUInt16LE(6) & FRAME.END))) fail('LH_INVALID_INPUT')
  return { kind: b[5], flags: b.readUInt16LE(6), streamId: b.readUInt32LE(8), epoch: b.readUInt32LE(12), seq: b.readUInt32LE(16), ptsSamples: b.readBigUInt64LE(20), pcm: b.subarray(32) }
}
export function createFrameDecoder({ streamId, epoch }) {
  let buffer = Buffer.alloc(0), next = 0, pts = 0n, ended = false
  return {
    push(input) {
      if (!(input instanceof Uint8Array) || input.length > 2 * 1024 * 1024) fail('LH_INVALID_INPUT')
      buffer = Buffer.concat([buffer, input]); const frames = []
      while (buffer.length >= 32) {
        const length = buffer.readUInt32LE(28)
        if (length > FRAME.MAX_PAYLOAD || length % 2) fail('LH_INVALID_INPUT')
        if (buffer.length < 32 + length) break
        const frame = decodeFrame(buffer.subarray(0, 32 + length)); buffer = buffer.subarray(32 + length)
        if (frame.streamId !== streamId) fail('LH_INVALID_INPUT')
        if (frame.epoch < epoch) continue
        if (frame.epoch !== epoch || frame.kind !== 2 || ended || (frame.seq !== next && !(frame.flags & FRAME.DISCONTINUITY)) || (frame.ptsSamples !== pts && !(frame.flags & FRAME.DISCONTINUITY))) fail('LH_INVALID_INPUT')
        next = frame.seq + 1; pts = frame.ptsSamples + BigInt(frame.pcm.length / 2); ended = Boolean(frame.flags & FRAME.END)
        frames.push(frame)
      }
      if (buffer.length > FRAME.MAX_PAYLOAD + 32) fail('LH_INVALID_INPUT')
      return frames
    },
    end() { if (buffer.length || !ended) fail('LH_INVALID_INPUT'); return true },
  }
}

class PcmQueue {
  items = []; bytes = 0; ended = false; error = null; wakes = new Set()
  constructor(limit, signal) { this.limit = limit; this.signal = signal; this.abort = () => this.finish(signal.reason); signal.addEventListener('abort', this.abort, { once: true }) }
  wake() { for (const done of this.wakes) done(); this.wakes.clear() }
  wait() { aborted(this.signal); return new Promise(resolve => this.wakes.add(resolve)) }
  async put(bytes) {
    if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length % 2 || bytes.length > this.limit) fail('LH_INVALID_INPUT')
    while (!this.ended && this.bytes + bytes.length > this.limit) await this.wait()
    aborted(this.signal); if (this.ended) throw this.error ?? new Error('LH_CLOSED')
    this.items.push(Buffer.from(bytes)); this.bytes += bytes.length; this.wake()
  }
  async take() {
    while (!this.items.length && !this.ended) await this.wait()
    aborted(this.signal)
    if (this.items.length) { const item = this.items.shift(); this.bytes -= item.length; this.wake(); return item }
    if (this.error) throw this.error
    return null
  }
  finish(error = null) { this.ended = true; this.error = error; if (error) { this.items = []; this.bytes = 0 }; this.wake(); this.signal.removeEventListener('abort', this.abort) }
}

export function createSpeechScheduler({ clock = () => performance.now(), prefetch = 2, firstAudioDeadlineMs = 3000, maxDurationMs = 120000, bufferMs = 1000, maxSessions = 16 } = {}) {
  number(prefetch, 1, 4); number(bufferMs, 40, 3000)
  const sessions = new Map(), epochs = new Map()
  function cancel(sessionId) { const current = sessions.get(sessionId); if (current) { current.reason = 'cancelled'; current.controller.abort(new DOMException('Cancelled', 'AbortError')) }; return { cancelled: Boolean(current), epoch: current?.epoch ?? epochs.get(sessionId) ?? 0 } }
  return {
    cancel,
    cancelProfile(profileId) { for (const [key, value] of sessions) if (value.profileId === profileId) cancel(key) },
    start({ sessionId, profileId = null, input, language = 'en-US', provider, request = {}, signal }) {
      aborted(signal); id(sessionId); text(input, 16000)
      if (!provider?.synthesize) fail('LH_NOT_READY', 503)
      if (provider.latency?.browserStreaming === false) fail('LH_NOT_SUPPORTED', 422)
      if (!sessions.has(sessionId) && sessions.size >= maxSessions) fail('LH_BUSY', 429)
      cancel(sessionId)
      const epoch = (epochs.get(sessionId) ?? 0) + 1
      if (epoch >= 0xffffffff) fail('LH_CLOSED', 503)
      epochs.set(sessionId, epoch)
      if (epochs.size > 1024) epochs.delete(epochs.keys().next().value)
      const controller = new AbortController(), deadline = setTimeout(() => controller.abort(new Error('LH_OPERATION_FAILED')), maxDurationMs)
      const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
      const streamId = randomInt(1, 0xffffffff), started = clock()
      const metrics = { firstAudioMs: null, durationMs: 0, sentences: 0, cancelled: false }
      const state = { controller, epoch, profileId, reason: null }; sessions.set(sessionId, state)
      const sentences = chunkSpeech(input).chunks.map(sentence => normalizeSpeech(sentence, { language }))
      if (!sentences.length || sentences.some(sentence => !sentence || sentence.length > 300)) { clearTimeout(deadline); sessions.delete(sessionId); fail('LH_INVALID_INPUT') }
      const firstBudget = provider.latency?.firstChunkBudgetMs ?? firstAudioDeadlineMs
      number(firstBudget, 1, 20000)
      let firstTimer = setTimeout(() => controller.abort(new Error('LH_NOT_READY')), firstBudget)
      combined.addEventListener('abort', () => { clearTimeout(deadline); clearTimeout(firstTimer); if (sessions.get(sessionId) === state) sessions.delete(sessionId) }, { once: true })
      const limit = Math.floor(24000 * 2 * bufferMs / 1000)
      const width = Math.max(1, Math.min(prefetch, provider.maxConcurrent ?? prefetch))
      const tasks = new Map(), pending = new Set()
      function launch(index) {
        const queue = new PcmQueue(limit, combined); tasks.set(index, queue)
        const task = (async () => {
          let any = false
          try {
            for await (const chunk of provider.synthesize({ ...request, text: sentences[index], signal: combined })) {
              aborted(combined)
              if (chunk.sampleRate !== 24000 || chunk.channels !== 1 || !(chunk.pcm instanceof Uint8Array) || chunk.pcm.length % 2) fail('LH_NOT_SUPPORTED')
              if (!chunk.pcm.length) continue
              for (let at = 0; at < chunk.pcm.length; at += 1920) {
                if (index === 0 && !any) { metrics.firstAudioMs = Math.max(0, clock() - started); clearTimeout(firstTimer); firstTimer = null }
                any = true; await queue.put(chunk.pcm.subarray(at, at + 1920))
              }
            }
            if (!any) fail('LH_OPERATION_FAILED')
            queue.finish()
          } catch (error) { queue.finish(error) }
        })().finally(() => pending.delete(task))
        pending.add(task)
      }
      async function* frames() {
        let seq = 0, samples = 0n, successful = false
        try {
          for (let i = 0; i < Math.min(width, sentences.length); i++) launch(i)
          for (let i = 0; i < sentences.length; i++) {
            const queue = tasks.get(i)
            let pcm
            while ((pcm = await queue.take()) !== null) {
              aborted(combined)
              if (Number(samples) + pcm.length / 2 > maxDurationMs * 24) fail('LH_BODY_TOO_LARGE', 413)
              yield encodeFrame({ streamId, epoch, seq: seq++, ptsSamples: samples, pcm })
              samples += BigInt(pcm.length / 2)
            }
            metrics.sentences++; tasks.delete(i)
            if (i + width < sentences.length) launch(i + width)
          }
          metrics.durationMs = Number(samples) / 24
          successful = true
          yield encodeFrame({ streamId, epoch, seq: seq++, ptsSamples: samples, flags: FRAME.END })
        } catch (error) {
          if (state.reason === 'cancelled') {
            metrics.cancelled = true
            yield encodeFrame({ streamId, epoch, seq: seq++, ptsSamples: samples, flags: FRAME.END | FRAME.DISCONTINUITY })
          } else throw error
        } finally {
          clearTimeout(deadline); clearTimeout(firstTimer)
          if (!successful) controller.abort(new DOMException('Stream closed', 'AbortError'))
          for (const queue of tasks.values()) queue.finish(controller.signal.reason)
          // Owned providers must settle on signal; never wait on an untrusted hung
          // provider before releasing the browser response or the session slot.
          if (sessions.get(sessionId) === state) sessions.delete(sessionId)
        }
      }
      return { streamId, epoch, format: AUDIO_FORMAT, frames: frames(), metrics, cancel: () => { if (sessions.get(sessionId) === state) return cancel(sessionId); controller.abort(new DOMException('Cancelled', 'AbortError')); return { cancelled: true, epoch } } }
    },
    close() { for (const key of sessions.keys()) cancel(key); sessions.clear(); epochs.clear() },
  }
}

// Additional one-time proof for fetch streaming. This does not replace the
// management privileged-session fence. Bound to the exact same Origin and cookie.
export function createStreamTickets({ clock = Date.now, lifetimeMs = 30000 } = {}) {
  const tickets = new Map()
  function prune() { for (const [key, row] of tickets) if (row.expires <= clock()) tickets.delete(key) }
  return {
    issue({ origin, session }) {
      prune()
      if (tickets.size >= 128 || typeof origin !== 'string' || typeof session !== 'string' || !session) fail('LH_BUSY', 429)
      const secret = randomBytes(32).toString('base64url')
      tickets.set(secret, { origin, session, expires: clock() + lifetimeMs })
      return { ticket: secret, expiresAt: new Date(clock() + lifetimeMs).toISOString(), format: AUDIO_FORMAT }
    },
    consume({ ticket, origin, session }) {
      prune()
      if (typeof ticket !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) fail('LH_UNAUTHORIZED', 401)
      const row = tickets.get(ticket); tickets.delete(ticket)
      const same = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b))
      if (!row || !same(origin, row.origin) || !same(session, row.session)) fail('LH_UNAUTHORIZED', 401)
    },
    close() { tickets.clear() },
  }
}

export async function writePcmStream(res, stream, { signal } = {}) {
  aborted(signal)
  res.setHeader('Content-Type', 'application/vnd.ofm.voice+pcm;version=1')
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-OFM-Audio-Format', 'pcm_s16le;rate=24000;channels=1;header=32')
  res.setHeader('X-OFM-Stream-Id', String(stream.streamId)); res.setHeader('X-OFM-Epoch', String(stream.epoch))
  res.removeHeader('Content-Length')
  const disconnect = () => stream.cancel()
  res.once('close', disconnect)
  try {
    for await (const bytes of stream.frames) {
      aborted(signal); if (res.destroyed) fail('LH_CANCELLED')
      if (!res.write(bytes)) await new Promise((resolve, reject) => {
        const done = error => { res.off('drain', drain); res.off('close', closed); signal?.removeEventListener('abort', cancel); error ? reject(error) : resolve() }
        const drain = () => done(), closed = () => done(new DOMException('Closed', 'AbortError')), cancel = () => done(signal.reason)
        res.once('drain', drain); res.once('close', closed); signal?.addEventListener('abort', cancel, { once: true })
      })
    }
    res.end()
  } catch (error) { stream.cancel(); res.destroy(); throw error }
  finally { res.off('close', disconnect) }
}




