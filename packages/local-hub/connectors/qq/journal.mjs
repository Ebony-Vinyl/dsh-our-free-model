import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { boundary, managerLock, plain, protectDirectory, writeAtomic } from '../../../../src/plugin-platform/helpers/filesystem.mjs'
import { REPLY_POLICY, reject } from '../contracts.mjs'
import { digest } from './util.mjs'

export const emptyState = () => ({ version: 1, session: { id: null, seq: null, botId: null }, inbox: {}, outbox: {}, policy: {}, media: {} })
/** Serialized copy-on-write: failed persistence never advances RAM or the gateway cursor. */
export async function createJournal({ persistence, clock = Date.now, maxInbox = 512, maxOutbox = 4096 }) {
  if (!persistence?.read || !persistence?.write) reject('NOT_READY')
  let state
  try { state = await persistence.read() ?? emptyState() } catch (error) { await persistence.close?.(); throw error }
  let tail = Promise.resolve(), closed = false
  if (state.version !== 1 || !state.inbox || !state.outbox || !state.session) { await persistence.close?.(); reject('STORAGE') }
  const transact = fn => {
    const task = tail.then(async () => {
      if (closed) reject('CLOSED')
      const next = structuredClone(state)
      const result = await fn(next)
      try { await persistence.write(next) } catch { reject('STORAGE') }
      state = next
      return structuredClone(result)
    })
    tail = task.catch(() => {})
    return task
  }
  function prune(next) {
    // Keep dedup for at least 24h; replay retention upstream is not guaranteed.
    for (const [key, row] of Object.entries(next.inbox)) if (row.retainUntil < clock() && !['pending', 'processing'].includes(row.state)) delete next.inbox[key]
    for (const [key, row] of Object.entries(next.outbox)) if (row.retainUntil < clock()) delete next.outbox[key]
  }
  try { await transact(next => {
    for (const row of Object.values(next.inbox)) if (row.state === 'processing') { row.state = 'interrupted'; row.errorCode = 'INTERRUPTED' }
    for (const row of Object.values(next.outbox)) if (row.state === 'sending') row.state = 'unknown'
    prune(next)
    return null
  }) } catch (error) { await persistence.close?.(); throw error }
  return {
    transact,
    read: () => structuredClone(state),
    async cursor(seq, sessionId, botId) {
      return transact(next => {
        if (seq !== undefined && seq !== null && (!Number.isSafeInteger(seq) || seq < 0)) reject('GATEWAY_PROTOCOL')
        if (seq !== undefined) next.session.seq = sessionId !== undefined || seq === null ? seq : Math.max(next.session.seq ?? 0, seq)
        if (sessionId !== undefined) next.session.id = sessionId
        if (botId !== undefined) next.session.botId = botId
        return next.session
      })
    },
    accept(normalized, seq) {
      return transact(next => {
        prune(next)
        if (!Number.isSafeInteger(seq) || seq < 0) reject('GATEWAY_PROTOCOL')
        if (next.inbox[normalized.key]) { next.session.seq = Math.max(next.session.seq ?? 0, seq); return { duplicate: true, key: normalized.key } }
        if (Object.keys(next.inbox).length >= maxInbox) reject('INBOX_FULL')
        next.inbox[normalized.key] = { ...normalized, state: 'pending', acceptedAt: clock(), retainUntil: clock() + 86_400_000, sends: 0 }
        next.session.seq = Math.max(next.session.seq ?? 0, seq)
        return { duplicate: false, key: normalized.key }
      })
    },
    claim(key) { return transact(next => { const row = next.inbox[key]; if (!row || row.state !== 'pending') return null; row.state = 'processing'; return row }) },
    finish(key, result = {}) {
      return transact(next => {
        const row = next.inbox[key]
        if (row) { row.state = result.errorCode ? 'failed' : 'done'; row.errorCode = result.errorCode ?? null; row.event.parts = [] }
        return null
      })
    },
    reserveSend(event, { deliveryKey, fingerprint, elevatedGroup = false, privateTarget = null, privateAuthorGrant = null }) {
      if (typeof deliveryKey !== 'string' || !deliveryKey || deliveryKey.length > 200) reject('INVALID_INPUT')
      return transact(next => {
        prune(next)
        const row = next.inbox[event.rawRef], key = digest([event.rawRef, deliveryKey])
        if (!row || row.event.channel !== event.channel) reject('INVALID_INPUT')
        if (['scene', 'conversationId', 'actorId', 'messageId', 'replyDeadline'].some(field => row.event[field] !== event[field])) reject('INVALID_INPUT')
        const prior = next.outbox[key]
        if (prior) { if (prior.fingerprint !== fingerprint) reject('INVALID_INPUT'); return prior }
        if (row.event.replyDeadline <= clock()) reject('DEADLINE')
        const policy = REPLY_POLICY[row.event.scene]
        const cap = row.event.scene === 'group' && elevatedGroup ? policy.elevatedSends : policy.sends
        const siblings = Object.values(next.inbox).filter(item => item.event.channel === row.event.channel && item.event.scene === row.event.scene
          && item.event.conversationId === row.event.conversationId && item.reply.msgId === row.reply.msgId)
        const used = siblings.reduce((total, item) => total + item.sends, 0)
        if (used >= cap) reject('BUDGET')
        // A group member_openid is never inferred to be a C2C user_openid.
        if (privateTarget && (row.event.scene !== 'group' || privateAuthorGrant?.sourceActorId !== row.event.actorId
          || privateAuthorGrant?.c2cOpenid !== privateTarget || privateAuthorGrant?.friendConfirmed !== true)) reject('PERMISSION')
        if (Object.keys(next.outbox).length >= maxOutbox) reject('INBOX_FULL')
        row.sends++
        const send = { key, inboundKey: event.rawRef, fingerprint, seq: used + 1, state: 'reserved', retainUntil: row.retainUntil,
          reply: row.reply, event: { ...row.event, parts: [] }, privateTarget, receipt: null }
        next.outbox[key] = send
        return send
      })
    },
    updateSend(key, stateValue, receipt = null) {
      return transact(next => { const row = next.outbox[key]; if (!row) reject('INVALID_INPUT'); row.state = stateValue; row.receipt = receipt; return row })
    },
    async close() { if (closed) return; await tail; closed = true; await persistence.close?.() },
  }
}

/** Uses the existing safe filesystem authority, never a second credential vault. */
export async function privatePersistence({ dataDir, instanceId, secrets, protect = protectDirectory }) {
  if (!secrets?.withStateKey) reject('NOT_READY')
  const directory = await protect(path.join(dataDir, 'connector-state', digest(instanceId)))
  const unlock = await managerLock(directory)
  const file = await boundary(directory, 'qq-state.json')
  const aad = Buffer.from(`ofm.local-hub.qq.state.v1:${instanceId}`)
  async function withKey(fn) {
    let leased = false
    try {
      return await secrets.withStateKey(instanceId, async key => {
        if (!(key instanceof Uint8Array) || key.byteLength !== 32) reject('STORAGE_LOCKED')
        leased = true
        return fn(key)
      })
    } catch (error) {
      if (error?.code === 'STORAGE_LOCKED' || error?.code === 'STORAGE' || error?.code === 'INBOX_FULL') throw error
      reject(leased ? 'STORAGE' : 'STORAGE_LOCKED')
    }
  }
  return {
    async read() {
      if (!await plain(file, { missing: true })) return null
      if ((await fs.stat(file)).size > 16 * 1024 * 1024) reject('STORAGE')
      return withKey(key => {
        try {
          // File read stays inside the key lease; decryption is authenticated before JSON parsing.
          return fs.readFile(file, 'utf8').then(text => {
            const envelope = JSON.parse(text)
            if (envelope.v !== 1) reject('STORAGE')
            const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'))
            decipher.setAAD(aad); decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'))
            return JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.body, 'base64')), decipher.final()]).toString('utf8'))
          })
        } catch { reject('STORAGE') }
      })
    },
    async write(value) {
      const envelope = await withKey(key => {
        const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv)
        cipher.setAAD(aad)
        const bytes = Buffer.from(JSON.stringify(value))
        if (bytes.length > 16 * 1024 * 1024) reject('INBOX_FULL')
        const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()])
        bytes.fill(0)
        return { v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), body: encrypted.toString('base64') }
      })
      await writeAtomic(directory, 'qq-state.json', envelope)
    },
    close: unlock,
  }
}
