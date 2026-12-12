import { ConnectorError, idString, reject } from '../contracts.mjs'
import { boundedRetry } from './api.mjs'
import { digest } from './util.mjs'

export const escapeControl = text => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/@/g, '@\u200b')
export const escapeMarkdown = text => escapeControl(text).replace(/([\\`*_{}\[\]()#+.!|~-])/g, '\\$1')
export function sceneRoute(event, suffix = 'messages', privateTarget = null) {
  const target = encodeURIComponent(privateTarget ?? event.conversationId)
  if (privateTarget || event.scene === 'c2c') return `/v2/users/${target}/${suffix}`
  if (event.scene === 'group') return `/v2/groups/${target}/${suffix}`
  if (suffix !== 'messages') reject('UNSUPPORTED')
  if (event.scene === 'guild-channel') return `/channels/${target}/messages`
  if (event.scene === 'guild-dm') return `/dms/${target}/messages`
  reject('INVALID_INPUT')
}
function receipt(result, seq) {
  if (result.message_audit?.audit_id || result.data?.message_audit?.audit_id) return { state: 'audit-pending', seq }
  if (!idString(result.id)) reject('DELIVERY_UNKNOWN')
  // HTTP acceptance is not a delivered/read/played receipt.
  return { state: 'accepted', messageId: result.id, seq }
}
export function createSender({ api, journal, limiter, media, clock = Date.now, timers, allowed = () => true, onDegraded = () => {} }) {
  const flights = new Map()
  async function post(event, body, { signal, suffix = 'messages', privateTarget = null }) {
    if (!allowed(event)) reject('PERMISSION')
    if (event.replyDeadline <= clock()) reject('DEADLINE')
    await limiter.acquire({ scene: event.scene, target: privateTarget ?? event.conversationId, endpoint: suffix, deadline: event.replyDeadline, signal })
    return boundedRetry(() => {
      if (!allowed(event)) reject('PERMISSION')
      return api.request('POST', sceneRoute(event, suffix, privateTarget), body, { signal })
    }, { clock, timers, signal, deadline: event.replyDeadline, onRetry: onDegraded })
  }
  async function send(event, message, { signal, retryUnknown = false, elevatedGroup = false, privateTarget = null, privateAuthorGrant = null, useEventId = false } = {}) {
    if (!allowed(event)) reject('PERMISSION')
    if (!['text', 'markdown', 'image', 'voice', 'video', 'file'].includes(message.type)) reject('INVALID_INPUT')
    if (message.type === 'text' || message.type === 'markdown') {
      if (typeof message.text !== 'string' || !message.text || message.text.length > 16000) reject('INVALID_INPUT')
    } else media?.validate?.(message)
    const fingerprint = digest([message.type, message.text ?? '', message.bytes ? digest(Buffer.from(message.bytes)) : '', message.mime ?? '', privateTarget, useEventId])
    const row = await journal.reserveSend(event, { deliveryKey: message.deliveryKey, fingerprint, elevatedGroup, privateTarget, privateAuthorGrant })
    if (['accepted', 'audit-pending'].includes(row.state)) return row.receipt
    if (row.state === 'failed') reject('REJECTED')
    if (row.state === 'sending' && !flights.has(row.key)) reject('DELIVERY_UNKNOWN')
    if (row.state === 'unknown' && !retryUnknown) reject('DELIVERY_UNKNOWN')
    if (flights.has(row.key)) return flights.get(row.key)
    const operation = (async () => {
      try {
        let body
        const reply = useEventId && row.reply.eventId ? { event_id: row.reply.eventId } : { msg_id: row.reply.msgId }
        if (['text', 'markdown'].includes(message.type)) body = message.type === 'text' ? { content: escapeControl(message.text), ...(event.scene.startsWith('guild') ? {} : { msg_type: 0 }) }
          : { markdown: { content: escapeMarkdown(message.text) }, ...(event.scene.startsWith('guild') ? {} : { msg_type: 2 }) }
        else {
          if (!media || event.scene.startsWith('guild')) reject('UNSUPPORTED')
          const upload = await media.upload(event, message, { signal })
          body = { msg_type: 7, media: { file_info: upload.file_info } }
        }
        if (!allowed(event)) reject('PERMISSION')
        await journal.updateSend(row.key, 'sending')
        const result = await post(event, { ...body, ...reply, msg_seq: row.seq }, { signal, privateTarget })
        const value = receipt(result, row.seq)
        await journal.updateSend(row.key, value.state, value)
        return value
      } catch (error) {
        const unknown = ['TRANSPORT', 'DELIVERY_UNKNOWN', 'CANCELLED'].includes(error.code) || signal?.aborted
        await journal.updateSend(row.key, unknown ? 'unknown' : 'failed').catch(() => {})
        onDegraded(error)
        if (unknown) throw new ConnectorError('DELIVERY_UNKNOWN')
        throw error
      }
    })().finally(() => flights.delete(row.key))
    flights.set(row.key, operation)
    return operation
  }
  /** Experimental C2C stream; all frames share a durable msg_seq, only index advances. */
  async function stream(event, chunks, { deliveryKey, signal, format = 'text', mode = 'append' } = {}) {
    if (event.scene !== 'c2c' || !['append', 'replace'].includes(mode) || !['text', 'markdown'].includes(format)) reject('UNSUPPORTED')
    const row = await journal.reserveSend(event, { deliveryKey, fingerprint: digest(['stream', format, mode]) })
    if (row.state !== 'reserved') { if (row.state === 'accepted') return row.receipt; reject('DELIVERY_UNKNOWN') }
    let index = 0, streamId = null, total = 0, previous = ''
    try {
      await journal.updateSend(row.key, 'sending')
      for await (const text of chunks) {
        if (typeof text !== 'string') reject('INVALID_INPUT')
        total = mode === 'replace' ? text.length : total + text.length
        if (total > 16000 || index >= 100) reject('MEDIA_SIZE')
        const safe = format === 'markdown' ? escapeMarkdown(text) : escapeControl(text)
        if (mode === 'replace' && !safe.startsWith(previous)) reject('STREAM_PREFIX')
        const result = await post(event, { input_mode: mode, input_state: 1, index, content_type: format, content_raw: safe,
          msg_id: row.reply.msgId, msg_seq: row.seq, ...(streamId ? { stream_msg_id: streamId } : {}) }, { signal, suffix: 'stream_messages' })
        if (!idString(result.id)) reject('DELIVERY_UNKNOWN')
        streamId = result.id; index++; if (mode === 'replace') previous = safe
      }
      if (!streamId) reject('INVALID_INPUT')
      const result = await post(event, { input_mode: mode, input_state: 10, index, content_type: format, content_raw: mode === 'replace' ? previous : '',
        msg_id: row.reply.msgId, msg_seq: row.seq, stream_msg_id: streamId }, { signal, suffix: 'stream_messages' })
      const value = receipt(result, row.seq)
      await journal.updateSend(row.key, value.state, value)
      return value
    } catch (error) {
      await journal.updateSend(row.key, 'unknown').catch(() => {})
      onDegraded(error)
      throw error
    }
  }
  return { send, stream }
}
