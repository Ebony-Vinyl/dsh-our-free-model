import { randomUUID } from 'node:crypto'
import { assertId, fail, publicJson } from './contracts.mjs'

export function createEvents({ capacity = 256, clock = Date.now, bootId = randomUUID() } = {}) {
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 4096) fail('LH_INVALID_INPUT')
  const ring = [], subscribers = new Set(), connections = new Set()
  let sequence = 0, closed = false
  function replay(afterId) {
    if (afterId === undefined || afterId === null || afterId === '') return []
    if (typeof afterId !== 'string' || afterId.length > 100 || !afterId.startsWith(`${bootId}:`)) fail('LH_REPLAY_EXPIRED', 409)
    const raw = afterId.slice(bootId.length + 1)
    if (!/^(?:0|[1-9][0-9]*)$/.test(raw)) fail('LH_REPLAY_EXPIRED', 409)
    const after = Number(raw)
    if (!Number.isSafeInteger(after) || after > sequence || after < (ring[0]?.sequence ?? sequence + 1) - 1) fail('LH_REPLAY_EXPIRED', 409)
    return ring.filter(event => event.sequence > after).map(({ sequence: unused, ...event }) => structuredClone(event))
  }
  function publish(type, data) {
    if (closed) fail('LH_CLOSED', 503)
    assertId(type)
    const event = { id: `${bootId}:${sequence + 1}`, sequence: sequence + 1, type, at: new Date(clock()).toISOString(), data: publicJson(data, { maxBytes: 64 * 1024 }) }
    sequence++
    ring.push(event)
    if (ring.length > capacity) ring.shift()
    const { sequence: unused, ...dto } = event
    for (const subscriber of subscribers) { try { subscriber(structuredClone(dto)) } catch { /* A failed consumer cannot fail the producer. */ } }
    return structuredClone(dto)
  }
  function serve(req, res, { afterId, headers = {}, heartbeatMs = 15000 } = {}) {
    if (closed) fail('LH_CLOSED', 503)
    if (connections.size >= 16) fail('LH_RATE_LIMITED', 429)
    const pending = replay(afterId)
    res.writeHead(200, { ...headers, 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' })
    res.flushHeaders?.()
    let done = false, heartbeat
    const cleanup = () => {
      if (done) return
      done = true
      clearInterval(heartbeat)
      subscribers.delete(send)
      connections.delete(finish)
      req.removeListener('aborted', finish)
      res.removeListener('close', cleanup)
    }
    const finish = () => { cleanup(); res.end() }
    const write = text => {
      if (done || res.destroyed || res.writableEnded) { cleanup(); return }
      if (!res.write(text)) { cleanup(); res.destroy() }
    }
    const send = event => write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    req.once('aborted', finish)
    res.once('close', cleanup)
    connections.add(finish)
    for (const event of pending) send(event)
    if (done) return
    subscribers.add(send)
    write(': connected\n\n')
    heartbeat = setInterval(() => write(': keepalive\n\n'), heartbeatMs)
    heartbeat.unref?.()
  }
  return Object.freeze({
    publish, replay, serve,
    subscribe(fn) {
      if (closed) fail('LH_CLOSED', 503)
      if (typeof fn !== 'function') fail('LH_INVALID_INPUT')
      subscribers.add(fn)
      return () => subscribers.delete(fn)
    },
    close() { if (closed) return; closed = true; for (const finish of [...connections]) finish(); subscribers.clear(); ring.length = 0 },
  })
}
