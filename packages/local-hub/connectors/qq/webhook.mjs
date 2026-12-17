/** Unmounted optional verifier. The desktop adapter uses outbound WebSocket. */
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { ConnectorError, reject } from '../contracts.mjs'
import { digest } from './util.mjs'

function keyPair(secret) {
  if (typeof secret !== 'string' || !secret || Buffer.byteLength(secret) > 4096) reject('AUTH_INVALID')
  const source = Buffer.from(secret), seed = Buffer.alloc(32)
  for (let i = 0; i < 32; i++) seed[i] = source[i % source.length]
  // RFC8410 PKCS8 Ed25519 seed wrapper, not executable data.
  const prefix = Buffer.from([0x30, 0x2e, 0x02, 0x01, 0, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20])
  const privateKey = createPrivateKey({ key: Buffer.concat([prefix, seed]), format: 'der', type: 'pkcs8' })
  seed.fill(0); source.fill(0)
  return { privateKey, publicKey: createPublicKey(privateKey) }
}
/** Timestamp replay policy is OFM's 5-minute bound, not a Tencent quota. */
export function createWebhookVerifier({ appId, secret, accept, replayStore, clock = Date.now, maxBodyBytes = 256 * 1024 }) {
  if (!accept || !replayStore?.has || !replayStore?.put) reject('NOT_READY')
  const keys = keyPair(secret)
  return async function handle({ method, path, rawBody, headers }) {
    if (method !== 'POST' || path !== '/qq-callback' || !(rawBody instanceof Uint8Array) || rawBody.byteLength > maxBodyBytes) reject('PERMISSION')
    const timestamp = headers['x-signature-timestamp'], signature = headers['x-signature-ed25519']
    let parsed
    // Challenge path is bounded and cannot dispatch an ordinary event.
    try { parsed = JSON.parse(Buffer.from(rawBody).toString('utf8')) } catch { reject('GATEWAY_PROTOCOL') }
    if (parsed.op === 13) {
      if (parsed.appid !== appId || typeof parsed.d?.plain_token !== 'string' || parsed.d.plain_token.length > 512
        || typeof parsed.d?.event_ts !== 'string' || !/^\d{1,13}$/.test(parsed.d.event_ts)) reject('PERMISSION')
      return { plain_token: parsed.d.plain_token, signature: sign(null, Buffer.from(parsed.d.event_ts + parsed.d.plain_token), keys.privateKey).toString('hex') }
    }
    if (typeof timestamp !== 'string' || !/^\d{10}$/.test(timestamp) || typeof signature !== 'string' || !/^[a-fA-F0-9]{128}$/.test(signature)
      || Math.abs(clock() - Number(timestamp) * 1000) > 300_000 || parsed.appid !== appId || parsed.op !== 0) reject('PERMISSION')
    if (!verify(null, Buffer.concat([Buffer.from(timestamp), Buffer.from(rawBody)]), keys.publicKey, Buffer.from(signature, 'hex'))) reject('PERMISSION')
    const replayKey = digest([timestamp, signature])
    if (await replayStore.has(replayKey)) return { op: 12, d: 0 }
    try {
      // accept is the durable inbox transaction; never fire-and-forget inference here.
      await accept(parsed)
      await replayStore.put(replayKey, clock() + 300_000)
      return { op: 12, d: 0 }
    } catch (error) {
      if (error instanceof ConnectorError && error.code === 'PERMISSION') throw error
      return { op: 12, d: 1 }
    }
  }
}
