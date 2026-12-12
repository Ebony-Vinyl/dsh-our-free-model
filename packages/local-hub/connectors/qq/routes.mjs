import { LocalHubError, assertKeys } from '../../contracts.mjs'
import { ConnectorError, reject } from '../contracts.mjs'
import { QQ_CREDENTIAL_BODY_LIMIT, QQ_CREDENTIAL_KEY, QQ_CREDENTIAL_KEYS } from './credentials.mjs'

export const QQ_START_KEYS = Object.freeze(['credentialRef', 'defaultModelId', 'approvedModelIds', 'voiceProfileIds', 'allowOpenids', 'allowGroupOpenids', 'allowGroupMembers', 'groupAllMessages', 'guildDm', 'streaming', 'elevatedGroupOpenids', 'mediaHosts', 'uploadHosts', 'quotas'])
export const QQ_CONNECT_KEYS = Object.freeze(QQ_START_KEYS.filter(key => key !== 'credentialRef'))
function mapError(error) {
  if (error instanceof LocalHubError) throw error
  const code = error instanceof ConnectorError ? error.code : 'NOT_READY'
  if (['AUTH_INVALID', 'BOT_UNAVAILABLE', 'PERMISSION', 'UNPAIRED'].includes(code)) throw new LocalHubError('LH_FORBIDDEN', 403)
  if (['QUOTA', 'RATE_LIMITED', 'BUSY'].includes(code)) throw new LocalHubError('LH_RATE_LIMITED', 429)
  if (['INVALID_INPUT', 'PAIRING_INVALID'].includes(code)) throw new LocalHubError('LH_INVALID_INPUT', 400)
  if (code === 'UNSUPPORTED') throw new LocalHubError('LH_NOT_SUPPORTED', 400)
  if (code === 'CLOSED') throw new LocalHubError('LH_CLOSED', 503)
  if (code === 'CANCELLED') throw new LocalHubError('LH_CANCELLED', 400)
  throw new LocalHubError('LH_NOT_READY', 503)
}
export function qqRoutes(ctx, channel, credentials) {
  const clock = ctx.clock ?? Date.now, buckets = new Map()
  let tail = Promise.resolve(), pending = 0, starts = new AbortController()
  const cancelStarts = () => { starts.abort(); starts = new AbortController() }
  function rateLimit(key, limit) {
    const now = clock(), bucket = buckets.get(key)
    if (!bucket || now < bucket.at || now - bucket.at >= 60_000) { buckets.set(key, { at: now, count: 1 }); return }
    if (bucket.count >= limit) throw new LocalHubError('LH_RATE_LIMITED', 429)
    bucket.count++
  }
  // Lifecycle and credential writes share one bounded queue, including job work.
  // A concurrent delete/rotation cannot race a queued connect back into service.
  function exclusive(fn) {
    if (pending >= 8) reject('BUSY')
    pending++
    const task = tail.then(() => { if (ctx.signal?.aborted) reject('CLOSED'); return fn() })
    tail = task.catch(() => {})
    return task.finally(() => { pending-- })
  }
  const wrap = fn => async args => { try { return await fn(args) } catch (error) { return mapError(error) } }
  const route = (method, suffix, bodyKeys, handle, maxBodyBytes) => ({ method, path: `/connectors/qq/${suffix}`, ...(bodyKeys ? { bodyKeys } : {}), ...(maxBodyBytes ? { maxBodyBytes } : {}), handle: wrap(args => {
    if (bodyKeys) assertKeys(args.body, bodyKeys)
    return handle(args)
  }) })
  const run = (kind, handler) => {
    if (!ctx.jobs?.run) reject('NOT_READY')
    return { job: ctx.jobs.run({ kind, phase: 'connecting' }, async job => {
      try { return await exclusive(() => { job.signal?.throwIfAborted(); return handler(job.signal) }) } catch (error) { return mapError(error) }
    }) }
  }
  return [
    route('GET', 'status', null, () => ({ channel: channel.status(), observed: channel.observed() })),
    route('GET', 'credentials', null, () => { rateLimit('credentials.read', 60); return credentials.status() }),
    route('POST', 'credentials', [...QQ_CREDENTIAL_KEYS], async ({ body }) => {
      rateLimit('credentials.write', 5)
      await credentials.validateSave(body)
      cancelStarts()
      return exclusive(() => credentials.save(body, () => channel.logout({ removeCredential: false })))
    }, QQ_CREDENTIAL_BODY_LIMIT),
    route('DELETE', 'credentials', [], () => {
      rateLimit('credentials.write', 5)
      credentials.ready()
      cancelStarts()
      return exclusive(async () => { await channel.logout({ removeCredential: false }); return credentials.delete() })
    }),
    route('POST', 'start', [...QQ_START_KEYS], ({ body }) => {
      const startSignal = starts.signal
      return run('connectors.qq.start', signal => {
        if (startSignal.aborted) reject('CANCELLED')
        return channel.start(body, { signal: AbortSignal.any([signal, startSignal]) })
      })
    }),
    route('POST', 'connect', [...QQ_CONNECT_KEYS], async ({ body }) => {
      rateLimit('connect', 5)
      const startSignal = starts.signal
      await credentials.requireConfigured()
      return run('connectors.qq.connect', async signal => {
        if (startSignal.aborted) reject('CANCELLED')
        await credentials.requireConfigured()
        return channel.start({ ...body, credentialRef: QQ_CREDENTIAL_KEY }, { signal: AbortSignal.any([signal, startSignal]) })
      })
    }),
    route('POST', 'stop', [], () => { cancelStarts(); return run('connectors.qq.stop', () => channel.stop().then(() => ({ channel: channel.status() }))) }),
    route('POST', 'test-message', ['inboundRef', 'text'], ({ body }) => {
      if (typeof body.inboundRef !== 'string' || typeof body.text !== 'string' || !body.text || body.text.length > 1000) reject('INVALID_INPUT')
      return run('connectors.qq.test', signal => channel.testMessage(body.inboundRef, body.text, signal))
    }),
    route('POST', 'pairing-code', ['inboundRef'], ({ body }) => channel.pairingIssue(body.inboundRef)),
    route('POST', 'pairing-approve', ['approvalId'], ({ body }) => channel.pairingApprove(body.approvalId)),
    route('POST', 'pairing-revoke', ['approvalId'], ({ body }) => channel.pairingRevoke(body.approvalId)),
    route('POST', 'logout', [], () => { cancelStarts(); return run('connectors.qq.logout', async () => {
      const result = await channel.logout()
      if (credentials.available()) await credentials.delete()
      return result
    }) }),
  ]
}
