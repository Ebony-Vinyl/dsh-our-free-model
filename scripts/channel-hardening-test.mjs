import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { registerChannelPackTsHooks } from './lib/channel-pack-ts-hooks.mjs'
import { classifyHttp } from '../src/accounts/providers/raccoon/product.js'
import { startSuspended } from '../src/accounts/providers/zcode/upstream-error.js'
import { currentCliAgent, injectOfficialPrompt, CLIENT_UA } from '../src/o2a.js'
import { classifyFailure } from '../src/http.js'

const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'ofm-test-'))
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }))
process.env.DSH_CHANNEL_PACK_STATE_DIR = root
globalThis.fetch = async () => assert.fail('unexpected network')
registerChannelPackTsHooks({ llmStub: `export * from __KERNEL__
export class LlmError extends Error {
  constructor(message, code, failure) { super(message); this.code = code; this.failure = failure }
}` })
const load = name => import('../vendor/channel-pack/src/' + name + '.ts')
const consume = async it => { for await (const _ of it) {} }
const credential = { access_token: 'fixture', refresh_token: 'renew', uid: 'test' }
const options = { messages: [{ role: 'user', content: 'hi' }], model: 'example' }
const response = (status, data, attempt) => Response.json(data, { status,
  headers: attempt === 4 ? { 'retry-after': '7200' } : {} })
const success = () => new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')

const lobster = await load('lobsterai-errors')
for (const status of [200, 402, 403]) {
  const kind = lobster.classifyLobsteraiError(status, '账号已停止提供服务')
  assert.equal(kind, 'banned')
  assert.equal(lobster.shouldRotateLobsteraiAccount(kind), false)
}
assert.notEqual(lobster.classifyLobsteraiStreamError('暂时不可用'), 'banned')

const { protectedRefresh, startDelay, clearStart, configurePrivateOperations } = await load('private-operations')
let count = 0
await protectedRefresh('one', async () => {
  await assert.rejects(protectedRefresh('one', async () => { count++ }), /锁/)
  const contender = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e',
    "import {protectedRefresh} from './vendor/channel-pack/src/private-operations.ts'; await protectedRefresh('one',async()=>process.exit(1)).catch(()=>process.exit(0))"])
  assert.equal(contender.status, 0)
  await protectedRefresh('two', async () => { count++ })
})
assert.equal(count, 1)
const link = join(root, 'link')
fs.symlinkSync(root, link, 'dir')
process.env.DSH_CHANNEL_PACK_STATE_DIR = link
await assert.rejects(protectedRefresh('one', async () => { count++ }))
assert.equal(count, 1)
process.env.DSH_CHANNEL_PACK_STATE_DIR = root

const z = await load('zcode-adapter')
const { unavailableStatus } = await import('../src/accounts/providers/zcode/upstream-error.js')
assert.equal(JSON.parse(unavailableStatus).status, 503)
assert.doesNotMatch(unavailableStatus, /balance|billing|credit/i)
const account = { zcode_jwt: 'fixture', user_id: 'first', device_mid: 'example' }
assert.equal(startSuspended(405, '{"code":3012,"msg":"unusual activity"}'), false)
assert.equal(startSuspended(405, '{"logid":"suspended"}'), false)
assert.equal(startSuspended(403, '{"error":{"code":3012,"message":"misuse"}}'), true)
assert.equal(z.isZcodeEmptyAcknowledgment(200, { code: 0, logid: '3007' }), true)
assert.equal(z.isZcodeEmptyAcknowledgment(200, { code: 0, logid: {} }), false)
assert.equal(z.isZcodeEmptyAcknowledgment(200, { code: 0, data: { logid: 1005 } }), false)
for (const fn of [z.isZcodeQuotaExhausted, z.isZcodeConcurrencyLimited, z.isZcodeCaptchaRejected]) {
  assert.equal(fn(429, '{"logid":"3009 3007 1005"}'), false)
}
for (const message of ['Your account is not currently suspended', 'will not be suspended', '账号没有被封禁', 'unsuspended', 'no misuse detected', '账号已解除封禁', '账号已解封', 'Suspension lifted', 'Account restored']) {
  let calls = 0
  const adapter = new z.ZcodeAdapter({ resolveCredential: async () => account,
    fetchImpl: async () => { calls++; return response(405, { code: 3012, message }) } })
  await assert.rejects(consume(adapter.stream({ ...options, model: 'glm-5.3-flash' })))
  assert.equal(calls, 1)
  assert.equal(startDelay(), 0)
  assert.deepEqual(fs.readdirSync(join(root, 'channel-pack', 'operations')), [])
}
let sent = 0
const chat = new z.ZcodeAdapter({ resolveCredential: async () => account,
  fetchImpl: async () => { sent++; return response(405, { code: 3012, message: 'Your account has been suspended. If you believe this is a mistake, contact support.' }) } })
const start = () => consume(chat.stream({ ...options, model: 'glm-5.3-flash' }))
await assert.rejects(start(), e => e.failure?.status === 429 && e.failure.providerRetryAfterMs > 86000000)
assert.ok(startDelay() > 86000000)
const dir = join(root, 'channel-pack', 'operations')
const file = join(dir, fs.readdirSync(dir).find(name => name.endsWith('.pause')))
assert.equal(fs.statSync(file).mode & 0o777, 0o600)
assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file))), ['until'])
const restart = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e',
  "import {startDelay} from './vendor/channel-pack/src/private-operations.ts'; if (!(startDelay()>0)) process.exit(1)"])
assert.equal(restart.status, 0, restart.stderr.toString())
const { ZcodeAuth } = await load('zcode-auth')
const auth = new ZcodeAuth({ provide() {} }, { fetchImpl: async () => { sent++; throw Error() } })
assert.equal((await auth.claimDailyFor(account))[0].kind, 'inactive')
account.user_id = 'second'
await assert.rejects(start(), { code: 'RATE_LIMIT' })
assert.equal(sent, 1)
account.coding_plan_key_zai = 'example'
await assert.rejects(consume(chat.stream({ ...options, model: 'glm-5.3' })))
assert.equal(sent, 2)
assert.equal(startDelay(undefined, Date.now() + 86400001), 0)
clearStart({ ...account, user_id: 'first' })
assert.equal(startDelay(), 0)

const { RACCOON } = await load('raccoon-product')
const { fetchRaccoonOnboardingStatus } = await load('raccoon-credits')
const item = { biz_type: 'reward_grant', event_name: '桌面端登录奖励', points: 9 }
for (const status of [200, 404, 405, 501, 403, 500]) {
  const urls = []
  const result = await fetchRaccoonOnboardingStatus(RACCOON, credential, async url => {
    urls.push(new URL(url))
    return urls.length === 1 ? response(status, { data: { items: [], next_cursor: 'a+b' } })
      : response(200, { data: { items: [item] } })
  })
  assert.equal(urls[0].pathname, '/api/web/points/v2/bills')
  assert.equal(urls[0].search, '?type=income')
  if (status === 200) assert.equal(urls[1].searchParams.get('cursor'), 'a+b')
  else if ([404, 405, 501].includes(status)) assert.match(urls[1].pathname, /v1\/bills/)
  else assert.equal(urls.length, 1)
  assert.equal(result.claimed, urls.length === 2)
}
for (const [status, kind] of [[400, 'quota-exceeded'], [401, 'auth'], [403, 'auth'], [429, 'soft-rate']]) {
  assert.equal(classifyHttp(status, '{"error":{"code":1000007}}'), kind)
}
const { RaccoonAuth } = await load('raccoon-auth')
let writes = 0
const warnings = []
let directoryMessage = 'private'
const raccoonAuth = new RaccoonAuth({ provide() {}, credentials: {
  resolve: async () => ({ value: JSON.stringify(credential) }), set: async () => { writes++ },
}, logger: { warn: line => warnings.push(line) } }, {
  fetcher: async url => url.endsWith('/refresh') ? response(200, { code: 0, data: credential })
    : response(403, { code: 200114, message: directoryMessage }),
})
await assert.rejects(raccoonAuth.refreshAccountCredential('test'))
assert.equal(writes, 0)
for (let i = 0; i < 2; i++) await raccoonAuth.fetchModels(undefined, credential)
assert.equal(warnings.filter(line => line.includes('200114')).length, 1)
assert.ok(!warnings.join('').includes('private'))

const { RaccoonAdapter } = await load('raccoon-adapter')
const circular = { properties: { next: { $ref: '#/$defs/node' } }, $defs: { node: { $ref: '#/$defs/node' } } }
const tools = [{ name: 'empty', description: '', parameters: {} }, { name: 'tree', description: '', parameters: circular }]
let selected = credential
const calls = []
const adapter = new RaccoonAdapter({ resolveCredential: async () => selected,
  fetchRemoteModels: async c => [{ id: c.access_token, name: c.access_token }],
  fetchImpl: async (_, init) => {
    calls.push(JSON.parse(init.body).tools)
    return calls.length === 1 ? response(400, { message: 'contains cyclic $ref' }) : success()
  } })
assert.equal((await adapter.listModels())[0].id, 'fixture')
selected = { ...credential, access_token: 'other-p' }
assert.equal((await adapter.listModels())[0].id, 'other-p')
await consume(adapter.stream({ ...options, tools }))
await consume(adapter.stream({ ...options, tools }))
assert.equal(calls.length, 3)
assert.deepEqual(calls[0][0].function.parameters, { type: 'object', properties: {} })
assert.ok(JSON.stringify(calls[0]).includes('$ref'))
assert.ok(!JSON.stringify(calls.slice(1)).includes('$ref'))

const { schemaRepair } = await load('tool-schema')
for (const [limit, count] of [[1000, 501], [20000, 10001]]) {
  assert.throws(() => schemaRepair(2, limit, count)({ type: 'string' }), /节点上限/)
}
const wide = { properties: Object.fromEntries(Array.from({ length: 21000 }, (_, i) => [i, {}])) }
for (const cap of [1000, 20000]) assert.equal(Object.keys(schemaRepair(2, cap)(wide).properties).length, cap - 2)
const { QoderAdapter, checkContext } = await load('qoder-adapter')
assert.throws(() => checkContext('Error in upstream response: maximum context length is 12,000 tokens'),
  e => e.failure.status === 400 && /12,000/.test(e.message))
checkContext('Error in upstream response')
const { QoderEncryptedInfer } = await load('qoder-wasm')
const wire = []
QoderEncryptedInfer.create = async () => ({ dispose() {}, prepareInfer(input) {
  wire.push(input.tools[0].function.parameters)
  return { url: 'https://example.invalid', headers: {}, body: '' }
} })
const q = new QoderAdapter({ resolveCredential: async () => credential,
  fetchImpl: async () => wire.length <= 2 ? response(400, { message: 'illegal ref' }) : response(429, {}, wire.length) })
const schema = { ...circular, properties: { ...circular.properties, $ref: { description: 'optional' } } }
for (let i = 0; i < 2; i++) await assert.rejects(consume(q.stream({ ...options, tools: [{ ...tools[0], parameters: schema }] })),
  e => e.failure?.providerRetryAfterMs === 1800000)
assert.equal(wire.length, 4)
assert.deepEqual(wire[0], schema)
assert.equal(wire[1].properties.$ref, undefined)
assert.equal(wire[1].additionalProperties, true)
assert.match(wire[1].description, /optional/)
assert.ok(wire[1].properties.next.$ref)
assert.ok(!JSON.stringify(wire.slice(2)).includes('$ref":'))

const { MinimaxAdapter } = await load('minimax-adapter')
const marks = []
const modelAdapter = new MinimaxAdapter({ resolveCredential: async () => credential, currentAccountId: () => 'one',
  accountPool: { updateModelRateLimit: async (...args) => marks.push(args) },
  fetchImpl: async () => new Response('data: {"type":"error","error":{"code":1008}}\n\n') })
await assert.rejects(consume(modelAdapter.stream(options)), { code: 'QUOTA_EXCEEDED' })
assert.deepEqual(marks[0].slice(0, 2), ['one', options.model])
const { MINIMAX_INTL } = await load('minimax-product')
const { claimMinimaxDailyCheckin } = await load('minimax-credits')
for (const [status, code, plan, kind] of [[200, 1406010471, 0, 'ineligible'], [500, 1406011050, 2062, 'ineligible'], [500, 1406011050, 0, 'failed']]) {
  const result = await claimMinimaxDailyCheckin(credential, async url => {
    if (url.includes('/signin/claim')) return response(status, { base_resp: { status_code: code } })
    if (url.includes('/coding_plan/remains')) return response(200, { code: plan })
    return response(200, { details: [] })
  }, MINIMAX_INTL)
  assert.equal(result.kind, kind)
  if (kind === 'ineligible') {
    const { computeClaimSummary } = await load('channel-pack-rpc')
    assert.equal(computeClaimSummary([result]).coversToday, 1)
    assert.equal(computeClaimSummary([result]).claimed, 0)
  }
}
const { loomyChatHeaders } = await load('loomy')
const a = loomyChatHeaders('x', 'a', 'session')
const b = loomyChatHeaders('x', 'a', 'session')
const c = loomyChatHeaders('x', 'b', 'session')
assert.equal(a.chatid, b.chatid)
assert.notEqual(a.chatid, c.chatid)
assert.notEqual(a.msgid, b.msgid)
assert.notEqual(a['X-Loomy-Device-ID'], c['X-Loomy-Device-ID'])
assert.match(a.traceparent, /^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/)
const { LoomyAdapter } = await load('loomy-adapter')
await assert.rejects(consume(new LoomyAdapter({ resolveCredential: async () => credential,
  fetchImpl: async () => new Response('请求有误，请重试；若多次出现请更新应用版本', { status: 400 }) }).stream(options)), e => e.failure?.status === 413)

let lookups = 0
process.env.OFM_OFFLINE = '1'
assert.equal(currentCliAgent(() => { lookups++ }, 0), CLIENT_UA)
assert.equal(lookups, 0)
delete process.env.OFM_OFFLINE
const lookup = async () => { lookups++; return response(200, { version: '2.4.6' }) }
assert.equal(currentCliAgent(lookup, 0), CLIENT_UA)
await new Promise(resolve => setImmediate(resolve))
assert.match(currentCliAgent(lookup, 1), /2\.4\.6/)
assert.equal(lookups, 1)
currentCliAgent(async () => response(200, { version: '01.02.03' }), 21600000)
await new Promise(resolve => setImmediate(resolve))
assert.match(currentCliAgent(lookup, 21600001), /2\.4\.6/)
const body = { messages: [{ role: 'system', content: 'Working directory: /workspace/example' }] }
injectOfficialPrompt(body, 'chat')
assert.match(body.messages[0].content, /Workspace root folder: \/workspace\/example/)
assert.ok(!body.messages[0].content.includes(process.cwd()))
assert.match(classifyFailure(429, { type: 'FreeUsageLimitError', message: 'private' }).message, /同一 IP/)
const { lobsterErrorDetail } = await load('lobsterai-adapter')
const stop = '账号已停止提供服务'
for (const value of [{ error: stop }, { error: { msg: stop } }, { error: { message: stop } }, { message: stop }, { msg: stop }]) {
  const verdict = lobster.classifyLobsteraiStreamError(lobsterErrorDetail(value))
  assert.equal(verdict, 'banned')
  assert.equal(lobster.shouldRotateLobsteraiAccount(verdict), false)
}
for (const msg of ['not suspended', 'never suspended', '未停用', '未封禁']) {
  assert.equal(startSuspended(405, JSON.stringify({ code: 3012, msg })), false)
}
for (const error of [{ code: 3007 }, { message: 'failed' }]) {
  assert.equal(z.isZcodeEmptyAcknowledgment(200, { code: 0, error }), false)
}
const { consumeAnthropicSse } = await load('zcode-anthropic')
await assert.rejects(consume(consumeAnthropicSse(new Response('data: {"code":0,"error":{"message":"nested failure"}}\n\n').body,
  { label: 'zcode', model: 'fixture' })), /nested failure/)
const { minimaxModelQuota } = await load('minimax-messages')
assert.equal(minimaxModelQuota({ code: 123, message: 'invalid parameter 1008' }), false)
assert.equal(minimaxModelQuota({ message: 'invalid parameter 1008' }), false)
assert.equal(minimaxModelQuota({ code: 1008 }), true)
const { normalizeRaccoonToolParameters } = await import('../src/accounts/providers/raccoon/protocol.js')
const pattern = { pattern: 'abc' }
assert.equal(normalizeRaccoonToolParameters(pattern), pattern)
const defs = { $defs: { $ref: { type: 'string' } }, properties: { x: { $ref: '#/$defs/$ref' } } }
assert.equal(schemaRepair(1, 50)(defs).$defs.$ref.type, 'string')
const bounded = schemaRepair(2, 20, 2)
assert.ok(Object.keys(bounded(wide).properties).length <= 8)
assert.equal(bounded({ type: 'string' }).type, 'string')
await assert.rejects(consume(new LoomyAdapter({ resolveCredential: async () => credential,
  fetchImpl: async () => new Response('tool name too long', { status: 400 }) }).stream(options)), e => e.failure?.status === 400)
await raccoonAuth.fetchModels(undefined, { ...credential, user_id: 'second' })
assert.equal(warnings.filter(line => line.includes('200114')).length, 2)

directoryMessage = 'changed'
await raccoonAuth.fetchModels(undefined, credential)
assert.equal(warnings.filter(line => line.includes('200114')).length, 3)
const ops = await load('private-operations')
const owner = {}, other = {}
configurePrivateOperations(owner, join(root, 'first'))
configurePrivateOperations(other, join(root, 'second'))
ops.pauseStart(account, Date.now(), owner)
assert.ok(startDelay(undefined, Date.now(), owner) > 0)
assert.equal(startDelay(undefined, Date.now(), other), 0)
fs.writeFileSync(file, '{')
assert.ok(startDelay() > 0)
assert.equal(fs.existsSync(file), false)
assert.equal(startDelay(undefined, Date.now() + 86400001), 0)
await protectedRefresh('live', async () => {
  const path = join(dir, fs.readdirSync(dir).find(name => name.endsWith('.lock')))
  const old = new Date(Date.now() - 901000)
  fs.utimesSync(path, old, old)
  await assert.rejects(protectedRefresh('live', async () => assert.fail()), /锁/)
  assert.ok(fs.existsSync(path))
  assert.ok(!fs.existsSync(path + '.uncertain'))
})
const crash = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e',
  "import {protectedRefresh} from './vendor/channel-pack/src/private-operations.ts'; await protectedRefresh('crash',async()=>process.exit(42))"])
assert.equal(crash.status, 42)
const lock = join(dir, fs.readdirSync(dir).find(name => name.endsWith('.lock')))
const orphan = lock + '.' + JSON.parse(fs.readFileSync(lock)).id
fs.linkSync(lock, orphan)
await assert.rejects(protectedRefresh('crash', async () => assert.fail()), /重新登录/)
assert.equal(fs.readdirSync(dir).some(name => name.endsWith('.lock')), false)
assert.ok(!fs.existsSync(orphan))
await protectedRefresh('replaced', async () => {})
console.log('ok channel hardening')
