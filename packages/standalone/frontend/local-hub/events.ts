import type { HubEvent } from './types'

// Pure incremental parser, shared by the one hub subscriber and chat SSE. UTF-8
// decoding belongs to the stream reader; split CRLF/frame boundaries are legal.
export class SseParser {
  private pending = ''
  private line = ''
  private data: string[] = []
  private id = ''
  private type = 'message'
  private frameBytes = 0
  constructor(private readonly emit: (event: { id: string; type: string; data: string }) => void) {}
  push(chunk: string) {
    this.pending += chunk
    if (this.pending.length > 1024 * 1024) throw new Error('LH_INVALID_STREAM')
    let start = 0
    for (let i = 0; i < this.pending.length; i++) {
      if (this.pending[i] !== '\n' && this.pending[i] !== '\r') continue
      if (this.pending[i] === '\r' && i === this.pending.length - 1) break
      this.line = this.pending.slice(start, i)
      if (this.pending[i] === '\r' && this.pending[i + 1] === '\n') i++
      this.consumeLine(this.line)
      start = i + 1
    }
    this.pending = this.pending.slice(start)
  }
  private consumeLine(line: string) {
    this.frameBytes += line.length
    if (this.frameBytes > 256 * 1024) throw new Error('LH_INVALID_STREAM')
    if (!line) {
      if (this.data.length) this.emit({ id: this.id, type: this.type, data: this.data.join('\n') })
      this.data = []; this.type = 'message'; this.id = ''; this.frameBytes = 0
      return
    }
    if (line.startsWith(':')) return
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
    if (field === 'data') this.data.push(value)
    if (field === 'event') this.type = value
    if (field === 'id' && !value.includes('\0')) this.id = value
  }
}
const cursorParts = (id: string) => id.match(/^([a-zA-Z0-9-]{1,80}):(\d{1,15})$/)
export function acceptEvent(value: unknown, wireId: string, previous: string): value is HubEvent {
  if (!value || typeof value !== 'object') return false
  const row = value as HubEvent
  const parts = cursorParts(row.id)
  if (!parts || row.id !== wireId || typeof row.type !== 'string' || !Number.isFinite(Date.parse(row.at))) return false
  const prior = cursorParts(previous)
  return !prior || (parts[1] === prior[1] && Number(parts[2]) > Number(prior[2]))
}
export async function readEventStream(response: Response, signal: AbortSignal, emit: (event: { id: string; type: string; data: string }) => void) {
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) throw Object.assign(new Error('LH_INVALID_STREAM'), { code: 'LH_INVALID_STREAM' })
  const reader = response.body.getReader(), decoder = new TextDecoder(), parser = new SseParser(emit)
  const abort = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    while (true) {
      signal.throwIfAborted()
      const { value, done } = await reader.read()
      if (done) break
      parser.push(decoder.decode(value, { stream: true }))
    }
    parser.push(decoder.decode())
  } finally { signal.removeEventListener('abort', abort); reader.releaseLock() }
}
