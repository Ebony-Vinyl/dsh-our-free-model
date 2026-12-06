// governance: not-registered Worker, page and agent-loop matrix measured 18.9s on Windows, exceeding the 15s contributor budget.
// F05 mechanism fixtures only. No upstream provider or external CLI acceptance.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { NativeRuntime } from '../runtime.mjs'
import { contentHash } from '../loader.mjs'
import { NativeTools } from '../tools.mjs'
import { HookHost } from '../hooks.mjs'
import { HostEvents } from '../events.mjs'
import { PageHost, PAGE_CSP } from '../pages.mjs'
import { AgentLoop } from '../../agent-runtime/core/loop.mjs'
import { validateJson } from '../../agent-runtime/core/guards.mjs'
import { CONTRIBUTION_KINDS, OPERATION_KINDS } from '../../../packages/plugin-sdk/src/index.mjs'
import { minimalManifest } from '../../../packages/plugin-sdk/src/vectors.mjs'

const host = { manifestVersions: [3], providerApis: [3], providerApiVersion: '3.0.0', hostVersion: '2.9.1', platform: 'win32-x64', contributionKinds: [...CONTRIBUTION_KINDS], operationKinds: [...OPERATION_KINDS], capabilities: [], runtimeDependencies: [] }
const checkCode = expected => error => { assert.equal(error.code, expected); return true }
const scopeFor = (packageId = 'fixture-agent') => ({ packageIds: [packageId], permissions: ['tools.read', 'hooks', 'pages', 'panels', 'menus', 'rpc:echo', 'rpc:url'] })
const hook = (id, event, code, extra = {}) => ({ id, event, priority: 0, errorPolicy: 'fail-closed', cancellable: false, code, ...extra })
function fixture(t, { id = 'fixture-agent', version = '1.0.0', hooks = [], extraSource = '', agentTools = ['sum', 'echo', 'fail', 'wait', 'inspect'], agentPermissions = ['tools.read'], sessionEvents = true, streamMethods = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-f05-fixture-'))
  const toolDescriptors = [
    { id: 'sum', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'], additionalProperties: false }, outputSchema: { type: 'number' } },
    { id: 'echo', inputSchema: {} }, { id: 'fail', inputSchema: {} }, { id: 'wait', inputSchema: {} }, { id: 'inspect', inputSchema: {} },
    { id: 'account', inputSchema: {}, accountRequired: true }, { id: 'write', inputSchema: {}, permissions: ['tools.write'] },
    { id: 'bad-output', inputSchema: {}, outputSchema: { type: 'number' } },
  ].map(row => ({ name: row.id, description: 'Explicit F05 fixture', permissions: ['tools.read'], accountRequired: false, idempotent: true, ...row }))
  const hookDescriptors = hooks.map(({ code, ...descriptor }) => descriptor)
  const source = `export function createPlugin(ctx) {
    const state={events:[],calls:[],hookCalls:[]};
    const record=(input,context,callContext)=>{state.calls.push({input,context,accountRef:callContext.accountRef??null});return input};
    const stream=()=> (async function*(){yield {fixture:true};await new Promise(()=>{})})();
    return {
      providers: { [ctx.packageId]: { echo(input){return input} } },
      tools: {
        sum:{call({input,context},callContext){record(input,context,callContext);return input.a+input.b}},
        echo:{call({input,context},callContext){return ${streamMethods ? 'stream()' : 'record(input,context,callContext)'}}},
        fail:{call(){throw new Error('fixture-secret-must-not-escape')}},
        wait:{async call({input},callContext){await new Promise(resolve=>setTimeout(resolve,input.ms??200));return {done:true}}},
        inspect:{call(){return state}},
        account:{call(input,callContext){return callContext.accountRef}},
        write:{call(){return {written:true}}},
        'bad-output':{call(){return 'wrong schema'}},
      },
      hooks: {${hooks.map(row => `${JSON.stringify(row.id)}:{handle(event){state.hookCalls.push({id:${JSON.stringify(row.id)},eventId:event.eventId});${row.code}}}`).join(',')}},
      pages: { first:{echo(input){return ${streamMethods ? 'stream()' : 'input'}},url(){return {url:'http://127.0.0.1:1/private'}}},second:{echo(input){return input}} },
      panels: { side:{echo(input){return input}} },
      agents: { assistant:{onEvent(event){state.events.push({type:event.type,sessionId:event.sessionId,turnId:event.turnId??null,toolId:event.toolId??null});return {observed:true}}} },
      ${extraSource}
    }
  }`
  const resources = { 'main.mjs': source, 'ui/first.html': '<!doctype html><script src="./client.js"></script><p>Fixture page</p>', 'ui/second.html': '<!doctype html><p>Second page</p>', 'ui/client.js': 'globalThis.fixturePage = true;', 'ui/style.css': 'p{color:#123456}', 'panel/side.html': '<p>Fixture panel</p>', 'shared/icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>' }
  const files = {}
  for (const [file, bytes] of Object.entries(resources)) { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), bytes); files[file] = contentHash(bytes) }
  const manifest = { ...structuredClone(minimalManifest), id, version, permissions: { network: [], secrets: [], storage: false }, files: Object.keys(files), contributes: {
    providers: [{ ...structuredClone(minimalManifest.contributes.providers[0]), id }], tools: toolDescriptors,
    ...(hookDescriptors.length ? { hooks: hookDescriptors } : {}),
    pages: [{ id: 'first', title: 'First', entry: 'ui/first.html', rpcMethods: ['echo', 'url'], csp: { connectSrc: ["'none'"], scriptSrc: ["'self'"] } }, { id: 'second', title: 'Second', entry: 'ui/second.html', rpcMethods: ['echo'] }],
    panels: [{ id: 'side', title: 'Side', entry: 'panel/side.html', rpcMethods: ['echo'] }],
    menus: [{ id: 'open-first', title: 'Open first', targetPage: 'first', order: 1 }],
    agents: [{ id: 'assistant', name: 'Fixture agent', description: 'F05 fixture', tools: agentTools, hooks: hookDescriptors.map(row => row.id), inputSchema: {}, permissions: agentPermissions, sessionEvents }],
  } }
  t.after(() => {
    const absolute = path.resolve(root), temp = path.resolve(os.tmpdir())
    assert.equal(path.dirname(absolute), temp); assert.ok(path.basename(absolute).startsWith('ofm-f05-fixture-'))
    fs.rmSync(absolute, { recursive: true, force: true })
  })
  return { root, manifest, files }
}
async function harness(t, options) {
  const input = fixture(t, options), runtime = new NativeRuntime({ host, activationTimeoutMs: 2000, rpcTimeoutMs: 3000, idleTimeoutMs: 10000 })
  t.after(() => runtime.shutdown()); await runtime.install(input)
  const tools = new NativeTools({ runtime }), hooks = new HookHost({ runtime }), events = new HostEvents({ hooks }), pages = new PageHost({ runtime })
  t.after(() => pages.close())
  return { input, runtime, tools, hooks, events, pages, scope: scopeFor(input.manifest.id) }
}
async function event(h, type = 'messages', payload = []) { return h.events.emit({ type, sessionId: 'session-fixture', payload }, { scope: h.scope, timeoutMs: 1000 }) }
const finalModel = async () => ({ message: { role: 'assistant', content: 'finished' }, toolCalls: [] })
async function loopSession(h, model = finalModel, limits = {}) {
  const loop = new AgentLoop({ tools: h.tools, events: h.events, model, timeoutMs: 3000, ...limits })
  const { sessionId } = await loop.openSession({ scope: h.scope, agent: { packageId: h.input.manifest.id, id: 'assistant' } })
  return { loop, sessionId }
}

test('Agent session-start cancellation stops actual worker hooks without retaining a session', { timeout: 10000 }, async t => {
  const h = await harness(t, { hooks: [hook('wait-open', 'session-start', 'return new Promise(()=>{})')] })
  const loop = new AgentLoop({ tools: h.tools, events: h.events, model: finalModel }), controller = new AbortController()
  const pending = loop.openSession({ scope: h.scope, agent: { packageId: h.input.manifest.id, id: 'assistant' }, signal: controller.signal }).catch(error => error)
  const deadline = Date.now() + 5000
  while (!h.runtime.stats().pendingRpc) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 2)) }
  controller.abort(); assert.ok((await pending).code)
  assert.equal(h.runtime.stats().pendingRpc, 0); assert.equal(loop.snapshot().sessions.length, 0)
})

test('tools enumerate all allowed namespaced contributions without activating workers; missing/forged scopes deny', { timeout: 10000 }, async t => {
  const h = await harness(t)
  assert.equal(h.tools.list(h.scope).length, 6)
  assert.equal(h.runtime.stats().workersCreated, 0)
  assert.throws(() => h.tools.list(), checkCode('SCOPE_REQUIRED'))
  assert.throws(() => h.tools.list({ ...h.scope, admin: true }), checkCode('SCOPE_REQUIRED'))
  assert.throws(() => h.tools.list({ packageIds: h.scope.packageIds, permissions: '*' }), checkCode('INVALID_SCOPE'))
  assert.deepEqual(h.tools.list({ ...h.scope, packageIds: ['other-package'] }), [])
  assert.deepEqual(h.tools.list({ ...h.scope, permissions: [] }), [])
})

test('real worker tool calls preserve JSON schemas, lineage and account scope', { timeout: 10000 }, async t => {
  const h = await harness(t), name = `${h.input.manifest.id}/sum`, context = { sessionId: 's1', turnId: 't1', toolId: 'c1' }
  assert.deepEqual(await h.tools.call({ name, input: { a: 2, b: 5 }, scope: h.scope, context }), { isError: false, result: 7 })
  assert.equal(h.runtime.stats().workersCreated, 1)
  assert.equal((await h.tools.call({ name, input: { a: 2 }, scope: h.scope })).error.code, 'INVALID_TOOL_INPUT')
  const scoped = { ...h.scope, accountRef: { packageId: h.input.manifest.id, providerId: h.input.manifest.id, accountId: 'fixture-account-a' } }
  assert.ok(h.tools.list(scoped).some(row => row.id === 'account'))
  assert.deepEqual((await h.tools.call({ name: `${h.input.manifest.id}/account`, input: {}, scope: scoped })).result, scoped.accountRef)
  const observed = (await h.tools.call({ name: `${h.input.manifest.id}/inspect`, input: {}, scope: h.scope })).result
  assert.deepEqual(observed.calls[0].context, context)
})

test('tool errors are structured and bounded, with no plugin exception text disclosure', { timeout: 10000 }, async t => {
  const h = await harness(t)
  const result = await h.tools.call({ name: `${h.input.manifest.id}/fail`, input: {}, scope: h.scope })
  assert.equal(result.error.code, 'TOOL_EXECUTION_FAILED'); assert.equal(JSON.stringify(result).includes('fixture-secret'), false)
  assert.equal((await h.tools.call({ name: `${h.input.manifest.id}/bad-output`, input: {}, scope: h.scope })).error.code, 'INVALID_TOOL_OUTPUT')
  assert.equal((await h.tools.call({ name: 'unknown/tool', input: {}, scope: h.scope })).error.code, 'TOOL_NOT_FOUND')
  assert.equal((await h.tools.call({ name: `${h.input.manifest.id}/echo`, input: {}, scope: undefined })).error.code, 'SCOPE_REQUIRED')
  for (const value of [undefined, new Map(), 1n, { number: NaN }]) assert.throws(() => validateJson(value), checkCode('INVALID_JSON'))
})

test('tool timeout/cancellation terminates actual worker work and later calls reactivate cleanly', { timeout: 10000 }, async t => {
  const h = await harness(t), name = `${h.input.manifest.id}/wait`
  assert.ok(['TIMEOUT', 'RPC_TIMEOUT'].includes((await h.tools.call({ name, input: { ms: 2000 }, scope: h.scope, timeoutMs: 40 })).error.code))
  const controller = new AbortController(), pending = h.tools.call({ name, input: { ms: 2000 }, scope: h.scope, signal: controller.signal })
  setTimeout(() => controller.abort(), 30)
  assert.equal((await pending).error.code, 'CANCELLED')
  assert.equal((await h.tools.call({ name: `${h.input.manifest.id}/sum`, input: { a: 1, b: 2 }, scope: h.scope })).result, 3)
})

test('disable and version replacement revoke enumeration and execution dynamically', { timeout: 10000 }, async t => {
  const h = await harness(t)
  await h.runtime.disable(h.input.manifest.id)
  assert.deepEqual(h.tools.list(h.scope), [])
  assert.equal((await h.tools.call({ name: `${h.input.manifest.id}/sum`, input: {}, scope: h.scope })).error.code, 'TOOL_NOT_FOUND')
  const next = fixture(t, { version: '2.0.0' }); await h.runtime.install(next)
  assert.ok(h.tools.list(h.scope).every(row => row.version === '2.0.0'))
})

test('Hook priority runs higher first and keeps equal-priority contribution order', { timeout: 10000 }, async t => {
  const h = await harness(t, { hooks: [hook('low', 'messages', "return {payload:[...event.payload,'low']}"), hook('high-a', 'messages', "return {payload:[...event.payload,'high-a']}", { priority: 10 }), hook('high-b', 'messages', "return {payload:[...event.payload,'high-b']}", { priority: 10 })] })
  assert.deepEqual((await event(h)).event.payload, ['high-a', 'high-b', 'low'])
  assert.deepEqual((await h.events.emit({ type: 'messages', sessionId: 'scope-fixture', payload: [] }, { scope: { ...h.scope, permissions: ['tools.read'] } })).event.payload, [])
})

test('Hook fail-open continues, fail-closed stops, cancellation requires declared authority', { timeout: 10000 }, async t => {
  const h = await harness(t, { hooks: [hook('open', 'messages', "throw new Error('private hook error')", { priority: 30, errorPolicy: 'fail-open' }), hook('ignored-cancel', 'messages', 'return {cancel:true}', { priority: 20 }), hook('cancel', 'messages', 'return {cancel:true}', { priority: 10, cancellable: true }), hook('unreached', 'messages', "return {payload:['wrong']}")] })
  const result = await event(h)
  assert.equal(result.cancelled, true); assert.equal(result.outcomes[0].code, 'HOOK_EXECUTION_FAILED'); assert.equal(result.outcomes.length, 3)
  const closed = await harness(t, { id: 'closed-fixture', hooks: [hook('closed', 'messages', "throw new Error('hidden')")] })
  await assert.rejects(event(closed), checkCode('HOOK_FAILED_CLOSED'))
})

test('Hook account mismatch, non-JSON results and bounded hangs cannot cross dispatch boundaries', { timeout: 10000 }, async t => {
  const h = await harness(t, { hooks: [hook('invalid', 'messages', 'return {cancel:"yes"}')] })
  await assert.rejects(event(h), checkCode('HOOK_FAILED_CLOSED'))
  await assert.rejects(h.hooks.dispatch({ eventId: 'e1', sessionId: 's1', type: 'messages', occurredAt: Date.now(), payload: [], accountRef: { packageId: 'other-package', providerId: 'other-package', accountId: 'account-b' } }, { scope: h.scope }), checkCode('ACCOUNT_SCOPE_MISMATCH'))
  const hanging = await harness(t, { id: 'hanging-fixture', hooks: [hook('hang', 'messages', 'return new Promise(()=>{})')] })
  await assert.rejects(hanging.events.emit({ type: 'messages', sessionId: 's1', payload: [] }, { scope: hanging.scope, timeoutMs: 40 }), checkCode('HOOK_FAILED_CLOSED'))
})

test('JSON-only tools, hooks and page RPC close unexpected worker streams and release RPC leases', { timeout: 10000 }, async t => {
  const h = await harness(t, { streamMethods: true, hooks: [hook('stream-hook', 'messages', 'return stream()')] })
  assert.equal((await h.tools.call({ name: `${h.input.manifest.id}/echo`, input: {}, scope: h.scope })).error.code, 'INVALID_TOOL_OUTPUT')
  assert.equal(h.runtime.stats().pendingRpc, 0)
  const opened = h.pages.open({ packageId: h.input.manifest.id, id: 'first', scope: h.scope })
  await assert.rejects(h.pages.rpc({ ...opened, scope: h.scope, method: 'echo', input: {} }), checkCode('INVALID_JSON'))
  assert.equal(h.runtime.stats().pendingRpc, 0)
  await assert.rejects(event(h), checkCode('HOOK_FAILED_CLOSED'))
  assert.equal(h.runtime.stats().pendingRpc, 0)
  assert.equal((await h.tools.call({ name: `${h.input.manifest.id}/sum`, input: { a: 5, b: 6 }, scope: h.scope })).result, 11)
})

test('event journal is bounded and records only event lineage/status, never payloads', { timeout: 10000 }, async t => {
  const h = await harness(t), events = new HostEvents({ hooks: h.hooks, maxRecords: 2 })
  for (let index = 0; index < 3; index++) await events.emit({ type: 'messages', sessionId: 's1', payload: { privateFixture: true }, turnId: `t${index}` }, { scope: h.scope })
  assert.equal(events.records().length, 2)
  assert.ok(events.records().every(row => row.status === 'delivered' && !Object.hasOwn(row, 'payload')))
})

test('real loopback model to worker tool to model round preserves result and full event lineage', { timeout: 15000 }, async t => {
  const h = await harness(t), requests = []
  const server = http.createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks)); requests.push(body)
    const result = requests.length === 1 ? { message: { role: 'assistant', content: 'Using two tools' }, toolCalls: [{ id: 'call-sum', name: `${h.input.manifest.id}/sum`, input: { a: 3, b: 4 } }, { id: 'call-echo', name: `${h.input.manifest.id}/echo`, input: { answer: 7 } }] } : { message: { role: 'assistant', content: `Result ${body.messages.find(row => row.toolCallId === 'call-sum').result.result}` }, toolCalls: [], usage: { fixtureTokens: 9 } }
    response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(result))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => new Promise(resolve => server.close(resolve)))
  const model = async ({ signal, ...body }) => (await fetch(`http://127.0.0.1:${server.address().port}/fixture-model`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' }, signal })).json()
  const { loop, sessionId } = await loopSession(h, model)
  const result = await loop.turn({ sessionId, message: { role: 'user', content: 'Add 3 and 4' } })
  assert.equal(result.message.content, 'Result 7'); assert.equal(result.rounds, 2); assert.equal(result.toolCalls, 2); assert.equal(requests.length, 2)
  assert.equal(requests[1].messages.filter(row => row.role === 'tool').length, 2)
  const records = h.events.records(), ids = records.filter(row => row.type.startsWith('tool-'))
  assert.deepEqual(ids.map(row => row.type), ['tool-before', 'tool-after', 'tool-before', 'tool-after'])
  assert.ok(ids.every(row => row.sessionId === sessionId && row.turnId === result.turnId))
  assert.deepEqual(ids.map(row => row.toolId), ['call-sum', 'call-sum', 'call-echo', 'call-echo'])
  assert.ok(['session-start', 'turn-start', 'messages', 'parameters', 'headers', 'system', 'response', 'turn-end'].every(type => records.some(row => row.type === type)))
  await loop.closeSession(sessionId)
  const observed = (await h.tools.call({ name: `${h.input.manifest.id}/inspect`, input: {}, scope: h.scope })).result
  assert.ok(observed.events.some(row => row.type === 'session-end'))
})

test('structured tool failures return to the model and complete without leaking exceptions', { timeout: 10000 }, async t => {
  const h = await harness(t); let called = 0
  const { loop, sessionId } = await loopSession(h, async ({ messages }) => {
    if (called++ === 0) return { message: { role: 'assistant', content: '' }, toolCalls: [{ id: 'fail-call', name: `${h.input.manifest.id}/fail`, input: {} }] }
    const output = messages.find(row => row.role === 'tool').result
    assert.equal(output.isError, true); assert.equal(JSON.stringify(output).includes('fixture-secret'), false)
    return finalModel()
  })
  assert.equal((await loop.turn({ sessionId, message: { role: 'user', content: 'exercise failure' } })).message.content, 'finished')
})

test('message, parameters, header, system and final response hooks affect the real model exchange', { timeout: 10000 }, async t => {
  const h = await harness(t, { hooks: [
    hook('messages-edit', 'messages', "return {payload:[...event.payload,{role:'user',content:'fixture hook context'}]}"),
    hook('parameters-edit', 'parameters', 'return {payload:{temperature:0.25}}'),
    hook('headers-edit', 'headers', "return {payload:{'x-fixture-mode':'explicit'}}"),
    hook('system-edit', 'system', "return {payload:'fixture system'}"),
    hook('response-edit', 'response', "return {payload:{...event.payload,message:{role:'assistant',content:'edited final response'}}}"),
  ] })
  const { loop, sessionId } = await loopSession(h, async input => {
    assert.equal(input.messages.at(-1).content, 'fixture hook context')
    assert.deepEqual(input.parameters, { temperature: 0.25 }); assert.deepEqual(input.headers, { 'x-fixture-mode': 'explicit' }); assert.equal(input.system, 'fixture system')
    return finalModel()
  })
  const result = await loop.turn({ sessionId, message: { role: 'user', content: 'hook exchange' } })
  assert.equal(result.message.content, 'edited final response')
  assert.equal(loop.transcript(sessionId).at(-1).content, 'edited final response')
})

test('terminal response hooks cannot introduce unexecuted tools or credential headers', { timeout: 10000 }, async t => {
  const h = await harness(t, { hooks: [hook('forge-tool', 'response', "return {payload:{...event.payload,toolCalls:[{id:'forged',name:'fixture-agent/echo',input:{}}]}}" )] })
  const { loop, sessionId } = await loopSession(h)
  await assert.rejects(loop.turn({ sessionId, message: { role: 'user', content: 'forged final' } }), checkCode('RESPONSE_HOOK_TOOL_CALL_DENIED'))
  assert.deepEqual(loop.transcript(sessionId), [])
  const headers = await harness(t, { id: 'headers-fixture', hooks: [hook('forge-header', 'headers', "return {payload:{authorization:'fixture-only'}}")] })
  const other = await loopSession(headers)
  await assert.rejects(other.loop.turn({ sessionId: other.sessionId, message: { role: 'user', content: 'forged header' } }), checkCode('CREDENTIAL_HEADERS_DENIED'))
})

test('multi-turn sessions reject overlapping turns, snapshots, closing and malformed message DTOs', { timeout: 10000 }, async t => {
  const h = await harness(t); let release, started
  const entered = new Promise(resolve => { started = resolve }), gate = new Promise(resolve => { release = resolve })
  const { loop, sessionId } = await loopSession(h, async () => { started(); await gate; return finalModel() })
  await assert.rejects(loop.turn({ sessionId, message: { role: 'user' } }), checkCode('INVALID_USER_MESSAGE'))
  const pending = loop.turn({ sessionId, message: { role: 'user', content: 'first' } })
  await entered
  await assert.rejects(loop.turn({ sessionId, message: { role: 'user', content: 'overlap' } }), checkCode('SESSION_BUSY'))
  await assert.rejects(loop.closeSession(sessionId), checkCode('SESSION_BUSY'))
  assert.throws(() => loop.snapshot(), checkCode('SESSION_BUSY'))
  release(); await pending
  await loop.turn({ sessionId, message: { role: 'user', content: 'second' } })
  assert.deepEqual(loop.transcript(sessionId).map(row => row.role), ['user', 'assistant', 'user', 'assistant'])
  const malformed = await loopSession(h, async () => ({ message: { role: 'assistant' }, toolCalls: [] }))
  await assert.rejects(malformed.loop.turn({ sessionId: malformed.sessionId, message: { role: 'user', content: 'malformed model' } }), checkCode('INVALID_MODEL_MESSAGE'))
})

test('duplicate and unknown tool batches fail before any worker tool side effect', { timeout: 10000 }, async t => {
  for (const mode of ['duplicate', 'unknown']) {
    const h = await harness(t, { id: `${mode}-fixture` })
    const { loop, sessionId } = await loopSession(h, async () => ({ message: { role: 'assistant', content: '' }, toolCalls: [{ id: 'same-id', name: `${h.input.manifest.id}/echo`, input: {} }, { id: mode === 'duplicate' ? 'same-id' : 'other-id', name: mode === 'duplicate' ? `${h.input.manifest.id}/echo` : 'missing/tool', input: {} }] }))
    await assert.rejects(loop.turn({ sessionId, message: { role: 'user', content: 'invalid batch' } }), checkCode(mode === 'duplicate' ? 'DUPLICATE_TOOL_ID' : 'UNKNOWN_TOOL'))
    assert.deepEqual(loop.transcript(sessionId), [])
    const observed = (await h.tools.call({ name: `${h.input.manifest.id}/inspect`, input: {}, scope: h.scope })).result
    assert.equal(observed.calls.length, 0)
  }
})

test('Agent descriptor allowlists constrain tools and session event delivery', { timeout: 10000 }, async t => {
  const h = await harness(t, { agentTools: ['echo'], sessionEvents: false })
  const { loop, sessionId } = await loopSession(h, async ({ tools }) => {
    assert.deepEqual(tools.map(row => row.id), ['echo'])
    return { message: { role: 'assistant', content: '' }, toolCalls: [{ id: 'not-allowed', name: `${h.input.manifest.id}/sum`, input: { a: 1, b: 2 } }] }
  })
  await assert.rejects(loop.turn({ sessionId, message: { role: 'user', content: 'restricted' } }), checkCode('UNKNOWN_TOOL'))
  assert.deepEqual((await h.tools.call({ name: `${h.input.manifest.id}/inspect`, input: {}, scope: h.scope })).result.events, [])
})

test('unending model/tool loops stop at explicit round and tool budgets', { timeout: 15000 }, async t => {
  for (const [limits, expected] of [[{ maxRounds: 2, maxToolCalls: 8 }, 'MODEL_ROUND_BUDGET_EXCEEDED'], [{ maxRounds: 8, maxToolCalls: 1 }, 'TOOL_BUDGET_EXCEEDED']]) {
    const h = await harness(t); let round = 0
    const { loop, sessionId } = await loopSession(h, async () => ({ message: { role: 'assistant', content: '' }, toolCalls: [{ id: `loop-${++round}`, name: `${h.input.manifest.id}/echo`, input: {} }] }), limits)
    await assert.rejects(loop.turn({ sessionId, message: { role: 'user', content: 'loop' } }), checkCode(expected))
    assert.ok(round <= limits.maxRounds)
  }
})

test('model hangs and user cancellation have finite deadlines and terminal turn records', { timeout: 10000 }, async t => {
  const h = await harness(t), { loop, sessionId } = await loopSession(h, async () => new Promise(() => {}))
  await assert.rejects(loop.turn({ sessionId, message: { role: 'user', content: 'timeout' }, timeoutMs: 50 }), checkCode('TIMEOUT'))
  const controller = new AbortController(), pending = loop.turn({ sessionId, message: { role: 'user', content: 'cancel' }, signal: controller.signal })
  setTimeout(() => controller.abort(), 30)
  await assert.rejects(pending, checkCode('CANCELLED'))
  assert.equal(h.events.records().filter(row => row.type === 'turn-end').length, 2)
  assert.deepEqual(loop.transcript(sessionId), [])
})

test('cancelling an executing worker tool still records matching tool-after before terminal turn-end', { timeout: 10000 }, async t => {
  const h = await harness(t), { loop, sessionId } = await loopSession(h, async () => ({ message: { role: 'assistant', content: '' }, toolCalls: [{ id: 'cancel-running', name: `${h.input.manifest.id}/wait`, input: { ms: 3000 } }] }))
  const controller = new AbortController(), pending = loop.turn({ sessionId, message: { role: 'user', content: 'cancel a real tool' }, signal: controller.signal })
  const rejected = assert.rejects(pending, checkCode('CANCELLED'))
  const deadline = Date.now() + 2000
  while (!h.events.records().some(row => row.type === 'tool-before' && row.status === 'delivered')) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 5)) }
  await new Promise(resolve => setTimeout(resolve, 20)); controller.abort(); await rejected
  const tail = h.events.records().filter(row => ['tool-before', 'tool-after', 'turn-end'].includes(row.type))
  assert.deepEqual(tail.map(row => row.type), ['tool-before', 'tool-after', 'turn-end'])
  assert.equal(tail[0].toolId, tail[1].toolId)
  assert.equal(tail[0].turnId, tail[1].turnId)
  assert.equal(h.runtime.stats().pendingRpc, 0)
})

test('cancellable tool-before hook prevents actual execution and emits turn-end', { timeout: 10000 }, async t => {
  const h = await harness(t, { hooks: [hook('deny-tool', 'tool-before', 'return {cancel:true}', { cancellable: true })] })
  const { loop, sessionId } = await loopSession(h, async () => ({ message: { role: 'assistant', content: '' }, toolCalls: [{ id: 'denied-call', name: `${h.input.manifest.id}/echo`, input: {} }] }))
  await assert.rejects(loop.turn({ sessionId, message: { role: 'user', content: 'cancel tool' } }), checkCode('HOOK_CANCELLED'))
  assert.equal((await h.tools.call({ name: `${h.input.manifest.id}/inspect`, input: {}, scope: h.scope })).result.calls.length, 0)
  assert.equal(h.events.records().at(-1).type, 'turn-end')
})

test('session snapshots restore transcripts and duplicate IDs; changed Agent versions require explicit migration', { timeout: 15000 }, async t => {
  const h = await harness(t), { loop, sessionId } = await loopSession(h)
  await loop.turn({ sessionId, message: { role: 'user', content: 'persist this fixture' } })
  const snapshot = JSON.parse(JSON.stringify(loop.snapshot())), runtimeSnapshot = JSON.parse(JSON.stringify(h.runtime.snapshot()))
  const restarted = new NativeRuntime({ host, activationTimeoutMs: 2000 }); t.after(() => restarted.shutdown()); await restarted.restore(runtimeSnapshot)
  const tools = new NativeTools({ runtime: restarted }), hooks = new HookHost({ runtime: restarted }), events = new HostEvents({ hooks })
  const restored = new AgentLoop({ tools, events, model: finalModel }); assert.equal(restored.restore(snapshot).sessions, 1)
  assert.deepEqual(restored.transcript(sessionId), loop.transcript(sessionId))
  await restored.turn({ sessionId, message: { role: 'user', content: 'resume' } })
  const next = fixture(t, { version: '2.0.0' }); await restarted.install(next)
  await assert.rejects(restored.turn({ sessionId, message: { role: 'user', content: 'old version' } }), checkCode('AGENT_CHANGED'))
  const empty = new AgentLoop({ tools, events, model: finalModel }); assert.throws(() => empty.restore(snapshot), checkCode('AGENT_CHANGED'))
  assert.equal(empty.snapshot().sessions.length, 0)
})

test('restore preflights all sessions atomically and remembers completed tool IDs across restart', { timeout: 10000 }, async t => {
  const h = await harness(t); let count = 0
  const model = async () => count++ === 0 ? { message: { role: 'assistant', content: '' }, toolCalls: [{ id: 'persisted-id', name: `${h.input.manifest.id}/echo`, input: {} }] } : finalModel()
  const { loop, sessionId } = await loopSession(h, model)
  await loop.turn({ sessionId, message: { role: 'user', content: 'one tool' } })
  const snapshot = JSON.parse(JSON.stringify(loop.snapshot()))
  const restored = new AgentLoop({ tools: h.tools, events: h.events, model: async () => ({ message: { role: 'assistant', content: '' }, toolCalls: [{ id: 'persisted-id', name: `${h.input.manifest.id}/echo`, input: {} }] }) })
  restored.restore(snapshot)
  await assert.rejects(restored.turn({ sessionId, message: { role: 'user', content: 'replay' } }), checkCode('DUPLICATE_TOOL_ID'))
  const empty = new AgentLoop({ tools: h.tools, events: h.events, model: finalModel }), corrupt = structuredClone(snapshot)
  corrupt.sessions.push({ ...structuredClone(corrupt.sessions[0]), id: 'invalid-session', scope: { packageIds: [], permissions: [] } })
  assert.throws(() => empty.restore(corrupt), checkCode('INVALID_SCOPE'))
  assert.equal(empty.snapshot().sessions.length, 0)
})

test('pages, panels and menus expose separate contributions and read only verified declared assets', { timeout: 10000 }, async t => {
  const h = await harness(t)
  assert.equal(h.pages.list(h.scope).length, 4)
  const opened = h.pages.openMenu({ packageId: h.input.manifest.id, id: 'open-first', scope: h.scope, assetPaths: ['shared/icon.svg'] })
  const asset = h.pages.readResource({ ...opened, scope: h.scope, resourcePath: opened.entry })
  assert.equal(asset.mimeType, 'text/html; charset=utf-8'); assert.match(asset.bytes.toString(), /Fixture page/)
  assert.equal(h.runtime.stats().workersCreated, 0)
  assert.equal(asset.headers['Content-Security-Policy'], PAGE_CSP)
  assert.match(PAGE_CSP, /connect-src 'none'/); assert.match(PAGE_CSP, /sandbox allow-scripts/)
  assert.equal(h.pages.readResource({ ...opened, scope: h.scope, resourcePath: 'shared/icon.svg' }).mimeType, 'image/svg+xml')
  for (const resourcePath of ['../main.mjs', 'main.mjs', 'undeclared.html']) assert.throws(() => h.pages.readResource({ ...opened, scope: h.scope, resourcePath }), checkCode('PAGE_RESOURCE_DENIED'))
  assert.equal(asset.bytes.toString().includes(opened.token), false)
})

test('page RPC methods, scopes, package/account bindings and JSON results are enforced on real worker calls', { timeout: 10000 }, async t => {
  const h = await harness(t), scope = { ...h.scope, accountRef: { packageId: h.input.manifest.id, providerId: h.input.manifest.id, accountId: 'page-account-a' } }, opened = h.pages.open({ packageId: h.input.manifest.id, id: 'first', scope })
  assert.deepEqual(await h.pages.rpc({ ...opened, scope, method: 'echo', input: { value: 4 } }), { value: 4 })
  await assert.rejects(h.pages.rpc({ ...opened, scope, method: 'unknown', input: {} }), checkCode('PAGE_RPC_DENIED'))
  const otherAccount = { ...scope, accountRef: { ...scope.accountRef, accountId: 'page-account-b' } }
  await assert.rejects(h.pages.rpc({ ...opened, scope: otherAccount, method: 'echo', input: {} }), checkCode('PAGE_SCOPE_MISMATCH'))
  await assert.rejects(h.pages.rpc({ ...opened, scope: { ...scope, permissions: ['pages'] }, method: 'echo', input: {} }), checkCode('PAGE_SCOPE_MISMATCH'))
  assert.throws(() => h.pages.open({ packageId: 'other-package', id: 'first', scope }), checkCode('PERMISSION_DENIED'))
})

test('page capability expires, revokes independently, and never grants fetch for worker-returned URLs', { timeout: 10000 }, async t => {
  const h = await harness(t); let now = 1000
  const pages = new PageHost({ runtime: h.runtime, clock: () => now }), one = pages.open({ packageId: h.input.manifest.id, id: 'first', scope: h.scope, ttlMs: 100 }), two = pages.open({ packageId: h.input.manifest.id, id: 'first', scope: h.scope })
  assert.deepEqual(await pages.rpc({ ...one, scope: h.scope, method: 'url', input: {} }), { url: 'http://127.0.0.1:1/private' })
  pages.revoke(one.viewId)
  assert.throws(() => pages.readResource({ ...one, scope: h.scope, resourcePath: one.entry }), checkCode('PAGE_CAPABILITY_INVALID'))
  assert.ok(pages.readResource({ ...two, scope: h.scope, resourcePath: two.entry }).bytes.length)
  const expiring = pages.open({ packageId: h.input.manifest.id, id: 'first', scope: h.scope, ttlMs: 100 }); now += 100
  await assert.rejects(pages.rpc({ ...expiring, scope: h.scope, method: 'echo', input: {} }), checkCode('PAGE_CAPABILITY_EXPIRED'))
  pages.revokePackage(h.input.manifest.id)
  assert.throws(() => pages.readResource({ ...two, scope: h.scope, resourcePath: two.entry }), checkCode('PAGE_CAPABILITY_INVALID'))
})

test('page resource/RPC validates enabled state, generation, manifest hash and resource bytes every time', { timeout: 15000 }, async t => {
  const h = await harness(t), open = () => h.pages.open({ packageId: h.input.manifest.id, id: 'first', scope: h.scope })
  const disabled = open(); await h.runtime.disable(h.input.manifest.id)
  assert.throws(() => h.pages.readResource({ ...disabled, scope: h.scope, resourcePath: disabled.entry }), checkCode('CONTRIBUTION_UNAVAILABLE'))
  h.runtime.enable(h.input.manifest.id)
  await assert.rejects(h.pages.rpc({ ...disabled, scope: h.scope, method: 'echo', input: {} }), checkCode('PAGE_CAPABILITY_STALE'))
  const beforeUpdate = open(), next = fixture(t, { version: '2.0.0' }); await h.runtime.install(next)
  assert.throws(() => h.pages.readResource({ ...beforeUpdate, scope: h.scope, resourcePath: beforeUpdate.entry }), checkCode('PAGE_CAPABILITY_STALE'))
  const tampered = open(); fs.appendFileSync(path.join(next.root, 'ui/first.html'), '<p>tampered</p>')
  assert.throws(() => h.pages.readResource({ ...tampered, scope: h.scope, resourcePath: tampered.entry }), checkCode('PACKAGE_DIGEST_MISMATCH'))
  await assert.rejects(h.pages.rpc({ ...tampered, scope: h.scope, method: 'echo', input: {} }), checkCode('PACKAGE_DIGEST_MISMATCH'))
})

test('page RPC and resource access both refuse symlink asset aliases even when bytes match', { timeout: 10000 }, async t => {
  const h = await harness(t), opened = h.pages.open({ packageId: h.input.manifest.id, id: 'first', scope: h.scope })
  const original = path.resolve(h.input.root, 'ui'), replacement = path.resolve(h.input.root, 'ui-copy')
  assert.ok(original.startsWith(h.input.root + path.sep) && replacement.startsWith(h.input.root + path.sep))
  fs.renameSync(original, replacement)
  fs.symlinkSync(replacement, original, process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => h.pages.readResource({ ...opened, scope: h.scope, resourcePath: 'ui/client.js' }), checkCode('PAGE_RESOURCE_DENIED'))
  await assert.rejects(h.pages.rpc({ ...opened, scope: h.scope, method: 'echo', input: {} }), checkCode('PAGE_RESOURCE_DENIED'))
})

test('page open, resource read and RPC allow ancestor symlinks while still refusing a symlink package root', { timeout: 10000 }, async t => {
  const h = await harness(t)
  const space = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-page-ancestor-'))
  t.after(() => {
    const absolute = path.resolve(space)
    assert.equal(path.dirname(absolute), path.resolve(os.tmpdir()))
    assert.ok(path.basename(absolute).startsWith('ofm-page-ancestor-'))
    fs.rmSync(absolute, { recursive: true, force: true })
  })
  const realParent = path.join(space, 'real-parent')
  const realPkg = path.join(realParent, 'pkg')
  fs.cpSync(h.input.root, realPkg, { recursive: true })
  const linkedParent = path.join(space, 'linked-parent')
  fs.symlinkSync(realParent, linkedParent, process.platform === 'win32' ? 'junction' : 'dir')
  const linkedPkg = path.join(linkedParent, 'pkg')

  const installed = h.runtime.describe(h.input.manifest.id)
  const withRoot = rootPath => ({
    registry: h.runtime.registry,
    describe: id => id === installed.manifest.id ? { ...installed, root: rootPath } : h.runtime.describe(id),
    invoke: input => h.runtime.invoke(input),
  })

  const ancestorPages = new PageHost({ runtime: withRoot(linkedPkg) })
  t.after(() => ancestorPages.close())
  const opened = ancestorPages.open({ packageId: h.input.manifest.id, id: 'first', scope: h.scope })
  const asset = ancestorPages.readResource({ ...opened, scope: h.scope, resourcePath: 'ui/first.html' })
  assert.match(asset.bytes.toString(), /Fixture page/)
  assert.deepEqual(await ancestorPages.rpc({ ...opened, scope: h.scope, method: 'echo', input: { viaAncestor: true } }), { viaAncestor: true })

  const symlinkRoot = path.join(space, 'linked-root')
  fs.symlinkSync(realPkg, symlinkRoot, process.platform === 'win32' ? 'junction' : 'dir')
  const symlinkRootPages = new PageHost({ runtime: withRoot(symlinkRoot) })
  t.after(() => symlinkRootPages.close())
  assert.throws(() => symlinkRootPages.open({ packageId: h.input.manifest.id, id: 'first', scope: h.scope }), checkCode('PAGE_RESOURCE_DENIED'))
})

test('uninstall/reinstall and snapshot restore never revive a page capability for identical bytes', { timeout: 15000 }, async t => {
  const h = await harness(t), packageId = h.input.manifest.id
  const open = () => h.pages.open({ packageId, id: 'first', scope: h.scope })
  const stale = async view => {
    assert.throws(() => h.pages.readResource({ ...view, scope: h.scope, resourcePath: view.entry }), checkCode('PAGE_CAPABILITY_STALE'))
    await assert.rejects(h.pages.rpc({ ...view, scope: h.scope, method: 'echo', input: {} }), checkCode('PAGE_CAPABILITY_STALE'))
  }
  const original = open(), firstGeneration = h.runtime.describe(packageId).generation
  const snapshot = h.runtime.snapshot()
  await h.runtime.uninstall(packageId)
  await h.runtime.install(h.input)
  assert.ok(h.runtime.describe(packageId).generation > firstGeneration)
  await stale(original)
  const reinstalled = open(), secondGeneration = h.runtime.describe(packageId).generation
  assert.deepEqual(await h.pages.rpc({ ...reinstalled, scope: h.scope, method: 'echo', input: { current: true } }), { current: true })
  await h.runtime.uninstall(packageId)
  await h.runtime.restore(snapshot)
  assert.ok(h.runtime.describe(packageId).generation > secondGeneration)
  await stale(original); await stale(reinstalled)
  const restored = open()
  assert.ok(h.pages.readResource({ ...restored, scope: h.scope, resourcePath: restored.entry }).bytes.length)
  assert.deepEqual(await h.pages.rpc({ ...restored, scope: h.scope, method: 'echo', input: { restored: true } }), { restored: true })
})

test('scope/JSON budgets, credential-header rejection and Agent permission checks fail before execution', { timeout: 10000 }, async t => {
  const h = await harness(t), loop = new AgentLoop({ tools: h.tools, events: h.events, model: finalModel })
  await assert.rejects(loop.openSession({ scope: { ...h.scope, permissions: [] }, agent: { packageId: h.input.manifest.id, id: 'assistant' } }), checkCode('PERMISSION_DENIED'))
  const { sessionId } = await loop.openSession({ scope: h.scope })
  await assert.rejects(loop.turn({ sessionId, message: { role: 'user', content: 'x' }, headers: { Authorization: 'fixture-only' } }), checkCode('CREDENTIAL_HEADERS_DENIED'))
  assert.throws(() => validateJson('x'.repeat(1024 * 1024 + 1)), checkCode('JSON_LIMIT'))
  assert.throws(() => new AgentLoop({ tools: h.tools, events: h.events, model: finalModel, maxRounds: 0 }), checkCode('INVALID_AGENT_BUDGET'))
  const optionalSchema = fixture(t); delete optionalSchema.manifest.contributes.agents[0].inputSchema
  await h.runtime.install(optionalSchema)
  assert.ok((await loop.openSession({ scope: h.scope, agent: { packageId: h.input.manifest.id, id: 'assistant' }, input: { validJson: true } })).sessionId)
})
