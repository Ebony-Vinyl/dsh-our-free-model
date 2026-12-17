export function memoryPersistence(initial = null) {
  let value = initial
  return { read: async () => structuredClone(value), write: async next => { value = structuredClone(next) }, snapshot: () => structuredClone(value) }
}
export const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)) }
export class FakeTime {
  now = 1_800_000_000_000
  next = 1
  tasks = new Map()
  clock = () => this.now
  timers = { set: (fn, ms) => { const id = this.next++; this.tasks.set(id, { at: this.now + ms, fn }); return id }, clear: id => this.tasks.delete(id) }
  async advance(ms) {
    const end = this.now + ms
    for (let i = 0; i < 1000; i++) {
      const next = [...this.tasks.entries()].sort((a, b) => a[1].at - b[1].at).find(([, task]) => task.at <= end)
      if (!next) { this.now = end; await flush(); return }
      this.now = next[1].at; this.tasks.delete(next[0]); await next[1].fn(); await flush()
    }
    throw new Error('fake timer storm')
  }
}
export class FakeSocket extends EventTarget {
  readyState = 1
  sent = []
  closes = 0
  constructor(onSend = () => {}) { super(); this.onSend = onSend }
  send(text) { const frame = JSON.parse(text); this.sent.push(frame); this.onSend(frame, this) }
  inject(frame) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) })) }
  close() { if (this.readyState === 3) return; this.readyState = 3; this.closes++; this.dispatchEvent(Object.assign(new Event('close'), { code: 1000 })) }
}
export function c2cFrame(id = 'message-1', { actor = 'c2c-openid-A', at = 1_800_000_000_000, seq = 2 } = {}) {
  return { op: 0, t: 'C2C_MESSAGE_CREATE', s: seq, id: `event-${id}`, d: { id, timestamp: new Date(at).toISOString(), author: { user_openid: actor }, content: 'hello', message_scene: { ext: { msg_idx: '0' } } } }
}
