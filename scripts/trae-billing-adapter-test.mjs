import assert from 'node:assert/strict'

// Use the real gateway converter and TraeAdapter with an in-memory SOLO stream.
export async function verifyTraeBillingAdapter(TraeAdapter) {
  const { toGenerateOptions } = await import('../vendor/channel-pack/src/openai-gateway/messages.ts')
  const { signal } = new AbortController()
  const request = { model: 'trae/glm-5', user: 'shared-user', messages: [
    { role: 'system', content: 'shared prefix' }, { role: 'user', content: 'test' },
  ] }
  const options = await toGenerateOptions(request, signal)
  const first = [], bills = []
  let mismatch = false, cached = 0, fail = false
  const totals = new Map()
  const adapter = new TraeAdapter({
    credentialRef: 'FIXTURE',
    resolveCredential: async () => ({ uid: 'fixture', access_token: 'fixture', refresh_token: '', machine_id: 'fixture', device_id: 'fixture' }),
    refresh: async () => assert.fail('unexpected refresh'),
    fetchImpl: async (url, init) => {
      const { session_id: id } = JSON.parse(init.body)
      if (url.endsWith('/get_session_usage')) {
        bills.push(id)
        if (fail) return new Response('busy', { status: 429 })
        const n = (totals.get(id) ?? 0) + 1
        totals.set(id, n)
        return Response.json({ user_usage_group_by_session: { session_id: id,
          extra_info: { input_token: n * 100, cache_read_token: n === 1 ? 60 : 90 } } })
      }
      first.push(id)
      return new Response([
        ['metadata', { session_id: mismatch ? 'different-session' : id }],
        ['output', { response: 'hello' }],
        ['token_usage', { prompt_tokens: 100, completion_tokens: 8, cache_read_input_tokens: cached }],
        ['done', { finish_reason: 'stop' }],
      ].map(([event, data]) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n').join(''),
      { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  async function turn(input) {
    const chunks = []
    for await (const chunk of adapter.stream(input)) chunks.push(chunk)
    assert.equal(chunks.at(-1).type, 'finish')
    const usage = chunks.filter(chunk => chunk.type === 'usage')
    assert.equal(usage.length, 1)
    assert.equal(usage[0].usage.totalTokens, 108)
    return usage[0].usage
  }
  const stable = await toGenerateOptions({ ...request, session_id: 'conversation' }, signal)
  const stream = adapter.stream(stable)[Symbol.asyncIterator]()
  try {
    let next
    do { next = await stream.next() } while (!next.done && next.value.type !== 'text-delta')
    assert.ok(!next.done, 'stream the first text before querying billing')
    assert.equal(bills.length, 0)
    const overlap = await turn(stable)
    assert.equal(overlap.cacheReadTokens, 60)
    assert.notEqual(first[1], first[0], 'overlapping turns must not use the same cumulative bill')
    const rest = []
    for await (const chunk of stream) rest.push(chunk)
    assert.equal(rest.find(chunk => chunk.type === 'usage').usage.cacheReadTokens, 60)
  } finally { await stream.return() }
  assert.deepEqual(await turn(stable), { inputTokens: 70, outputTokens: 8, cacheReadTokens: 30, totalTokens: 108 })
  assert.equal(first[0], first[2])
  await Promise.all([turn(options), turn(options)])
  assert.deepEqual(first.slice(3), [undefined, undefined], 'an OpenAI user or common system prompt must not create a billing session')
  assert.equal(bills.length, 3, 'requests without a session keep their original wire format and skip billing')
  for (const sessionId of ['standalone:shared', 'forward:shared']) {
    await turn({ ...options, sessionId })
    await turn({ ...options, sessionId })
    const [a, b] = first.slice(-2)
    assert.ok(a && b && a !== b && a !== sessionId && b !== sessionId, 'synthetic channel IDs are not conversations')
    assert.deepEqual(bills.slice(-2), [a, b])
  }
  assert.equal(bills.length, 7)
  assert.equal((await toGenerateOptions({ ...request, model: 'qoder/demo', session_id: 'unused' }, signal)).sessionId, undefined)
  mismatch = true
  assert.equal((await turn(stable)).cacheReadTokens, undefined)
  mismatch = false
  await turn({ ...stable, purpose: 'compaction' })
  assert.equal(first.at(-1), undefined)
  cached = 70
  assert.equal((await turn(stable)).cacheReadTokens, 70)
  assert.equal(bills.length, 7, 'mismatches, compaction and reported hits must not trigger lookups')
  cached = 0
  fail = true
  assert.equal((await turn(stable)).inputTokens, 100)
  assert.equal(bills.length, 8, 'a failed lookup must not retry on 429')
  console.log('ok  TRAE billing: streaming, overlapping calls, gateway isolation, metadata, compaction and fallback')
}
