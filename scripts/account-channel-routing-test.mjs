/** Offline account-channel catalog/combo bridge: no real credentials or upstreams. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ACCOUNT_CHANNEL_PROVIDERS, accountChannelAuthState as channelAuthSnapshot, accountChannelCatalog, createAccountChannelBridge } from '../src/adapter.js'
import { createModelRuntime, createRuntimeStores } from '../src/core/runtime.js'
import { startForwardServer } from '../src/forward.js'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-account-routing-'))
const logger = { warn() {}, info() {} }
const stores = []
const runtimes = []
const models = [
  { id: 'qoder/model-a', name: 'A', context_window: 200000, max_tokens: 32000, vision: true },
  { id: 'raccoon/model-b', name: 'B', context_window: 128000, max_tokens: 16000, vision: true },
]
const input = (model = 'combo:accounts', signal) => ({
  provider: 'our-free-model', model, signal, sessionId: 'fixture-session',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
})
const collect = async iterator => {
  const chunks = []
  while (true) {
    const next = await iterator.next()
    if (next.done) return { chunks, result: next.value }
    chunks.push(next.value)
  }
}
const success = emit => {
  emit({ type: 'block-start', index: 0, blockType: 'text' })
  emit({ type: 'text-delta', index: 0, text: 'account answer' })
  emit({ type: 'block-end', index: 0, block: { type: 'text', text: 'account answer' } })
  emit({ type: 'usage', usage: { inputTokens: 7, outputTokens: 4 } })
  emit({ type: 'finish', reason: { kind: 'stop' } })
}
const setup = complete => {
  let rows = models
  const store = createRuntimeStores({ dataDir: path.join(scratch, crypto.randomUUID()), logger })
  stores.push(store)
  store.settings.update({ combos: [{ id: 'combo:accounts', name: 'accounts', models: models.map(row => `account:${row.id}`) }] })
  const runtime = createModelRuntime({ ...store, logger, accountChannelRuntime: { catalog: () => rows, complete } })
  runtimes.push(runtime)
  return { ...store, runtime, setRows(next) { rows = next; runtime.syncAggregateCatalog() } }
}

let server
try {
  const projected = accountChannelCatalog({
    catalog: () => [...models, { id: 'minimaxintl/model-c' }, { id: 'buddy/removed' }, { id: 'codearts/removed' }, { id: 'our-free-model/recursive' }].map(row => ({ ...row, access_token: 'never-copy' })),
    complete() {},
  })
  assert.deepEqual(projected.map(row => row.id), [...models.map(row => `account:${row.id}`), 'account:minimaxintl/model-c'])
  assert.equal(projected[0].contextWindow, 200000)
  assert.equal(projected[0].vision, true)
  assert.ok(projected.every(row => !Object.hasOwn(row, 'access_token')))
  assert.equal(ACCOUNT_CHANNEL_PROVIDERS.length, 11)
  console.log('ok account metadata is whitelisted, capability-preserving and credential-free')

  const expiredAccounts = [
    { id: 'a', provider: 'trae', enabled: true, refreshable: false, credentialRef: 'private-reference', access_token: 'private-token' },
    { id: 'b', provider: 'trae', enabled: true, refreshable: false },
    ...['loomy', 'opencode', 'cline'].map(provider => ({ id: provider, provider, enabled: true, refreshable: false })),
  ]
  const dead = channelAuthSnapshot(expiredAccounts)
  assert.deepEqual([...dead.needsReauth], ['trae'])
  assert.deepEqual(Object.keys(dead.accounts[0]).sort(), ['enabled', 'id', 'needsReauth', 'provider'])
  assert.ok(dead.accounts.filter(row => row.provider !== 'trae').every(row => row.needsReauth === false))
  const international = channelAuthSnapshot([{ id: 'intl', provider: 'minimaxintl', enabled: true, refreshable: false }])
  assert.equal(international.needsReauth.has('minimaxintl'), true)
  const authFixture = setup(async () => { throw new Error('unusable lane must not dispatch') })
  authFixture.setRows([{ id: 'trae/model', needsReauth: dead.needsReauth.has('trae') }])
  assert.equal(authFixture.runtime.catalog.find(row => row.id === 'account:trae/model').needsReauth, true)
  assert.ok(!Object.values(authFixture.runtime.state().membership).flat().includes('account:trae/model'))
  const partialAuth = channelAuthSnapshot(expiredAccounts.map(row => row.id === 'b' ? { ...row, refreshable: true } : row))
  assert.equal(partialAuth.needsReauth.has('trae'), false)
  authFixture.setRows([{ id: 'trae/model', needsReauth: partialAuth.needsReauth.has('trae') }])
  assert.ok(Object.values(authFixture.runtime.state().membership).flat().includes('account:trae/model'))
  assert.equal(channelAuthSnapshot(expiredAccounts.map(row => row.id === 'b' ? { ...row, enabled: false, refreshable: true } : row)).needsReauth.has('trae'), true)
  console.log('ok #716: lane-wide OAuth reauth excludes dead accounts, keeps partial lanes and access-only channels routable')

  let listed = [], dispatched
  const host = createAccountChannelBridge({
    listModels: async provider => { listed.push(provider); return ['qoder', 'minimaxintl'].includes(provider) ? [{ id: 'model-a', name: 'A', inputModalities: ['text', 'image'] }] : [] },
    resolveModelInfo: async () => ({ context: { contextWindow: 200000 }, defaultMaxTokens: 32000 }),
    async *stream(options) { dispatched = options; yield { type: 'finish', reason: { kind: 'stop' } } },
  })
  await host.refresh()
  assert.deepEqual(listed, ACCOUNT_CHANNEL_PROVIDERS)
  await host.complete(input('qoder/model-a'), () => {})
  assert.equal(dispatched.provider, 'qoder')
  assert.equal(dispatched.model, 'model-a')
  assert.equal(dispatched.sessionId, 'fixture-session')
  await host.complete(input('minimaxintl/model-a'), () => {})
  assert.equal(dispatched.provider, 'minimaxintl')
  assert.equal(dispatched.model, 'model-a')
  const tools = [{ name: 'lookup', parameters: { type: 'object' } }]
  await host.complete({ ...input('qoder/model-a'), tools, toolChoice: 'none' }, () => {})
  assert.equal(dispatched.tools, undefined)
  for (const toolChoice of ['required', { type: 'function', function: { name: 'lookup' } }]) {
    const previous = dispatched
    await assert.rejects(host.complete({ ...input('qoder/model-a'), tools, toolChoice }, () => {}), error => error.code === 'CLIENT_ERROR' && error.status === 400)
    assert.equal(dispatched, previous, 'unsupported tool constraints must not reach the provider')
  }
  host.dispose()
  assert.equal(host.catalog().length, 0)
  console.log('ok host bridge dispatches the native provider exactly once without recursive OFM routing')

  let oauthAccounts = [{ id: 'qoder-a', provider: 'qoder', enabled: true, refreshable: false }]
  const oauthHost = createAccountChannelBridge({ listModels: async provider => provider === 'qoder' ? [{ id: 'model' }] : [] }, () => {}, () => oauthAccounts)
  await oauthHost.refresh()
  assert.equal(oauthHost.state().providers.qoder.needsReauth, true)
  assert.equal(oauthHost.catalog()[0].needsReauth, true)
  oauthAccounts = [...oauthAccounts, { id: 'qoder-b', provider: 'qoder', enabled: true, refreshable: true }]
  await oauthHost.refresh()
  assert.equal(oauthHost.catalog()[0].needsReauth, false)
  oauthHost.dispose()
  const refreshingHost = createAccountChannelBridge({ listModels: async provider => {
    if (provider !== 'qoder') return []
    oauthAccounts = [{ id: 'qoder-a', provider: 'qoder', enabled: true, refreshable: false }]
    return [{ id: 'model' }]
  } }, () => {}, () => oauthAccounts)
  await refreshingHost.refresh()
  assert.equal(refreshingHost.catalog()[0].needsReauth, true)
  refreshingHost.dispose()
  console.log('ok #716: DSH host bridge reads the account pool and clears lane reauth when one account recovers')

  const requests = []
  const fixture = setup(async (request, emit) => {
    requests.push(request)
    assert.equal(request.recordUsage, false)
    assert.equal(request.recordTurn, false)
    if (request.model === models[0].id) emit({ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'account quota' } } })
    else success(emit)
  })
  const combo = fixture.runtime.catalog.find(row => row.id === 'combo:accounts')
  assert.deepEqual(combo.combo, models.map(row => `account:${row.id}`))
  assert.equal(combo.contextWindow, 128000)
  const direct = await collect(fixture.runtime.adapter.stream(input()))
  assert.equal(direct.chunks.at(-1).reason.kind, 'stop')
  assert.deepEqual(requests.map(row => row.model), models.map(row => row.id))
  assert.equal(direct.chunks.filter(row => row.type === 'text-delta').length, 1)
  assert.equal(fixture.stats.get().requests, 2)
  assert.equal(fixture.stats.get().logical.turns, 1)
  assert.equal(fixture.stats.get().logical.models['combo:accounts'].turns, 1)
  console.log('ok combo fails over before output, with one physical sample per candidate and one logical turn')

  // Issue #747: the candidate that failed says why in its sample; the one that
  // answered keeps the success shape it always had.
  const [refusedSample, answeredSample] = fixture.stats.get().samples
  assert.deepEqual([refusedSample.model, refusedSample.ok, refusedSample.code, refusedSample.detail],
    [`account:${models[0].id}`, false, 'RATE_LIMIT', 'The provider rate limit was reached.'])
  assert.equal(answeredSample.ok, true)
  assert.deepEqual(['code', 'status', 'detail'].filter(key => Object.hasOwn(answeredSample, key)), [])
  console.log('ok #747: an account-channel failure persists its classified code and fixed detail in the stats sample')

  // #821: Qoder uses different codes than the anonymous lane. Persist the
  // classification, never the raw provider message or credentials.
  for (const [code, status] of [['QUOTA_EXCEEDED', 429], ['AUTH', 401]]) {
    const rejected = setup(async (_request, emit) => emit({ type: 'finish', reason: { kind: 'error',
      failure: { code, status, message: 'private provider detail' } } }))
    await collect(rejected.runtime.adapter.stream(input('account:qoder/model-a')))
    const [sample] = rejected.stats.get().samples
    assert.equal(sample.code, code)
    assert.equal(sample.status, status)
    assert.ok(sample.detail)
    assert.doesNotMatch(JSON.stringify(sample), /private provider detail/)
  }

  const before = fixture.stats.get().requests
  server = await startForwardServer({ config: () => ({ host: '127.0.0.1', port: 0, enabled: true, key: 'fixture-key' }), modelRows: fixture.runtime.publicModelRows, complete: fixture.runtime.complete })
  const response = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: 'Bearer fixture-key', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'combo:accounts', messages: [{ role: 'user', content: 'hello API' }] }),
  })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).choices[0].message.content, 'account answer')
  assert.equal(fixture.stats.get().requests - before, 2)
  assert.equal(fixture.stats.get().logical.turns, 2)
  console.log('ok real OpenAI forward listener executes the same account-channel combo')

  fixture.setRows([...models, { id: 'minimaxintl/model-c', name: 'MiniMax International' }])
  const internationalResponse = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: 'Bearer fixture-key', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'account:minimaxintl/model-c', messages: [{ role: 'user', content: 'hello API' }] }),
  })
  assert.equal(internationalResponse.status, 200)
  assert.equal((await internationalResponse.json()).choices[0].message.content, 'account answer')
  assert.equal(requests.at(-1).model, 'minimaxintl/model-c')
  console.log('ok MiniMax international projects and dispatches through the actual forward listener')

  let calls = 0
  const partial = setup(async (_request, emit) => {
    calls++
    emit({ type: 'text-delta', index: 0, text: 'visible' })
    emit({ type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: 'late fault' } } })
  })
  const failed = await collect(partial.runtime.adapter.stream(input()))
  assert.equal(calls, 1)
  assert.equal(failed.chunks.at(-1).reason.failure.code, 'STREAM_CUT')
  assert.deepEqual(partial.stats.get().samples.map(row => [row.ok, row.code, row.detail, row.upstreamCode]),
    [[false, 'STREAM_CUT', 'The stream ended before the answer was complete.', 'SERVER']],
    'the sample preserves the upstream classification alongside the replay guard classification')
  assert.equal(partial.stats.get().logical.turns, 1)
  console.log('ok delivered output is never replayed or advanced to another provider')

  const abort = new AbortController()
  let cancelled = false
  const hanging = setup((request, _emit) => new Promise(resolve => {
    request.signal.addEventListener('abort', () => { cancelled = true; resolve() }, { once: true })
    setImmediate(() => abort.abort())
  }))
  const cancelledResult = await collect(hanging.runtime.adapter.stream(input('combo:accounts', abort.signal)))
  assert.equal(cancelled, true)
  assert.equal(cancelledResult.chunks.at(-1).reason.kind, 'aborted')
  assert.equal(hanging.stats.get().requests, 1)
  assert.equal(hanging.stats.get().logical.turns, 1)
  console.log('ok cancellation propagates through callback bridge and does not fall through')

  let returnedAbort = false
  const early = setup(async (request, emit) => {
    emit({ type: 'text-delta', index: 0, text: 'visible' })
    await new Promise(resolve => request.signal.addEventListener('abort', () => { returnedAbort = true; resolve() }, { once: true }))
  })
  const iterator = early.runtime.adapter.stream(input())
  assert.equal((await iterator.next()).value.text, 'visible')
  await iterator.return()
  assert.equal(returnedAbort, true)
  assert.equal(early.stats.get().requests, 1)
  assert.deepEqual(early.stats.get().samples.map(row => [row.ok, row.aborted, row.code]), [[false, true, 'ABORTED']])
  assert.equal(early.stats.get().logical.turns, 1)
  assert.equal(early.stats.get().logical.models['combo:accounts'].turns, 1)
  console.log('ok consumer return closes the child and records one physical request and logical turn')

  // An error may already be known while the adapter is still yielding usage.
  // A real cancellation there or at the finish must keep the original failure.
  for (const stop of ['usage', 'signal']) {
    const controller = new AbortController()
    const refused = setup(async (_request, emit) => {
      emit({ type: 'usage', usage: { inputTokens: 7, outputTokens: 2 } })
      emit({ type: 'finish', reason: { kind: 'error', failure: { code: 'CLIENT_ERROR', status: 422 } } })
    })
    const stream = refused.runtime.adapter.stream(input('account:qoder/model-a', controller.signal))
    assert.equal((await stream.next()).value.type, 'usage')
    if (stop === 'signal') {
      assert.equal((await stream.next()).value.reason.kind, 'error')
      controller.abort()
    }
    await stream.return()
    assert.deepEqual(refused.stats.get().samples.map(row => [row.code, row.status, row.aborted, row.input, row.output]),
      [['CLIENT_ERROR', 422, true, 7, 2]])
    assert.equal(refused.stats.get().logical.turns, 1)
  }
  console.log('ok early return and external cancellation preserve usage and the original failure')

  // #1339: an account turn that thinks and then stops without an answer gets
  // the same one continuation from its checkpoint as the free lane.
  const thinkOnly = (emit, ending = { kind: 'stop' }) => {
    emit({ type: 'block-start', index: 0, blockType: 'reasoning' })
    emit({ type: 'reasoning-delta', index: 0, text: 'checkpoint: the answer is 42' })
    emit({ type: 'block-end', index: 0, block: { type: 'reasoning', text: 'checkpoint: the answer is 42' } })
    emit({ type: 'usage', usage: { inputTokens: 100, outputTokens: 16000, reasoningTokens: 16000 } })
    emit({ type: 'finish', reason: ending })
  }
  const recoveryFixture = first => {
    const seen = []
    const fixture = setup(async (request, emit) => {
      seen.push(request)
      if (seen.length === 1) return first(emit)
      success(emit)
    })
    return { ...fixture, seen }
  }
  for (const [label, ending] of [
    ['a normal stop', { kind: 'stop' }],
    ['EMPTY_RESPONSE', { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: 'no answer' } }],
    ['TRAE_REASONING_ONLY', { kind: 'error', failure: { code: 'TRAE_REASONING_ONLY', message: 'reasoning only' } }],
  ]) {
    const recovering = recoveryFixture(emit => thinkOnly(emit, ending))
    const tools = [{ name: 'lookup', parameters: { type: 'object' } }]
    const run = await collect(recovering.runtime.adapter.stream({ ...input(`account:${models[0].id}`), tools, maxTokens: 32000 }))
    assert.equal(recovering.seen.length, 2, `${label}: one continuation is dispatched`)
    const [, continuation] = recovering.seen
    assert.equal(continuation.tools, undefined, `${label}: the continuation cannot call tools`)
    assert.equal(continuation.maxTokens, 8192, `${label}: the continuation uses the recovery budget`)
    const checkpoint = continuation.messages.at(-1).content[0].text
    assert.match(checkpoint, /checkpoint: the answer is 42/, `${label}: the reasoning is sent back as the checkpoint`)
    assert.equal(continuation.messages.length, input().messages.length + 1)
    const last = run.chunks.at(-1)
    assert.equal(last.type, 'finish')
    assert.equal(last.reason.kind, 'stop', `${label}: the turn ends with the recovered answer`)
    assert.equal(run.chunks.filter(row => row.type === 'finish').length, 1, `${label}: the first ending is not forwarded`)
    assert.deepEqual(run.chunks.filter(row => row.type === 'text-delta').map(row => row.text), ['account answer'])
    assert.ok(run.chunks.filter(row => row.type === 'text-delta').every(row => row.index > 0), `${label}: continuation blocks do not reuse the reasoning block index`)
    assert.deepEqual(run.chunks.filter(row => row.type === 'usage').map(row => row.usage),
      [{ inputTokens: 107, outputTokens: 16004, reasoningTokens: 16000 }], `${label}: one usage frame covers both requests`)
    const samples = recovering.stats.get().samples
    assert.deepEqual(samples.map(row => [row.ok, row.recoveryScheduled === true, row.recoveryAttempt === true, row.recovered === true]),
      [[false, true, false, false], [true, false, true, true]])
    assert.equal(samples[0].recoveryId, samples[1].recoveryId)
    assert.equal(recovering.stats.get().logical.turns, 1)
    assert.equal(recovering.stats.get().logical.recovered, 1)
  }
  console.log('ok #1339: a reasoning-only account turn continues once from its checkpoint')

  const pictured = recoveryFixture(emit => thinkOnly(emit))
  const image = { type: 'image', data: 'A'.repeat(3_000_000), mimeType: 'image/png' }
  await collect(pictured.runtime.adapter.stream({ ...input(`account:${models[0].id}`), messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, image] }] }))
  assert.equal(pictured.seen.length, 2, 'inline image bytes do not count as checkpoint text')
  assert.equal(pictured.seen[1].messages[0].content[1], image, 'the continuation still carries the original image')
  console.log('ok #1339: a conversation with an inline image still continues')

  let exhaustedCalls = 0
  const exhausted = setup(async (_request, emit) => {
    if (++exhaustedCalls === 1) return thinkOnly(emit)
    emit({ type: 'reasoning-delta', index: 0, text: 'still thinking' })
    emit({ type: 'finish', reason: { kind: 'stop' } })
  })
  const exhaustedRun = await collect(exhausted.runtime.adapter.stream(input(`account:${models[0].id}`)))
  assert.equal(exhausted.stats.get().requests, 2, 'only one continuation is attempted')
  assert.equal(exhaustedRun.chunks.at(-1).reason.failure.code, 'STREAM_CUT', 'a spent turn is not handed back for a blind replay')
  assert.deepEqual(exhaustedRun.chunks.filter(row => row.type === 'usage').map(row => row.usage),
    [{ inputTokens: 100, outputTokens: 16000, reasoningTokens: 16000 }], 'the first request is still billed when the continuation reports no usage')
  console.log('ok #1339: a continuation that still has no answer fails without another retry')

  // #1402/#1298: a visible account answer cut by max_tokens is continued once
  // with a fresh bounded allowance; a second cut stays a partial answer.
  const answerPart = (emit, ending = { kind: 'max-tokens' }) => {
    emit({ type: 'block-start', index: 0, blockType: 'text' })
    emit({ type: 'text-delta', index: 0, text: 'ACCOUNT_PART_ONE ' })
    emit({ type: 'block-end', index: 0, block: { type: 'text', text: 'ACCOUNT_PART_ONE ' } })
    emit({ type: 'usage', usage: { inputTokens: 10, outputTokens: 16000 } })
    emit({ type: 'finish', reason: ending })
  }
  const cutFixture = second => {
    const seen = []
    const fixture = setup(async (request, emit) => {
      seen.push(request)
      if (seen.length === 1) return answerPart(emit)
      if (second === 'stop') return success(emit)
      if (second === 'empty') return emit({ type: 'finish', reason: { kind: 'stop' } })
      emit({ type: 'text-delta', index: 0, text: 'ACCOUNT_PART_TWO' })
      emit({ type: 'usage', usage: { inputTokens: 11, outputTokens: 8192 } })
      emit({ type: 'finish', reason: { kind: 'max-tokens' } })
    })
    return { ...fixture, seen }
  }
  const cut = cutFixture('stop')
  const cutRun = await collect(cut.runtime.adapter.stream({ ...input(`account:${models[0].id}`), maxTokens: 32000 }))
  assert.equal(cut.seen.length, 2, 'one answer continuation is dispatched')
  assert.equal(cut.seen[1].maxTokens, 8192, 'the continuation uses the recovery output budget, not an exhausted remainder')
  assert.equal(cut.seen[1].tools, undefined, 'the continuation cannot call tools')
  assert.match(JSON.stringify(cut.seen[1].messages), /ACCOUNT_PART_ONE/)
  assert.match(JSON.stringify(cut.seen[1].messages), /Continue exactly where/)
  assert.equal(cutRun.chunks.at(-1).reason.kind, 'stop')
  assert.equal(cut.stats.get().samples[0].recoveryScheduled, true)
  assert.equal(cut.stats.get().samples[0].code, 'OUTPUT_LIMIT')
  console.log('ok #1402: an account answer cut by max_tokens continues once with a fresh budget')
  const cutAgain = cutFixture('length')
  const cutAgainRun = await collect(cutAgain.runtime.adapter.stream({ ...input(`account:${models[0].id}`), maxTokens: 32000 }))
  assert.equal(cutAgain.seen.length, 2, 'never more than one continuation')
  assert.equal(cutAgainRun.chunks.at(-1).reason.kind, 'max-tokens', 'a still-cut continuation is a partial answer, not STREAM_CUT')
  assert.equal(cutAgainRun.chunks.at(-1).reason.failure, undefined)
  assert.equal(cutAgain.stats.get().logical.recovered, 0, 'a still-cut turn was not fully recovered')
  assert.notEqual(cutAgain.stats.get().samples[1].recovered, true)
  const cutText = cutAgainRun.chunks.filter(row => row.type === 'text-delta').map(row => row.text).join('')
  assert.match(cutText, /ACCOUNT_PART_ONE /)
  assert.match(cutText, /ACCOUNT_PART_TWO/)
  console.log('ok #1402: a second account length ending keeps the delivered text and reports max-tokens')
  const empty = cutFixture('empty')
  const emptyRun = await collect(empty.runtime.adapter.stream({ ...input(), maxTokens: 32000 }))
  assert.equal(empty.seen.length, 2, 'an empty continuation cannot replay the first answer or switch models')
  assert.equal(emptyRun.chunks.at(-1).reason.failure?.code, 'STREAM_CUT')
  assert.equal(empty.stats.get().logical.recovered, 0)
  assert.equal(emptyRun.chunks.find(row => row.type === 'usage').usage.outputTokens, 16000)
  console.log('ok #1402: an empty continuation cannot inherit the first segment’s answer')
  for (const maxTokens of [16000, 17000]) {
    const limited = cutFixture('stop')
    const run = await collect(limited.runtime.adapter.stream({ ...input(`account:${models[0].id}`), maxTokens }))
    assert.deepEqual(limited.seen.map(row => row.maxTokens), maxTokens === 16000 ? [16000] : [17000, 1000])
    assert.equal(run.chunks.at(-1).reason.kind, maxTokens === 16000 ? 'max-tokens' : 'stop')
  }
  console.log('ok #1402: a lower caller budget caps or skips the account continuation')
  const disabled = recoveryFixture(emit => thinkOnly(emit, { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: 'no answer' } }))
  disabled.settings.update({ streamRecovery: false })
  const disabledRun = await collect(disabled.runtime.adapter.stream(input(`account:${models[0].id}`)))
  assert.equal(disabled.seen.length, 1)
  assert.equal(disabledRun.chunks.at(-1).reason.failure.code, 'STREAM_CUT')
  const answeredFirst = recoveryFixture(emit => {
    emit({ type: 'reasoning-delta', index: 0, text: 'thinking' })
    emit({ type: 'tool-call-delta', index: 1, id: 'call-1', name: 'lookup', argumentsDelta: '{}' })
    emit({ type: 'finish', reason: { kind: 'tool-calls' } })
  })
  await collect(answeredFirst.runtime.adapter.stream(input(`account:${models[0].id}`)))
  assert.equal(answeredFirst.seen.length, 1, 'a turn with a tool call is not reasoning-only')
  const otherFault = recoveryFixture(emit => thinkOnly(emit, { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'quota' } }))
  const otherRun = await collect(otherFault.runtime.adapter.stream(input(`account:${models[0].id}`)))
  assert.equal(otherFault.seen.length, 1, 'other provider failures keep their own handling')
  assert.equal(otherRun.chunks.at(-1).reason.failure.code, 'RATE_LIMIT')
  console.log('ok #1339: recovery stays off when disabled, after a tool call, or for unrelated failures')


  // Exercise the public adapter and the host's published retry contract, using
  // only the synthetic account runtime. A spent turn must not move to a second
  // combo candidate, either (that would reset the whole turn's budget).
  const guarded = async ({ label, usage, maxTokens = 32000, settings, context, delay, checkpoint, ending }) => {
    let calls = 0
    const fixture = setup(async (_request, emit) => {
      calls++
      if (calls > 1) return success(emit)
      emit({ type: 'reasoning-delta', index: 0, text: checkpoint ?? 'spent checkpoint' })
      if (usage !== undefined) emit({ type: 'usage', usage })
      if (delay) await new Promise(resolve => setTimeout(resolve, delay))
      emit({ type: 'finish', reason: ending ?? { kind: 'stop' } })
    })
    if (settings !== undefined) fixture.settings.update({ streamRecovery: settings })
    if (context) fixture.setRows(models.map(row => ({ ...row, context_window: context })))
    const policy = fixture.runtime.adapter.providerRetryPolicy()
    let hostCalls = 0
    let finish
    do {
      hostCalls++
      const run = await collect(fixture.runtime.adapter.stream({ ...input(), maxTokens }))
      assert.equal(run.chunks.filter(row => row.type === 'finish').length, 1, label)
      finish = run.chunks.at(-1).reason
    } while (finish.kind === 'error' && policy.retryableCodes.includes(finish.failure.code) && hostCalls <= policy.maxRetries)
    assert.equal(finish.kind, 'error', label)
    assert.equal(finish.failure.code, 'STREAM_CUT', label)
    assert.equal(hostCalls, 1, label)
    assert.equal(calls, 1, label)
    assert.equal(fixture.stats.get().samples.filter(row => row.ok).length, 0, label)
  }
  for (const scenario of [
    { label: 'missing usage frame' },
    { label: 'unknown output', usage: { inputTokens: 42 } },
    { label: 'negative output', usage: { outputTokens: -1 } },
    { label: 'exhausted budget', maxTokens: 16000, usage: { outputTokens: 16000 } },
    { label: 'context too small', context: 1024, usage: { outputTokens: 1 } },
    { label: 'checkpoint limit', settings: { checkpointLimit: 5 }, usage: { outputTokens: 1 } },
    { label: 'deadline expired', settings: { totalTimeoutMs: 5 }, delay: 20, usage: { outputTokens: 1 } },
    { label: 'recovery disabled', settings: false, usage: { outputTokens: 1 } },
    { label: 'no safe retry for explicit empty', usage: { inputTokens: 3 }, ending: { kind: 'error', failure: { code: 'EMPTY_RESPONSE' } } },
  ]) await guarded(scenario)
  console.log('ok spent account turn reports one non-retryable failure without another physical request')


  // A continuation that never finishes must actually be cancelled, not just
  // checked against the clock before dispatch. Keep one watchdog for the test.
  let clockCalls = 0
  let clockCancelled = false
  const stalls = setup(async (request, emit) => {
    if (++clockCalls === 1) return thinkOnly(emit)
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 1000)
      request.signal.addEventListener('abort', () => { clockCancelled = true; clearTimeout(timer); resolve() }, { once: true })
    })
  })
  stalls.settings.update({ streamRecovery: { maxContinuationMs: 15 } })
  const timed = await collect(stalls.runtime.adapter.stream(input()))
  assert.equal(clockCancelled, true)
  assert.equal(clockCalls, 2, 'the combo must not start a different account after the deadline')
  assert.equal(timed.chunks.at(-1).reason.failure.code, 'STREAM_CUT')
  assert.equal(stalls.runtime.adapter.providerRetryPolicy().retryableCodes.includes('STREAM_CUT'), false)
  assert.equal(stalls.stats.get().samples.filter(row => row.ok).length, 0)
  console.log('ok stalled account continuation is cancelled without a host or combo replay')

  const budgets = []
  const budgeted = setup(async (request, emit) => { budgets.push(request.maxTokens); success(emit) })
  budgeted.settings.update({ defaultMaxTokens: 1234 })
  for (const maxTokens of [undefined, 2500, 999999]) {
    await budgeted.runtime.complete({ model: 'combo:accounts', messages: input().messages, maxTokens }, () => {})
  }
  assert.deepEqual(budgets, [1234, 2500, 32000])
  console.log('ok native account combos honor the global default, explicit request and provider output ceiling')

  fixture.setRows([models[1]])
  assert.deepEqual(fixture.runtime.catalog.find(row => row.id === 'combo:accounts').combo, [`account:${models[1].id}`])
  fixture.setRows([])
  assert.ok(!fixture.runtime.catalog.some(row => row.accountChannel))
  const unavailable = fixture.runtime.catalog.find(row => row.id === 'combo:accounts')
  assert.equal(unavailable.available, false)
  assert.deepEqual(unavailable.combo, [])
  assert.ok(!Object.values(fixture.runtime.state().membership).flat().includes(unavailable.id))
  assert.ok(!fixture.runtime.publicModelRows().some(row => row.id === unavailable.id))
  fixture.setRows([models[1]])
  assert.ok(fixture.runtime.publicModelRows().some(row => row.id === unavailable.id))
  console.log('ok disabling/removing accounts keeps the saved combo visible with no stale candidates')
} finally {
  await server?.close()
  for (const runtime of runtimes) runtime.dispose()
  for (const store of stores) store.dispose()
  fs.rmSync(scratch, { recursive: true, force: true })
}
