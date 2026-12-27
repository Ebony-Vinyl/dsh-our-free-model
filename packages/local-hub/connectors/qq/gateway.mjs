import { ConnectorError, idString, reject } from '../contracts.mjs'
import { MINIMAL_INTENTS } from './normalize.mjs'
import { backoff, realTimers, safeError, terminalAuth } from './util.mjs'

const fatalCloses = new Set([4004, 4013, 4014, 4914, 4915])
export function qqGatewayUrl(value) {
  let url
  try { url = new URL(value) } catch { reject('GATEWAY_PROTOCOL') }
  if (url.protocol !== 'wss:' || !/(?:^|\.)qq\.com$/i.test(url.hostname) || url.username || url.password || url.hash || (url.port && url.port !== '443')) reject('GATEWAY_PROTOCOL')
  return url.href
}

/** One shard and one owned socket. The durable callback is the dispatch ACK boundary. */
export function createGateway({ api, tokens, journal, onDispatch, onReady = () => {}, onStatus = () => {},
  openWebSocket = url => new WebSocket(url), validateUrl = qqGatewayUrl, intents = MINIMAL_INTENTS,
  signal, clock = Date.now, random = Math.random, timers = realTimers, maxReconnects = 8 }) {
  let socket = null, generation = 0, stopped = false, started = false, attempts = 0, readyAt = 0
  let heartbeatTimer = null, reconnectTimer = null, helloTimer = null, awaitingAck = false, interval = 0
  let frameTail = Promise.resolve(), queued = 0, sessionLimit = null, limitAt = 0, resolved = false
  let resolveStart, rejectStart, startPromise
  const setStatus = (state, code = null) => onStatus({ state, errorCode: code, reconnectAttempts: attempts })
  const clearTimers = () => { for (const timer of [heartbeatTimer, helloTimer]) timers.clear(timer); heartbeatTimer = helloTimer = null }
  function detach() {
    const old = socket
    socket = null
    generation++
    clearTimers()
    if (old) { try { old.close(1000, 'OFM transport restart') } catch {} }
  }
  function fatal(error) {
    if (stopped) return
    stopped = true
    signal?.removeEventListener('abort', abort)
    timers.clear(reconnectTimer); detach()
    setStatus('error', error.code)
    if (!resolved) { resolved = true; rejectStart(error) }
  }
  function reconnect(error, { invalidate = false, waitMs = null } = {}) {
    if (stopped || reconnectTimer !== null) return
    detach()
    if (terminalAuth(error)) { fatal(error); return }
    const nonTransport = ['INBOX_FULL', 'STORAGE', 'STORAGE_LOCKED'].includes(error?.code)
    if (nonTransport) {
      setStatus('degraded', error.code)
      const delayMs = waitMs ?? Math.max(2000, Math.min(60_000, backoff(attempts % maxReconnects, random)))
      attempts = Math.min(attempts + 1, maxReconnects)
      reconnectTimer = timers.set(async () => {
        reconnectTimer = null
        if (stopped) return
        try { if (invalidate) await journal.cursor(null, null); await connect() }
        catch (cause) { reconnect(safeError(cause)) }
      }, Math.max(1000, Math.min(3_600_000, delayMs)))
      return
    }
    if (readyAt && clock() - readyAt >= 60_000) attempts = 0
    readyAt = 0
    if (attempts >= maxReconnects) { fatal(new ConnectorError(error.code === 'SESSION_LIMIT' ? 'SESSION_LIMIT' : 'TRANSPORT')); return }
    const ms = waitMs ?? backoff(attempts, random)
    attempts++
    setStatus('degraded', error.code)
    reconnectTimer = timers.set(async () => {
      reconnectTimer = null
      if (stopped) return
      try { if (invalidate) await journal.cursor(null, null); await connect() }
      catch (cause) { reconnect(safeError(cause)) }
    }, Math.max(1000, Math.min(3_600_000, ms)))
  }
  function send(payload) {
    if (!socket || socket.readyState !== 1) reject('TRANSPORT')
    socket.send(JSON.stringify(payload))
  }
  function heartbeat() {
    if (stopped) return
    if (awaitingAck) { reconnect(new ConnectorError('TRANSPORT')); return }
    try { send({ op: 1, d: journal.read().session.seq }); awaitingAck = true }
    catch (error) { reconnect(safeError(error)); return }
    heartbeatTimer = timers.set(heartbeat, interval)
  }
  async function identify() {
    const token = await tokens.get(), session = journal.read().session
    if (session.id) { send({ op: 6, d: { token: `QQBot ${token}`, session_id: session.id, seq: session.seq } }); return }
    if (sessionLimit) {
      if (clock() >= limitAt + sessionLimit.reset_after) { sessionLimit = null }
      else if (sessionLimit.remaining <= 0) {
        reconnect(new ConnectorError('SESSION_LIMIT'), { waitMs: limitAt + sessionLimit.reset_after - clock() })
        return
      }
    }
    if (sessionLimit) sessionLimit.remaining--
    send({ op: 2, d: { token: `QQBot ${token}`, intents, shard: [0, 1], properties: { os: 'ofm', browser: 'ofm', device: 'ofm' } } })
  }
  async function handle(frame, mine) {
    if (stopped || mine !== generation) return
    if (!frame || !Number.isInteger(frame.op)) reject('GATEWAY_PROTOCOL')
    if (frame.op === 10) {
      if (interval || !Number.isSafeInteger(frame.d?.heartbeat_interval) || frame.d.heartbeat_interval < 20 || frame.d.heartbeat_interval > 300_000) reject('GATEWAY_PROTOCOL')
      interval = frame.d.heartbeat_interval
      awaitingAck = false
      await identify()
      if (stopped || mine !== generation) return
      heartbeatTimer = timers.set(heartbeat, interval)
      return
    }
    if (frame.op === 1) { send({ op: 1, d: journal.read().session.seq }); return }
    if (frame.op === 7) { reconnect(new ConnectorError('TRANSPORT')); return }
    if (frame.op === 9) { reconnect(new ConnectorError('TRANSPORT'), { invalidate: !frame.d }); return }
    if (frame.op !== 0) return
    if (!Number.isSafeInteger(frame.s) || frame.s < 0) reject('GATEWAY_PROTOCOL')
    if (frame.t === 'READY') {
      if (!idString(frame.d?.session_id) || !idString(frame.d?.user?.id)) reject('GATEWAY_PROTOCOL')
      await journal.cursor(frame.s, frame.d.session_id, frame.d.user.id)
      await onReady({ botId: frame.d.user.id })
    } else if (frame.t === 'RESUMED') await journal.cursor(frame.s)
    else {
      if (frame.s < (journal.read().session.seq ?? 0)) return
      // onDispatch must commit the event AND its sequence atomically, even for ignored events.
      await onDispatch(frame)
      return
    }
    timers.clear(helloTimer); helloTimer = null
    readyAt = clock()
    setStatus('ready')
    if (!resolved) { resolved = true; resolveStart({ state: 'ready' }) }
  }
  async function connect() {
    if (stopped) reject('CLOSED')
    setStatus('connecting')
    const gateway = await api.request('GET', '/gateway/bot')
    if (!Number.isSafeInteger(gateway.shards) || gateway.shards < 1) reject('GATEWAY_PROTOCOL')
    if (gateway.shards !== 1) reject('SHARD_UNSUPPORTED')
    const limit = gateway.session_start_limit
    if (!limit || !Number.isSafeInteger(limit.remaining) || limit.remaining < 0 || !Number.isSafeInteger(limit.reset_after) || limit.reset_after < 0 || limit.reset_after > 86_400_000 || !Number.isSafeInteger(limit.max_concurrency) || limit.max_concurrency < 1) reject('GATEWAY_PROTOCOL')
    // A stale discovery response must not replenish our locally consumed budget.
    if (!sessionLimit || clock() >= limitAt + sessionLimit.reset_after) { sessionLimit = { ...limit }; limitAt = clock() }
    else sessionLimit.remaining = Math.min(sessionLimit.remaining, limit.remaining)
    if (!journal.read().session.id && sessionLimit.remaining <= 0) {
      reconnect(new ConnectorError('SESSION_LIMIT'), { waitMs: Math.max(1000, sessionLimit.reset_after - (clock() - limitAt)) }); return
    }
    const url = await validateUrl(gateway.url)
    const mine = ++generation
    interval = 0; awaitingAck = false
    const current = await openWebSocket(url)
    if (stopped || mine !== generation) { current.close(); return }
    socket = current
    helloTimer = timers.set(() => reconnect(new ConnectorError('GATEWAY_PROTOCOL')), 25_000)
    current.addEventListener('message', event => {
      if (stopped || mine !== generation) return
      if (typeof event.data !== 'string' || Buffer.byteLength(event.data) > 256 * 1024) { reconnect(new ConnectorError('GATEWAY_PROTOCOL')); return }
      let frame
      try { frame = JSON.parse(event.data) } catch { reconnect(new ConnectorError('GATEWAY_PROTOCOL')); return }
      if (frame.op === 11) { awaitingAck = false; return }
      if (++queued > 64) { queued--; setStatus('degraded', 'INBOX_FULL'); return }
      frameTail = frameTail.then(() => handle(frame, mine)).catch(error => reconnect(safeError(error))).finally(() => { queued-- })
    })
    current.addEventListener('close', event => {
      if (stopped || mine !== generation) return
      if (fatalCloses.has(event.code)) { fatal(new ConnectorError('PERMISSION')); return }
      if ([4007, 4009, 4907, 4909].includes(event.code)) reconnect(new ConnectorError('TRANSPORT'), { invalidate: true })
      else reconnect(new ConnectorError('TRANSPORT'))
    })
    current.addEventListener('error', () => { if (!stopped && mine === generation) reconnect(new ConnectorError('TRANSPORT')) })
  }
  const abort = () => { void stop() }
  async function stop() {
    if (stopped) { await frameTail; return }
    stopped = true
    signal?.removeEventListener('abort', abort)
    timers.clear(reconnectTimer); reconnectTimer = null
    detach()
    await frameTail
    setStatus('stopped')
    if (!resolved) { resolved = true; rejectStart(new ConnectorError('CANCELLED')) }
  }
  return {
    start() {
      if (started) return startPromise
      started = true
      startPromise = new Promise((resolve, rejectPromise) => { resolveStart = resolve; rejectStart = rejectPromise })
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) { void stop(); return startPromise }
      connect().catch(error => { const safe = safeError(error); if (terminalAuth(safe) || ['SHARD_UNSUPPORTED', 'NOT_READY'].includes(safe.code)) fatal(safe); else reconnect(safe) })
      return startPromise
    },
    stop,
    status: () => ({ active: !stopped && started, reconnectAttempts: attempts, queuedFrames: queued }),
  }
}
