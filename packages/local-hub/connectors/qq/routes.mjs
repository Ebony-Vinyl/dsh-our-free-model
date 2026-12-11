import { LocalHubError } from '../../contracts.mjs'
import { ConnectorError, reject } from '../contracts.mjs'

export const QQ_START_KEYS = Object.freeze(['credentialRef', 'defaultModelId', 'approvedModelIds', 'voiceProfileIds', 'allowOpenids', 'allowGroupOpenids', 'allowGroupMembers', 'groupAllMessages', 'guildDm', 'streaming', 'elevatedGroupReplies', 'mediaHosts', 'uploadHosts', 'quotas'])
function mapError(error) {
  if (error instanceof LocalHubError) throw error
  const code = error instanceof ConnectorError ? error.code : 'NOT_READY'
  if (['AUTH_INVALID', 'BOT_UNAVAILABLE', 'PERMISSION', 'UNPAIRED'].includes(code)) throw new LocalHubError('LH_FORBIDDEN', 403)
  if (['QUOTA', 'RATE_LIMITED', 'BUSY'].includes(code)) throw new LocalHubError('LH_RATE_LIMITED', 429)
  if (['INVALID_INPUT', 'PAIRING_INVALID'].includes(code)) throw new LocalHubError('LH_INVALID_INPUT', 400)
  if (code === 'UNSUPPORTED') throw new LocalHubError('LH_NOT_SUPPORTED', 400)
  if (code === 'CLOSED') throw new LocalHubError('LH_CLOSED', 503)
  throw new LocalHubError('LH_NOT_READY', 503)
}
export function qqRoutes(ctx, channel) {
  const wrap = fn => async args => { try { return await fn(args) } catch (error) { return mapError(error) } }
  const route = (method, suffix, bodyKeys, handle) => ({ method, path: `/connectors/qq/${suffix}`, ...(bodyKeys ? { bodyKeys } : {}), handle: wrap(handle) })
  const run = (kind, handler) => {
    if (!ctx.jobs?.run) reject('NOT_READY')
    return { job: ctx.jobs.run({ kind, phase: 'connecting' }, async job => {
      try { return await handler(job.signal) } catch (error) { return mapError(error) }
    }) }
  }
  return [
    route('GET', 'status', null, () => ({ channel: channel.status(), observed: channel.observed() })),
    route('POST', 'start', [...QQ_START_KEYS], ({ body }) => run('connectors.qq.start', signal => channel.start(body, { signal }))),
    route('POST', 'stop', [], () => run('connectors.qq.stop', () => channel.stop().then(() => ({ channel: channel.status() })))),
    route('POST', 'test-message', ['inboundRef', 'text'], ({ body }) => {
      if (typeof body.inboundRef !== 'string' || typeof body.text !== 'string' || !body.text || body.text.length > 1000) reject('INVALID_INPUT')
      return run('connectors.qq.test', signal => channel.testMessage(body.inboundRef, body.text, signal))
    }),
    route('POST', 'pairing-code', ['inboundRef'], ({ body }) => channel.pairingIssue(body.inboundRef)),
    route('POST', 'pairing-approve', ['approvalId'], ({ body }) => channel.pairingApprove(body.approvalId)),
    route('POST', 'pairing-revoke', ['approvalId'], ({ body }) => channel.pairingRevoke(body.approvalId)),
    route('POST', 'logout', [], () => run('connectors.qq.logout', () => channel.logout())),
  ]
}
