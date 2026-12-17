// Explicit live acceptance: public anonymous Zen account only, no personal store.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createProductionNativeCandidate } from '../../src/plugin-platform/production.mjs'
import { startStandalone } from '../../packages/standalone/service.mjs'

if (process.argv[2] !== '--zen') throw new Error('Pass --zen to authorize one public anonymous inference')
const resumeIndex = process.argv.indexOf('--resume')
const dataDir = resumeIndex >= 0 ? path.resolve(process.argv[resumeIndex + 1] ?? '') : fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-live-zen-'))
if (path.dirname(dataDir) !== path.resolve(os.tmpdir()) || !path.basename(dataDir).startsWith('ofm-live-zen-')) throw new Error('Only this check\'s isolated anonymous store may be resumed')
const report = { mode: 'REAL_ANONYMOUS_UPSTREAM', at: new Date().toISOString(), dataDir, stages: [] }
let service
const stage = value => { report.stages.push(value); console.log(JSON.stringify(value)) }
try {
  const candidate = await createProductionNativeCandidate({ dataDir: path.join(dataDir, 'native-product'), packageIds: ['zen-free'], logger: { info() {} } })
  service = await startStandalone({ dataDir, port: 0, refresh: false, nativeCandidate: candidate, logger: { info() {}, warn(message) { console.log('WARN', message) }, error(message) { console.log('ERROR', message) } } })
  const { forwardKey } = JSON.parse(fs.readFileSync(service.keyFile, 'utf8'))
  const login = await fetch(`${service.url}/api/management/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: service.url }, body: JSON.stringify({ bootstrapToken: new URL(service.managementUrl).hash.slice('#login='.length) }) })
  if (!login.ok) throw new Error('OWNER_SESSION_LOGIN_FAILED')
  const cookie = login.headers.get('set-cookie')?.split(';')[0]
  const headers = { authorization: `Bearer ${forwardKey}`, 'content-type': 'application/json', cookie, origin: service.url }
  const rpc = async (method, params = {}, scope = { packageId: 'zen-free', providerId: 'opencode-zen-free' }) => {
    const response = await fetch(`${service.url}/api/management/native/rpc`, { method: 'POST', headers, body: JSON.stringify({ method, ...scope, params }), signal: AbortSignal.timeout(95000) })
    if (!response.ok) throw Object.assign(new Error('NATIVE_RPC_FAILED'), { code: (await response.json()).error, status: response.status })
    return response.json()
  }
  const view = await rpc('channels.list', {}, {})
  stage({ stage: 'installed', channels: view.channels.map(row => ({ id: row.providerId, auth: row.authMethods.map(auth => ({ id: auth.method.id, available: auth.available })) })) })
  const existing = view.channels[0].accounts.find(row => row.enabled && row.state === 'ready')
  const auth = existing ? { accountRef: existing.accountRef, state: 'completed' } : await rpc('auth.begin', { methodId: 'public', input: {} })
  stage({ stage: existing ? 'persisted-anonymous-account' : 'anonymous-login', state: auth.state })
  const models = await rpc('models.list', { accountRef: auth.accountRef })
  stage({ stage: 'live-models', count: models.length, models: models.map(({ id, upstreamId, wire }) => ({ id, upstreamId, wire })) })
  if (!models.length) throw Object.assign(new Error('LIVE_CATALOG_EMPTY'), { code: 'LIVE_CATALOG_EMPTY' })
  const model = models.find(row => /mimo|minimax/i.test(row.id)) ?? models[0]
  const modelId = `subscription:native:zen-free:opencode-zen-free:${encodeURIComponent(model.id)}`
  const response = await fetch(`${service.url}/v1/chat/completions`, { method: 'POST', headers, body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'Reply with exactly OFM_OK.' }], max_tokens: 32, stream: false }), signal: AbortSignal.timeout(95000) })
  const result = await response.json()
  if (!response.ok || result.error) throw Object.assign(new Error('LIVE_GENERATION_FAILED'), { code: result.error?.code ?? 'LIVE_GENERATION_FAILED', status: response.status })
  stage({ stage: 'real-gateway-generation', model: model.id, output: result.choices?.[0]?.message?.content, finishReason: result.choices?.[0]?.finish_reason, usage: result.usage })
  report.result = 'PASS'
} catch (error) { report.result = 'FAIL'; stage({ stage: 'failure', code: error.code ?? error.message, status: error.status }); process.exitCode = 1 }
finally {
  await service?.close()
  const directory = path.resolve('.verify/ofm-market-01/live-zen-20261128')
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(path.join(directory, `result-${Date.now()}.json`), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
}
