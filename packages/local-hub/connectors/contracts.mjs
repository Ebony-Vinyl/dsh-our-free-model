/** IM contracts; independent of standalone AI-provider account channels. */
export const SCENES = Object.freeze(['c2c', 'group', 'guild-channel', 'guild-dm'])
// QQ documentation captured 2026-12-12; group window changed 2026-11-17.
export const REPLY_POLICY = Object.freeze({
  c2c: Object.freeze({ windowMs: 3_600_000, sends: 4 }),
  group: Object.freeze({ windowMs: 3_600_000, sends: 5, elevatedSends: 50 }),
  'guild-channel': Object.freeze({ windowMs: 300_000, sends: 5 }),
  'guild-dm': Object.freeze({ windowMs: 300_000, sends: 2 }),
})
export const ERROR_REASONS = Object.freeze({
  INVALID_INPUT: 'Invalid connector configuration or message.',
  NOT_READY: 'Required credential, model or network capability is unavailable.',
  CLOSED: 'The channel is stopped.',
  AUTH_INVALID: 'AppID or AppSecret does not match. Update it in the bot console.',
  BOT_UNAVAILABLE: 'The bot is absent or its status is abnormal. Check the bot console.',
  AUTH_FAILED: 'QQ authentication failed. Check the credentials and bot status.',
  RATE_LIMITED: 'QQ is throttling this action. Retries remain within the reply deadline.',
  PERMISSION: 'This bot or conversation does not permit the requested action.',
  REJECTED: 'QQ rejected this action; delivery has not been confirmed.',
  AUDIT_PENDING: 'QQ is reviewing this message; delivery is not confirmed.',
  DEADLINE: 'QQ 本次回复时限或次数已用尽，请发送一条新消息。',
  BUDGET: 'QQ 本次回复时限或次数已用尽，请发送一条新消息。',
  DELIVERY_UNKNOWN: 'The send outcome is unknown. No new sequence will be allocated automatically.',
  TRANSPORT: 'QQ transport is unavailable.',
  SESSION_LIMIT: 'QQ session-start budget is exhausted. Wait for its reset.',
  SHARD_UNSUPPORTED: 'This bot requires multiple shards; desktop single-shard mode cannot start it.',
  GATEWAY_PROTOCOL: 'QQ gateway returned an unsupported or malformed message.',
  INBOX_FULL: 'The durable inbox is full. New events were not acknowledged.',
  STORAGE: 'Private connector state could not be committed.',
  STORAGE_LOCKED: 'The connector state key is locked or unavailable.',
  UNPAIRED: 'Generate a pairing code in Local Studio and ask the owner to approve this conversation.',
  PAIRING_INVALID: 'The pairing request is wrong, expired, used or belongs to another conversation.',
  QUOTA: 'The conversation or channel has reached its daily request allowance.',
  BUSY: 'This conversation is busy or the channel queue is full.',
  MODEL_UNAVAILABLE: 'The selected local model is unavailable.',
  MODEL_TOOLS: 'The model attempted an unsupported tool action. IM has no tool executor.',
  MEDIA_UNAVAILABLE: 'A local vision, speech or media component is unavailable.',
  MEDIA_SIZE: 'Media exceeds the configured byte, pixel or duration limit.',
  MEDIA_FORMAT: 'Media is malformed or uses an unsupported format.',
  MEDIA_HOST: 'The media host or address is not approved.',
  MEDIA_QUOTA: 'The temporary media allowance is full.',
  UNSUPPORTED: 'This transport or scene capability is not enabled.',
  STREAM_PREFIX: 'QQ refused to change an already delivered stream prefix (40007).',
  CANCELLED: 'The channel action was cancelled.',
  INTERRUPTED: 'Work was interrupted. Send a new message to retry safely.',
})
export class ConnectorError extends Error {
  constructor(code, { retryAfterMs = 0, platformCode = null, status = 0 } = {}) {
    super(ERROR_REASONS[code] ?? ERROR_REASONS.REJECTED)
    this.name = 'ConnectorError'
    this.code = Object.hasOwn(ERROR_REASONS, code) ? code : 'REJECTED'
    this.retryAfterMs = retryAfterMs
    this.platformCode = platformCode
    this.status = status
  }
}
export function reject(code, detail) { throw new ConnectorError(code, detail) }
export const idString = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f]/u.test(value)
export const hashableChat = event => JSON.stringify([event.channel, event.scene, event.conversationId, event.actorId])
export const sessionKey = event => JSON.stringify([event.channel, event.scene, event.conversationId, event.threadId ?? '', event.actorId])
export function validateInbound(event) {
  if (!event || !SCENES.includes(event.scene) || !['channel', 'conversationId', 'actorId', 'messageId', 'rawRef'].every(key => idString(event[key]))
    || !Array.isArray(event.parts) || event.parts.length > 32 || !Number.isFinite(event.replyDeadline)) reject('INVALID_INPUT')
  return event
}
/**
 * @typedef {object} Channel
 * @property {string} id
 * @property {(config:object,options?:{signal?:AbortSignal})=>Promise<object>} start
 * @property {(reason?:string)=>Promise<void>} stop
 * @property {()=>object} status Public DTO, never a token/socket/raw callback.
 * @property {(inbound:InboundEvent,outbound:OutboundMessage,options?:object)=>Promise<object>} send
 * @property {()=>Promise<void>} close
 * @typedef {{channel:string,scene:string,conversationId:string,actorId:string,messageId:string,parts:object[],replyDeadline:number,rawRef:string}} InboundEvent
 * @typedef {{type:'text'|'markdown'|'image'|'voice'|'file',text?:string,bytes?:Uint8Array,mime?:string,deliveryKey:string}} OutboundMessage
 * @typedef {{withCredential:(ref:string,fn:Function)=>Promise<unknown>,withStateKey:(id:string,fn:Function)=>Promise<unknown>,remove?:(ref:string)=>Promise<void>}} SecretsPort
 * @typedef {{chat:(request:object)=>AsyncIterable<object>|Promise<AsyncIterable<object>>,reset?:(sessionId:string)=>Promise<void>}} ModelPort
 * Leases are injected: adapters never discover credentials or the OS keychain.
 */
export function validateChannel(channel) {
  if (!channel || !idString(channel.id) || ['start', 'stop', 'status', 'send', 'close'].some(key => typeof channel[key] !== 'function')) reject('INVALID_INPUT')
  return channel
}
