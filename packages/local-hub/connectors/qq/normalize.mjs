import { REPLY_POLICY, idString, validateInbound, reject } from '../contracts.mjs'
import { digest } from './util.mjs'

const SCENE = Object.freeze({ C2C_MESSAGE_CREATE: 'c2c', GROUP_AT_MESSAGE_CREATE: 'group', GROUP_MESSAGE_CREATE: 'group', AT_MESSAGE_CREATE: 'guild-channel', DIRECT_MESSAGE_CREATE: 'guild-dm' })
export const MINIMAL_INTENTS = (1 << 25) | (1 << 30)
export const DIRECT_MESSAGE_INTENT = 1 << 12
export function mentionParts(content, botId) {
  const parts = [], pattern = /<@!?([^>\s]+)>|<qqbot-at-user\s+id="([^"\s]+)"\s*\/>/g
  let previous = 0, self = false
  for (const match of content.matchAll(pattern)) {
    if (match.index > previous) parts.push({ type: 'text', text: content.slice(previous, match.index) })
    const actorId = match[1] ?? match[2]
    if (botId && actorId === botId) self = true
    else parts.push({ type: 'mention', actorId })
    previous = match.index + match[0].length
  }
  if (previous < content.length) parts.push({ type: 'text', text: content.slice(previous) })
  return { parts, mentionsSelf: self }
}
export function normalizeDispatch(frame, { instanceId, botId, clock = Date.now, groupAllMessages = false, guildDm = false } = {}) {
  const scene = SCENE[frame.t], data = frame.d
  if (!scene || !data || typeof data !== 'object') return null
  if (frame.t === 'GROUP_MESSAGE_CREATE' && !groupAllMessages) return null
  if (scene === 'guild-dm' && !guildDm) return null
  const actorId = scene === 'c2c' ? data.author?.user_openid : scene === 'group' ? data.author?.member_openid : data.author?.id
  const conversationId = scene === 'c2c' ? actorId : scene === 'group' ? data.group_openid : scene === 'guild-dm' ? data.guild_id : data.channel_id
  if (![instanceId, data.id, actorId, conversationId].every(idString)) reject('GATEWAY_PROTOCOL')
  if (data.author?.bot || actorId === botId) return null
  if ((data.content?.length ?? 0) > 16000 || (data.attachments?.length ?? 0) > 8) reject('GATEWAY_PROTOCOL')
  const parsed = mentionParts(typeof data.content === 'string' ? data.content : '', botId)
  const parts = parsed.parts
  for (const item of data.attachments ?? []) {
    const mime = typeof item.content_type === 'string' ? item.content_type.toLowerCase() : ''
    const url = item.voice_wav_url || item.url
    if (typeof url !== 'string' || url.length > 8192) continue
    const type = item.voice_wav_url || mime.startsWith('audio/') ? 'voice' : mime.startsWith('image/') ? 'image' : 'file'
    parts.push({ type, url, mime: item.voice_wav_url ? 'audio/wav' : mime, size: item.size ?? null,
      ...(typeof item.asr_refer_text === 'string' ? { referenceTranscript: item.asr_refer_text.slice(0, 2000) } : {}),
      ...(item.width ? { width: item.width, height: item.height } : {}),
    })
  }
  if (data.message_reference?.message_id && idString(data.message_reference.message_id)) parts.push({ type: 'reference', messageRef: data.message_reference.message_id })
  // Nested cards are untrusted data. Never follow URLs or recursively execute them.
  const at = data.timestamp === undefined ? clock() : Date.parse(data.timestamp)
  if (!Number.isFinite(at) || at > clock() + 60_000) reject('GATEWAY_PROTOCOL')
  const msgIdx = data.message_scene?.ext?.msg_idx ?? data.msg_seq ?? ''
  if (!['string', 'number'].includes(typeof msgIdx) || String(msgIdx).length > 100) reject('GATEWAY_PROTOCOL')
  const key = digest([instanceId, scene, conversationId, data.id, String(msgIdx)])
  const event = validateInbound({ channel: instanceId, scene, conversationId, actorId, messageId: data.id,
    parts, replyDeadline: at + REPLY_POLICY[scene].windowMs, rawRef: key,
    // Explicit other-bot mentions must not be treated as this bot's mention.
    // Some official payloads omit the own-mention token from an AT event entirely.
    mentionsSelf: parsed.mentionsSelf || (['GROUP_AT_MESSAGE_CREATE', 'AT_MESSAGE_CREATE'].includes(frame.t) && !parts.some(part => part.type === 'mention')),
    ...(data.guild_id ? { guildId: String(data.guild_id) } : {}),
    ...(data.message_reference?.message_id ? { threadId: String(data.message_reference.message_id) } : {}),
  })
  return { key, event, reply: { msgId: data.id, eventId: typeof frame.id === 'string' ? frame.id : null, msgIdx: String(msgIdx) } }
}
