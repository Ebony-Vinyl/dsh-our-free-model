import { randomBytes, timingSafeEqual } from 'node:crypto'
import { hashableChat, sessionKey, idString, reject } from '../contracts.mjs'
import { digest } from './util.mjs'

export const DEFAULT_POLICY = Object.freeze({ perChatDay: 100, globalDay: 500, imageDay: 10, voiceSecondsDay: 1200, timezone: 'UTC', requireMention: true, maxActive: 2, maxPending: 20 })
const commandPattern = /^\/(help|whoami|model|voice|reset|stop|pair)(?:\s+([^\r\n]{1,160}))?\s*$/
export function parseCommand(event) {
  const text = event.parts.filter(part => part.type === 'text').map(part => part.text).join('').trim()
  if (!text.startsWith('/')) return null
  const match = commandPattern.exec(text)
  return match ? { verb: match[1], arg: (match[2] ?? '').trim() } : { verb: 'unknown', arg: '' }
}
export function createPolicy({ journal, config, clock = Date.now, onRevoke = () => {} }) {
  const limits = { ...DEFAULT_POLICY, ...config.quotas }
  const chatKey = event => digest(hashableChat(event)), scope = event => digest(sessionKey(event))
  function initialize(next) {
    const state = next.policy
    for (const name of ['grants', 'challenges', 'pending', 'sessions', 'quotas', 'optout', 'pairAttempts']) state[name] ??= {}
    return state
  }
  function configured(event) {
    return event.scene === 'c2c' ? config.allowOpenids.includes(event.actorId)
      : event.scene === 'group' ? config.allowGroupOpenids.includes(event.conversationId) && (!config.allowGroupMembers.length || config.allowGroupMembers.includes(event.actorId)) : false
  }
  function allowed(event) {
    const state = journal.read().policy
    if (state.optout?.[digest([event.scene, event.conversationId])]) return false
    return Boolean(state.grants?.[chatKey(event)] || configured(event))
  }
  return {
    allowed, scope, limits,
    async issue(inboundRef) {
      const event = journal.read().inbox[inboundRef]?.event
      if (!event || event.channel !== config.id || event.replyDeadline <= clock()) reject('PAIRING_INVALID')
      const code = randomBytes(5).toString('hex').slice(0, 8).toUpperCase(), salt = randomBytes(16).toString('hex')
      await journal.transact(next => {
        const state = initialize(next)
        for (const domain of ['challenges', 'pending']) for (const [key, row] of Object.entries(state[domain])) if (row.expiresAt <= clock()) delete state[domain][key]
        if (Object.keys(state.challenges).length >= 128) reject('BUSY')
        state.challenges[chatKey(event)] = { verifier: digest(`${salt}:${code}`), salt, event: { ...event, parts: [] }, expiresAt: clock() + 300_000 }
        return null
      })
      return { code, expiresAt: clock() + 300_000, conversationFingerprint: chatKey(event).slice(0, 16) }
    },
    async redeem(event, code) {
      return journal.transact(next => {
        const state = initialize(next), key = chatKey(event), attempt = state.pairAttempts[key] ?? { count: 0, resetAt: clock() + 300_000 }
        for (const [old, value] of Object.entries(state.pairAttempts)) if (value.resetAt <= clock()) delete state.pairAttempts[old]
        if (Object.keys(state.pairAttempts).length >= 512 && !state.pairAttempts[key]) return { accepted: false }
        if (attempt.resetAt <= clock()) { attempt.count = 0; attempt.resetAt = clock() + 300_000 }
        attempt.count++; state.pairAttempts[key] = attempt
        const challenge = state.challenges[key]
        // Return a failure result so rate counters persist on invalid attempts too.
        if (attempt.count > 5 || !/^[A-F0-9]{8}$/.test(code) || !challenge || challenge.expiresAt <= clock()) return { accepted: false }
        const actual = Buffer.from(digest(`${challenge.salt}:${code}`), 'hex'), expected = Buffer.from(challenge.verifier, 'hex')
        if (!timingSafeEqual(actual, expected)) return { accepted: false }
        delete state.challenges[key]
        if (Object.keys(state.pending).length >= 128) return { accepted: false }
        state.pending[key] = { event: challenge.event, expiresAt: clock() + 300_000 }
        return { accepted: true, approvalId: key }
      })
    },
    async approve(approvalId) {
      return journal.transact(next => {
        const state = initialize(next), pending = state.pending[approvalId]
        if (!pending || pending.expiresAt <= clock()) reject('PAIRING_INVALID')
        if (Object.keys(state.grants).length >= 256) reject('BUSY')
        state.grants[approvalId] = { event: pending.event, approvedAt: clock() }
        delete state.optout[digest([pending.event.scene, pending.event.conversationId])]
        delete state.pending[approvalId]
        return { approved: true, approvalId }
      })
    },
    pending() {
      return Object.entries(journal.read().policy.pending ?? {}).filter(([, value]) => value.expiresAt > clock()).map(([approvalId, value]) => ({
        approvalId, scene: value.event.scene, conversationFingerprint: digest(value.event.conversationId).slice(0, 16), actorFingerprint: digest(value.event.actorId).slice(0, 16), expiresAt: value.expiresAt,
      }))
    },
    async revoke(approvalId) {
      await journal.transact(next => { const state = initialize(next), grant = state.grants[approvalId]; delete state.grants[approvalId]; if (grant) state.optout[digest([grant.event.scene, grant.event.conversationId])] = true; return null })
      onRevoke(approvalId)
      return { revoked: true }
    },
    async optOut(scene, conversationId, rejected = true) {
      await journal.transact(next => {
        const state = initialize(next), key = digest([scene, conversationId])
        if (rejected) state.optout[key] = true
        // RECEIVE does not undo a local revocation. Owner approval is needed again.
        return null
      })
      onRevoke(null, scene, conversationId)
    },
    async reserve(event) {
      if (!allowed(event)) reject('UNPAIRED')
      if ((event.scene === 'group' || event.scene === 'guild-channel') && limits.requireMention && !event.mentionsSelf) return { ignored: true }
      const key = scope(event), quotaKey = chatKey(event), day = new Intl.DateTimeFormat('en-CA', { timeZone: limits.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(clock())
      const images = event.parts.filter(part => part.type === 'image').length
      const voiceSeconds = event.parts.some(part => part.type === 'voice') ? 120 : 0 // Reserve worst allowed duration before downloading.
      return journal.transact(next => {
        const state = initialize(next)
        for (const [old, row] of Object.entries(state.quotas)) if (row.day !== day) delete state.quotas[old]
        const chat = state.quotas[quotaKey] ?? { day, count: 0, images: 0, voiceSeconds: 0 }
        const global = state.quotas.global ?? { day, count: 0 }
        if (chat.count >= limits.perChatDay || global.count >= limits.globalDay || chat.images + images > limits.imageDay || chat.voiceSeconds + voiceSeconds > limits.voiceSecondsDay) reject('QUOTA')
        chat.count++; chat.images += images; chat.voiceSeconds += voiceSeconds; global.count++
        state.quotas[quotaKey] = chat; state.quotas.global = global
        if (!state.sessions[key] && Object.keys(state.sessions).length >= 1024) reject('BUSY')
        state.sessions[key] ??= { modelId: config.defaultModelId, voiceProfileId: 'off' }
        return { sessionId: key, ...state.sessions[key] }
      })
    },
    session(event) { return structuredClone(journal.read().policy.sessions?.[scope(event)] ?? { modelId: config.defaultModelId, voiceProfileId: 'off' }) },
    async select(event, { modelId, voiceProfileId }) {
      if (!allowed(event)) reject('UNPAIRED')
      if ((modelId !== undefined && !config.approvedModelIds.includes(modelId)) || (voiceProfileId !== undefined && !['off', ...config.voiceProfileIds].includes(voiceProfileId))) reject('PERMISSION')
      return journal.transact(next => {
        const state = initialize(next), key = scope(event)
        if (!state.sessions[key] && Object.keys(state.sessions).length >= 1024) reject('BUSY')
        state.sessions[key] ??= { modelId: config.defaultModelId, voiceProfileId: 'off' }
        if (modelId !== undefined) state.sessions[key].modelId = modelId
        if (voiceProfileId !== undefined) state.sessions[key].voiceProfileId = voiceProfileId
        return state.sessions[key]
      })
    },
    async reset(event) {
      if (!allowed(event)) reject('UNPAIRED')
      await journal.transact(next => { const state = initialize(next); delete state.sessions[scope(event)]; return null })
      return scope(event) // Quota and abuse counters deliberately survive /reset.
    },
    async command(event, command) {
      if (command.verb === 'pair') { const value = await this.redeem(event, command.arg); return value.accepted ? 'Pairing request recorded. Await owner approval in Local Studio.' : 'Pairing code is invalid or expired. Generate a new code in Local Studio.' }
      if (!allowed(event)) reject('UNPAIRED')
      if (command.verb === 'help' || command.verb === 'unknown') return '/help /model [approved-id] /voice [off|profile-id] /reset /stop /whoami'
      if (command.verb === 'whoami') return `Scene: ${event.scene}; actor: ${digest(event.actorId).slice(0, 16)}; conversation: ${digest(event.conversationId).slice(0, 16)}; role: chat-only.`
      if (command.verb === 'model') {
        if (command.arg) await this.select(event, { modelId: command.arg })
        return `Model: ${this.session(event).modelId}. Approved: ${config.approvedModelIds.join(', ')}`
      }
      if (command.verb === 'voice') {
        if (command.arg) await this.select(event, { voiceProfileId: command.arg })
        return `Voice: ${this.session(event).voiceProfileId}. Approved: off, ${config.voiceProfileIds.join(', ')}`
      }
      if (command.verb === 'reset') { const sessionId = await this.reset(event); return { resetSessionId: sessionId, text: 'Local conversation reset. QQ copies are retained by QQ.' } }
      if (command.verb === 'stop') return 'Cancellation requested for this conversation.'
      reject('UNSUPPORTED')
    },
    approveConfigured: configured,
  }
}

export function validateConfig(input) {
  const list = (value, cap = 256) => Array.isArray(value) && value.length <= cap && value.every(idString)
  if (!input || !idString(input.id) || !/^[a-zA-Z0-9._-]{1,100}$/.test(input.id) || !idString(input.credentialRef) || !list(input.approvedModelIds) || !input.approvedModelIds.includes(input.defaultModelId)) reject('INVALID_INPUT')
  for (const key of ['approvedModelIds', 'voiceProfileIds']) if ((input[key] ?? []).some(value => !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,159}$/.test(value) || value.includes('..'))) reject('INVALID_INPUT')
  for (const key of ['allowOpenids', 'allowGroupOpenids', 'allowGroupMembers', 'voiceProfileIds', 'mediaHosts', 'uploadHosts', 'elevatedGroupOpenids']) if (input[key] !== undefined && !list(input[key])) reject('INVALID_INPUT')
  if ((input.elevatedGroupOpenids ?? []).some(group => !(input.allowGroupOpenids ?? []).includes(group))) reject('INVALID_INPUT')
  for (const key of ['groupAllMessages', 'guildDm', 'streaming']) if (input[key] !== undefined && typeof input[key] !== 'boolean') reject('INVALID_INPUT')
  const quotas = { ...DEFAULT_POLICY, ...input.quotas }
  for (const [key, cap] of Object.entries({ perChatDay: 10000, globalDay: 50000, imageDay: 1000, voiceSecondsDay: 86400, maxActive: 4, maxPending: 100 })) if (!Number.isSafeInteger(quotas[key]) || quotas[key] < 1 || quotas[key] > cap) reject('INVALID_INPUT')
  if (quotas.requireMention !== true) reject('INVALID_INPUT')
  try { new Intl.DateTimeFormat('en', { timeZone: quotas.timezone }).format(0) } catch { reject('INVALID_INPUT') }
  return { id: input.id, credentialRef: input.credentialRef, defaultModelId: input.defaultModelId, approvedModelIds: [...input.approvedModelIds], voiceProfileIds: input.voiceProfileIds ?? [],
    allowOpenids: input.allowOpenids ?? [], allowGroupOpenids: input.allowGroupOpenids ?? [], allowGroupMembers: input.allowGroupMembers ?? [],
    mediaHosts: input.mediaHosts ?? [], uploadHosts: input.uploadHosts ?? [], groupAllMessages: input.groupAllMessages ?? false, guildDm: input.guildDm ?? false,
    streaming: input.streaming ?? false, elevatedGroupOpenids: input.elevatedGroupOpenids ?? [], quotas }
}
