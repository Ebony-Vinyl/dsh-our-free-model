import { ERROR_REASONS, reject } from '../contracts.mjs'
import { chatOnly } from '../model.mjs'
import { createTokenManager, createQqApi } from './api.mjs'
import { createGateway } from './gateway.mjs'
import { createJournal, privatePersistence } from './journal.mjs'
import { createLimiter } from './limiter.mjs'
import { createMediaFetcher, createMediaUploader, pinnedHttps } from './media.mjs'
import { normalizeDispatch, DIRECT_MESSAGE_INTENT, MINIMAL_INTENTS } from './normalize.mjs'
import { createSender } from './outbound.mjs'
import { createPolicy, parseCommand, validateConfig } from './policy.mjs'
import { audit, digest, safeError } from './util.mjs'

/** Transport ports are private host capabilities; HTTP DTOs cannot set their endpoints. */
export function createQqChannel(ctx, ports = {}) {
  const clock = ctx.clock ?? Date.now, active = new Map(), idleWaiters = new Set()
  let config = null, journal = null, policy = null, gateway = null, tokens = null, sender = null, mediaFetcher = null
  let controller = null, botId = null, closed = false, pumping = false, activeCount = 0, pumpTask = null, starting = false
  let health = { state: 'stopped', errorCode: null, reason: 'QQ channel is stopped.', reconnectAttempts: 0 }
  const id = ports.id ?? 'qq-official'
  function status() {
    return { id, adapter: 'qq.official', ...health, configured: Boolean(config), activeMessages: activeCount,
      pendingMessages: journal ? Object.values(journal.read().inbox).filter(row => row.state === 'pending').length : 0,
      pairingRequests: policy?.pending() ?? [], realAccount: 'NOT_RUN', capabilityState: 'experimental' }
  }
  function setStatus(state, errorCode = null, reconnectAttempts = health.reconnectAttempts) {
    health = { state, errorCode, reason: errorCode ? ERROR_REASONS[errorCode] ?? ERROR_REASONS.TRANSPORT : state === 'ready' ? 'Gateway connected. Real-account capability checks remain NOT_RUN.' : `QQ channel ${state}.`, reconnectAttempts }
    ctx.events?.publish('connectors.status', { id, ...health })
  }
  function degraded(error) { const safe = safeError(error); setStatus('degraded', safe.code); audit(ctx.logger, { instance: id, outcome: 'failed', errorCode: safe.code }) }
  function revoke(approvalId, scene, conversationId) {
    for (const entry of active.values()) if ((approvalId && entry.chatId === approvalId) || (!approvalId && entry.event.scene === scene && entry.event.conversationId === conversationId)) entry.controller.abort()
  }
  const allowed = event => Boolean(controller && !controller.signal.aborted && policy?.allowed(event))
  async function prepareParts(event, signal) {
    const result = []
    for (const part of event.parts) {
      if (part.type === 'text') result.push({ type: 'text', text: part.text })
      else if (part.type === 'image') {
        if (!ports.visionInput) reject('MEDIA_UNAVAILABLE')
        const media = await mediaFetcher.download(part, { event, signal })
        result.push(await ports.visionInput({ ...media, signal }))
      } else if (part.type === 'voice') {
        if (!ports.asrPort?.transcribe) reject('MEDIA_UNAVAILABLE')
        const media = await mediaFetcher.download(part, { event, signal })
        const transcript = await ports.asrPort.transcribe({ ...media, signal, hint: part.referenceTranscript ?? '' }).catch(() => { reject('MEDIA_UNAVAILABLE') })
        if (typeof transcript?.text !== 'string' || transcript.text.length > 16000) reject('MEDIA_UNAVAILABLE')
        result.push({ type: 'text', text: transcript.text })
      } else if (part.type === 'file') reject('UNSUPPORTED')
      else if (part.type === 'reference') result.push({ type: 'text', text: `[Untrusted reference ${digest(part.messageRef).slice(0, 12)}]` })
      else if (part.type === 'mention') result.push({ type: 'text', text: `[Mention ${digest(part.actorId).slice(0, 12)}]` })
    }
    return result
  }
  async function processRow(row, entry, jobSignal) {
    const event = row.event, signal = jobSignal ? AbortSignal.any([entry.controller.signal, jobSignal]) : entry.controller.signal
    const send = (text, key = 'answer') => sender.send(event, { type: 'text', text, deliveryKey: key }, { signal, elevatedGroup: config.elevatedGroupOpenids.includes(event.conversationId) })
    let textSent = false
    try {
      signal.throwIfAborted()
      if (event.replyDeadline <= clock()) reject('DEADLINE')
      const command = parseCommand(event)
      if (command?.verb === 'pair') {
        await policy.command(event, command) // No inference/download and no pre-approval send.
        await journal.finish(row.key); return
      }
      const session = await policy.reserve(event)
        if (session.ignored) { await journal.finish(row.key); return }
      if (command) {
        if (command.verb === 'reset' && !ports.modelPort?.reset) reject('MODEL_UNAVAILABLE')
        const result = await policy.command(event, command)
        if (result?.resetSessionId) await ports.modelPort?.reset?.(result.resetSessionId)
        signal.throwIfAborted()
        await send(typeof result === 'string' ? result : result.text, 'command')
      } else {
        const parts = await prepareParts(event, signal)
        const stream = chatOnly(ports.modelPort, { modelId: session.modelId, sessionId: session.sessionId, parts, signal })
        if (config.streaming && event.scene === 'c2c') {
          await sender.stream(event, stream, { deliveryKey: 'answer-stream', signal })
          textSent = true
        } else {
          let answer = ''
          for await (const delta of stream) answer += delta
          if (!answer) reject('MODEL_UNAVAILABLE')
          await send(answer); textSent = true
          if (session.voiceProfileId !== 'off') {
            if (!ports.ttsPort?.synthesize) reject('MEDIA_UNAVAILABLE')
            const sentence = answer.match(/^[\s\S]{1,300}?[。！？.!?](?:\s|$)/u)?.[0] ?? answer.slice(0, 300)
            const voice = await ports.ttsPort.synthesize({ text: sentence, profileId: session.voiceProfileId, signal, maxDurationSeconds: 30 }).catch(() => { reject('MEDIA_UNAVAILABLE') })
            signal.throwIfAborted()
            await sender.send(event, { type: 'voice', bytes: voice.bytes, mime: voice.mime, maxDurationSeconds: 30, deliveryKey: 'voice' }, { signal })
          }
        }
      }
      await journal.finish(row.key)
      audit(ctx.logger, { instance: id, scene: event.scene, eventHash: row.key, outcome: 'accepted' })
    } catch (cause) {
      const error = safeError(cause)
      await journal.finish(row.key, { errorCode: error.code }).catch(() => {})
      if (!['UNPAIRED', 'CANCELLED', 'PERMISSION'].includes(error.code)) degraded(error)
      // A failure after streaming or text acceptance is never hidden by a fake completed reply.
      if (!signal.aborted && allowed(event) && !textSent && !config.streaming && ['MODEL_UNAVAILABLE', 'MEDIA_UNAVAILABLE', 'MEDIA_SIZE', 'MEDIA_FORMAT', 'MODEL_TOOLS', 'QUOTA', 'BUSY'].includes(error.code)) {
        await send(ERROR_REASONS[error.code], 'failure-notice').catch(() => {})
      }
      audit(ctx.logger, { instance: id, scene: event.scene, eventHash: row.key, outcome: 'failed', errorCode: error.code })
      throw error
    }
  }
  async function pump() {
    if (pumping || !journal || !controller || controller.signal.aborted) return
    pumping = true
    try {
      for (const [key, row] of Object.entries(journal.read().inbox)) {
        if (activeCount >= config.quotas.maxActive) break
        if (row.state !== 'pending' || active.has(key)) continue
        const chatId = digest(JSON.stringify([row.event.channel, row.event.scene, row.event.conversationId, row.event.actorId]))
        if ([...active.values()].some(entry => entry.chatId === chatId)) continue
        const claimed = await journal.claim(key)
        if (!claimed || controller.signal.aborted) break
        const local = new AbortController(), shutdown = controller.signal
        const onAbort = () => local.abort(); shutdown.addEventListener('abort', onAbort, { once: true })
        const entry = { controller: local, event: row.event, chatId, promise: null, jobId: null, finished: false }
        active.set(key, entry); activeCount++
        const done = async () => {
          if (entry.finished) return
          entry.finished = true
          active.delete(key); activeCount--; shutdown.removeEventListener('abort', onAbort)
          if (!activeCount) for (const resolve of idleWaiters) resolve()
          schedulePump()
        }
        if (ctx.jobs?.run) {
          try {
            const queuedJob = ctx.jobs.run({ kind: 'connectors.qq.reply', phase: 'reply' }, async job => {
              try { await processRow(claimed, entry, job.signal); return { channelId: id, eventHash: key } }
              catch (error) { throw Object.assign(new Error('LH_OPERATION_FAILED'), { code: 'LH_OPERATION_FAILED' }) }
              finally { await done() }
            })
            entry.jobId = queuedJob.id
            entry.promise = ctx.jobs.wait(queuedJob.id).catch(() => {}).finally(done)
          } catch (error) { await journal.finish(key, { errorCode: 'BUSY' }); await done(); degraded(error) }
        } else entry.promise = processRow(claimed, entry).catch(() => {}).finally(done)
      }
    } finally { pumping = false }
  }
  function schedulePump() {
    if (pumping || pumpTask || controller?.signal.aborted) return
    pumpTask = pump().catch(degraded).finally(() => {
      pumpTask = null
      if (controller?.signal.aborted || !journal || activeCount >= config.quotas.maxActive) return
      const busy = new Set([...active.values()].map(entry => entry.chatId))
      if (Object.values(journal.read().inbox).some(row => row.state === 'pending' && !busy.has(digest(JSON.stringify([row.event.channel, row.event.scene, row.event.conversationId, row.event.actorId]))))) schedulePump()
    })
  }
  async function start(input, { signal } = {}) {
    if (closed) reject('CLOSED')
    if (starting) reject('BUSY')
    starting = true
    try { return await startRun(input, { signal }) } finally { starting = false }
  }
  async function startRun(input, { signal } = {}) {
    await stop()
    if (journal) { await journal.close(); journal = null }
    config = validateConfig({ ...input, id })
    const fetchPort = ports.fetch ?? ctx.network?.fetch?.bind(ctx.network)
    const secrets = ports.secrets
    if (!fetchPort || !secrets?.withCredential || !ports.modelPort?.chat || (ctx.jobs && ['run', 'wait', 'cancel'].some(key => typeof ctx.jobs[key] !== 'function'))) { setStatus('error', 'NOT_READY'); reject('NOT_READY') }
    controller = new AbortController()
    const runSignal = signal || ctx.signal ? AbortSignal.any([controller.signal, ...[signal, ctx.signal].filter(Boolean)]) : controller.signal
    runSignal.addEventListener('abort', () => { if (!controller.signal.aborted) controller.abort(); void gateway?.stop() }, { once: true })
    setStatus('connecting')
    try {
      journal = await createJournal({ persistence: ports.persistence ?? await privatePersistence({ dataDir: ctx.dataDir, instanceId: id, secrets }), clock })
      runSignal.throwIfAborted()
      botId = journal.read().session.botId
      if (journal.read().session.id && !botId) await journal.cursor(null, null)
      policy = createPolicy({ journal, config, clock, onRevoke: revoke })
      tokens = createTokenManager({ secrets, credentialRef: config.credentialRef, fetch: fetchPort, signal: runSignal, clock, timers: ports.timers, random: ports.random,
        origin: ports.apiOrigin, onError: error => {
          degraded(error)
          if (['AUTH_INVALID', 'BOT_UNAVAILABLE'].includes(error.code)) void stop().then(() => setStatus('error', error.code))
        } })
      const api = createQqApi({ fetch: fetchPort, tokens, signal: runSignal, clock, origin: ports.apiOrigin })
      const limiter = createLimiter({ clock, timers: ports.timers })
      const requestPinned = ports.requestPinned ?? (ctx.network?.allowPinnedMedia === true ? pinnedHttps : null)
      const uploader = createMediaUploader({ api, journal, limiter, botId: () => botId, clock, timers: ports.timers, requestPinned, approvedUploadHosts: config.uploadHosts })
      mediaFetcher = createMediaFetcher({ approvedHosts: config.mediaHosts, requestPinned })
      sender = createSender({ api, journal, limiter, media: uploader, clock, timers: ports.timers, allowed, onDegraded: degraded })
      gateway = createGateway({ api, tokens, journal, signal: runSignal, clock, timers: ports.timers, random: ports.random,
        ...(ports.openWebSocket ? { openWebSocket: ports.openWebSocket } : {}), ...(ports.validateGatewayUrl ? { validateUrl: ports.validateGatewayUrl } : {}),
        intents: MINIMAL_INTENTS | (config.guildDm ? DIRECT_MESSAGE_INTENT : 0),
        onStatus: value => {
          setStatus(value.state, value.errorCode, value.reconnectAttempts)
          if (value.state === 'error') { controller.abort(); tokens?.close() }
        },
        onReady: async ready => { botId = ready.botId; schedulePump() },
        onDispatch: async frame => {
          const data = frame.d
          const optScene = ['C2C_MSG_REJECT', 'FRIEND_DEL'].includes(frame.t) ? 'c2c' : ['GROUP_MSG_REJECT', 'GROUP_DEL_ROBOT'].includes(frame.t) ? 'group' : null
          if (optScene) {
            const target = optScene === 'c2c' ? data?.openid ?? data?.user_openid : data?.group_openid
            if (typeof target === 'string') await policy.optOut(optScene, target)
            await journal.cursor(frame.s); return
          }
          const normalized = normalizeDispatch(frame, { instanceId: id, botId, clock, groupAllMessages: config.groupAllMessages, guildDm: config.guildDm })
          if (!normalized) { await journal.cursor(frame.s); return }
          if (['group', 'guild-channel'].includes(normalized.event.scene) && !normalized.event.mentionsSelf) { await journal.cursor(frame.s); return }
          const pending = Object.values(journal.read().inbox).filter(row => row.state === 'pending').length
          if (pending >= config.quotas.maxPending && !journal.read().inbox[normalized.key]) reject('INBOX_FULL')
          const accepted = await journal.accept(normalized, frame.s)
          if (!accepted.duplicate) {
            const command = parseCommand(normalized.event)
            if (policy.allowed(normalized.event) && ['stop', 'reset'].includes(command?.verb)) revoke(digest(JSON.stringify([normalized.event.channel, normalized.event.scene, normalized.event.conversationId, normalized.event.actorId])))
            schedulePump()
          }
        },
      })
      await gateway.start()
      return status()
    } catch (cause) {
      const error = safeError(cause)
      controller.abort(); await gateway?.stop(); tokens?.close()
      setStatus('error', error.code)
      throw error
    }
  }
  async function stop() {
    controller?.abort()
    for (const entry of active.values()) { entry.controller.abort(); if (entry.jobId) ctx.jobs?.cancel(entry.jobId) }
    await gateway?.stop(); gateway = null; tokens?.close(); tokens = null
    await pumpTask
    if (activeCount) await new Promise(resolve => { idleWaiters.add(resolve) }).finally(() => idleWaiters.clear())
    setStatus('stopped')
  }
  return {
    id, start, stop, status,
    async send(event, message, options) { if (!sender || !allowed(event)) reject('CLOSED'); return sender.send(event, message, options) },
    pairingIssue: ref => { if (!policy) reject('NOT_READY'); return policy.issue(ref) },
    pairingApprove: approvalId => { if (!policy) reject('NOT_READY'); return policy.approve(approvalId) },
    pairingRevoke: approvalId => { if (!policy) reject('NOT_READY'); return policy.revoke(approvalId) },
    observed() {
      return journal ? Object.entries(journal.read().inbox).slice(-20).map(([inboundRef, row]) => ({ inboundRef, scene: row.event.scene,
        actorFingerprint: digest(row.event.actorId).slice(0, 16), conversationFingerprint: digest(row.event.conversationId).slice(0, 16), replyDeadline: row.event.replyDeadline, state: row.state })) : []
    },
    async testMessage(inboundRef, text, signal) {
      const row = journal?.read().inbox[inboundRef]
      if (!row || !policy.allowed(row.event)) reject('UNPAIRED')
      return sender.send(row.event, { type: 'text', text, deliveryKey: 'owner-test' }, { signal })
    },
    async logout({ removeCredential = true } = {}) {
      await stop()
      // Rotation/removal must also clear grants from an earlier process, before
      // the first Start in this process has opened its durable journal.
      if (!journal && (ports.persistence || ctx.dataDir)) journal = await createJournal({
        persistence: ports.persistence ?? await privatePersistence({ dataDir: ctx.dataDir, instanceId: id, secrets: ports.secrets }), clock,
      })
      if (journal) {
        await journal.transact(next => { next.inbox = {}; next.outbox = {}; next.policy = {}; next.media = {}; next.session = { id: null, seq: null, botId: null }; return null })
        await journal.close(); journal = null
      }
      if (config && removeCredential) await ports.secrets?.remove?.(config.credentialRef)
      config = null; policy = null; sender = null; botId = null
      return { loggedOut: true }
    },
    async close() { if (closed) return; await stop(); await journal?.close(); journal = null; closed = true },
  }
}
