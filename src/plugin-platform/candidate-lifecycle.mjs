// Host-private read/mutation gate. A package batch cannot expose a partially
// reconciled runtime to new business requests.
import { platformError } from './capabilities.mjs'

export function createCandidateLifecycle({ drainTimeoutMs = 30000 } = {}) {
  if (!Number.isSafeInteger(drainTimeoutMs) || drainTimeoutMs < 1 || drainTimeoutMs > 120000) throw platformError('INVALID_CANDIDATE_DRAIN_TIMEOUT')
  const active = new Set()
  let changing = false, closed = false
  function enter() {
    if (closed) throw platformError('CANDIDATE_CLOSED')
    if (changing) throw platformError('CANDIDATE_PACKAGES_CHANGING')
    let finish
    const entry = { done: new Promise(resolve => { finish = resolve }) }
    active.add(entry)
    let released = false
    return () => { if (!released) { released = true; active.delete(entry); finish() } }
  }
  function wrapStream(stream, release) {
    const iterator = stream[Symbol.asyncIterator]()
    let ended = false
    const finish = () => { if (!ended) { ended = true; release() } }
    return {
      [Symbol.asyncIterator]() { return this },
      async next(...args) { try { const result = await iterator.next(...args); if (result.done) finish(); return result } catch (error) { finish(); throw error } },
      async return(...args) { try { return await iterator.return?.(...args) ?? { done: true } } finally { finish() } },
      async throw(error) { try { if (iterator.throw) return await iterator.throw(error); throw error } finally { finish() } },
    }
  }
  async function read(operation, { streamOf, wrapValue } = {}) {
    const release = enter()
    try {
      const result = await operation()
      const stream = streamOf?.(result) ?? (result?.[Symbol.asyncIterator] ? result : null)
      if (stream) return wrapValue ? wrapValue(result, wrapStream(stream, release)) : wrapStream(stream, release)
      release(); return result
    } catch (error) { release(); throw error }
  }
  async function write(operation, { signal } = {}) {
    if (closed) throw platformError('CANDIDATE_CLOSED')
    if (changing) throw platformError('CANDIDATE_PACKAGES_CHANGING')
    if (signal?.aborted) throw platformError('CANCELLED')
    changing = true
    let timer, abort
    try {
      await Promise.race([
        Promise.all([...active].map(entry => entry.done)),
        new Promise((_resolve, reject) => { timer = setTimeout(() => reject(platformError('CANDIDATE_REQUESTS_BUSY')), drainTimeoutMs) }),
        new Promise((_resolve, reject) => { abort = () => reject(platformError('CANCELLED')); signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort() }),
      ])
      if (closed) throw platformError('CANDIDATE_CLOSED')
      if (signal?.aborted) throw platformError('CANCELLED')
      return await operation()
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); changing = false }
  }
  return { read, write, status: () => ({ changing, activeRequests: active.size, closed }), close() { closed = true } }
}
