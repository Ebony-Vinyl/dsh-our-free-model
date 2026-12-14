const invalidStream = () => Object.assign(new Error('LH_INVALID_STREAM'), { code: 'LH_INVALID_STREAM' })
export type PcmFrame = { streamId: number; epoch: number; seq: number; pts: bigint; flags: number; pcm: Uint8Array }
export class PcmFrames {
  private buffer = new Uint8Array()
  private next = 0
  private pts = 0n
  private ended = false
  constructor(private readonly streamId: number, private readonly epoch: number) {}
  push(input: Uint8Array): PcmFrame[] {
    if (input.length > 2 * 1024 * 1024) throw invalidStream()
    const combined = new Uint8Array(this.buffer.length + input.length); combined.set(this.buffer); combined.set(input, this.buffer.length)
    this.buffer = combined; const frames: PcmFrame[] = []
    while (this.buffer.length >= 32) {
      const view = new DataView(this.buffer.buffer, this.buffer.byteOffset, this.buffer.byteLength)
      const length = view.getUint32(28, true)
      if (length > 65536 || length % 2) throw invalidStream()
      if (this.buffer.length < 32 + length) break
      if (view.getUint32(0) !== 0x4f465641 || view.getUint8(4) !== 1 || view.getUint8(5) !== 2) throw invalidStream()
      const frame: PcmFrame = { flags: view.getUint16(6, true), streamId: view.getUint32(8, true), epoch: view.getUint32(12, true), seq: view.getUint32(16, true), pts: view.getBigUint64(20, true), pcm: this.buffer.slice(32, 32 + length) }
      this.buffer = this.buffer.slice(32 + length)
      if (frame.flags & ~3 || (!length && !(frame.flags & 1)) || frame.streamId !== this.streamId) throw invalidStream()
      if (frame.epoch < this.epoch) continue
      if (frame.epoch !== this.epoch || this.ended || (!(frame.flags & 2) && (frame.seq !== this.next || frame.pts !== this.pts))) throw invalidStream()
      this.next = frame.seq + 1; this.pts = frame.pts + BigInt(length / 2); this.ended = Boolean(frame.flags & 1); frames.push(frame)
    }
    if (this.buffer.length > 65568) throw invalidStream()
    return frames
  }
  end() { if (this.buffer.length || !this.ended) throw invalidStream() }
}
export class PcmPlayer {
  private context: AudioContext | null = null
  private sources = new Set<AudioBufferSourceNode>()
  private nextTime = 0
  private generation = 0
  async open() {
    this.stop()
    this.context ??= new AudioContext()
    await this.context.resume()
    if (this.context.state !== 'running') throw Object.assign(new Error('LH_NOT_SUPPORTED'), { code: 'LH_NOT_SUPPORTED' })
  }
  get bufferedMs() { return this.context ? Math.max(0, this.nextTime - this.context.currentTime) * 1000 : 0 }
  private async wait(ms: number, signal: AbortSignal) {
    signal.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      const abort = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(signal.reason) }
      const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, ms)
      signal.addEventListener('abort', abort, { once: true })
    })
  }
  async queue(frame: PcmFrame, signal: AbortSignal) {
    const context = this.context, generation = this.generation
    if (!context || context.state !== 'running') throw invalidStream()
    if (frame.flags & 2) this.stop()
    const currentGeneration = frame.flags & 2 ? this.generation : generation
    // Each frame is at most 40ms in B4's sender; even a larger valid frame never
    // allows this queue to grow beyond two seconds. Fetch backpressure follows.
    const samples = frame.pcm.length / 2
    if (!samples) return
    if (samples / 24000 > 2) throw invalidStream()
    while (this.bufferedMs + samples / 24 > 2000) {
      await this.wait(20, signal)
      if (currentGeneration !== this.generation) throw new DOMException('Stopped', 'AbortError')
      if (context.state !== 'running') throw Object.assign(new Error('LH_NOT_READY'), { code: 'LH_NOT_READY' })
    }
    signal.throwIfAborted()
    if (currentGeneration !== this.generation) throw new DOMException('Stopped', 'AbortError')
    const buffer = context.createBuffer(1, samples, 24000), channel = buffer.getChannelData(0)
    const input = new DataView(frame.pcm.buffer, frame.pcm.byteOffset, frame.pcm.byteLength)
    for (let i = 0; i < samples; i++) channel[i] = input.getInt16(i * 2, true) / 32768
    const source = context.createBufferSource(); source.buffer = buffer; source.connect(context.destination)
    this.sources.add(source); source.onended = () => { this.sources.delete(source); source.disconnect() }
    const start = Math.max(context.currentTime + .015, this.nextTime)
    source.start(start); this.nextTime = start + samples / 24000
  }
  async drain(signal: AbortSignal) { while (this.bufferedMs > 0) await this.wait(Math.min(50, this.bufferedMs + 2), signal) }
  stop() {
    this.generation++
    for (const source of this.sources) { try { source.stop() } catch {} source.disconnect() }
    this.sources.clear(); this.nextTime = 0
  }
  close() { this.stop(); if (this.context) void this.context.close(); this.context = null }
}
export async function playPcm(response: Response, player: PcmPlayer, signal: AbortSignal, update: (bufferedMs: number) => void) {
  if (!response.headers.get('content-type')?.startsWith('application/vnd.ofm.voice+pcm;version=1')
    || response.headers.get('X-OFM-Audio-Format') !== 'pcm_s16le;rate=24000;channels=1;header=32' || !response.body) throw invalidStream()
  const stream = response.headers.get('X-OFM-Stream-Id'), epoch = response.headers.get('X-OFM-Epoch')
  if (!stream || !epoch || !/^\d+$/.test(stream) || !/^\d+$/.test(epoch)) throw invalidStream()
  const decoder = new PcmFrames(Number(stream), Number(epoch)), reader = response.body.getReader()
  const abort = () => { player.stop(); void reader.cancel().catch(() => {}) }; signal.addEventListener('abort', abort, { once: true })
  let lastUpdate = 0
  try {
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await reader.read(); if (done) break
      for (const frame of decoder.push(value)) {
        await player.queue(frame, signal)
        if (performance.now() - lastUpdate >= 250) { lastUpdate = performance.now(); update(player.bufferedMs) }
      }
    }
    decoder.end(); await player.drain(signal); update(0)
  } catch (error) { player.stop(); throw error }
  finally { signal.removeEventListener('abort', abort); await reader.cancel().catch(() => {}); reader.releaseLock() }
}
