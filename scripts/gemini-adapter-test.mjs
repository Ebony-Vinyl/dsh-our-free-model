import assert from 'node:assert/strict'
import fs from 'node:fs'
import { getEventListeners } from 'node:events'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const llmKernel = `data:text/javascript,${encodeURIComponent(`
export * from ${JSON.stringify(kernel)}
export class LlmError extends Error {
  constructor(message, code, options) {
    super(message, options)
    this.code = code
    this.failure = { message, code, ...options }
  }
}`)}`
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-llm') return { url: llmKernel, shortCircuit: true }
    if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
    if (context.parentURL?.startsWith(sourceRoot) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (!url.startsWith(sourceRoot) || !url.endsWith('.ts')) return nextLoad(url, context)
    return {
      format: 'module', shortCircuit: true,
      source: ts.transpileModule(fs.readFileSync(fileURLToPath(url), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        fileName: fileURLToPath(url),
      }).outputText,
    }
  },
})
const savedFetch = globalThis.fetch
const savedLimit = process.env.DSH_GEMINI_MAX_CONCURRENT
const savedChain = process.env.DSH_GEMINI_MODEL_CHAIN
globalThis.fetch = async () => { throw new Error('external network disabled in Gemini fixtures') }
process.env.DSH_GEMINI_MAX_CONCURRENT = '2'
delete process.env.DSH_GEMINI_MODEL_CHAIN

const { GeminiAdapter } = await import('../vendor/channel-pack/src/gemini-adapter.ts')
const { geminiModelSpec, GEMINI_FALLBACK_MODELS, GEMINI_ALTERNATE_MODEL_IDS } = await import('../vendor/channel-pack/src/gemini.ts')
const { geminiStreamGate, StreamGate } = await import('../vendor/channel-pack/src/gemini-gate.ts')
const { geminiModelHealth, GeminiModelHealth, buildModelChain } = await import('../vendor/channel-pack/src/gemini-models.ts')
const options = {
  model: 'gemini-3.8-flash',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }],
}
const credential = id => ({ access_token: `fixture-${id}`, expiry: '2099-01-01T00:00:00Z' })
const makePool = () => {
  const rows = ['a', 'b', 'c'].map(id => ({ entry: { id, enabled: true }, credential: credential(id) }))
  const limits = [], selections = []
  return {
    limits, selections,
    findAccountIdByCredential: async (provider, token) => rows.find(row => row.credential.access_token === token)?.entry.id ?? '',
    getAvailableAccount: async (provider, model, tried = new Set()) => {
      selections.push({ provider, model })
      return rows.find(row => !tried.has(row.entry.id)) ?? null
    },
    updateModelRateLimit: async (...args) => { limits.push(args) },
  }
}
const adapter = (fetchImpl, extra = {}) => new GeminiAdapter({
  credentialRef: 'fixture', resolveCredential: async () => credential('a'), refresh: async () => {},
  project: 'fixture-project', fetchImpl, ...extra,
})
const ok = () => new Response('data: {"response":{"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}}\n\n', {
  headers: { 'content-type': 'text/event-stream' },
})
const collect = async stream => { const chunks = []; for await (const chunk of stream) chunks.push(chunk); return chunks }
const nextTurn = () => new Promise(resolve => setImmediate(resolve))
const bounded = async promise => {
  let timer
  try {
    return await Promise.race([promise, new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Gemini fixture did not settle')), 1000)
    })])
  } finally { clearTimeout(timer) }
}
let passed = 0, failed = 0
const test = async (name, run) => {
  for (const id of geminiModelHealth.cooling()) geminiModelHealth.clear(id)
  try { await run(); passed++; console.log(`ok ${name}`) }
  catch (error) { failed++; console.error(`FAIL ${name}: ${error.stack}`) }
}

try {
  await test('all public aliases use the tiered wire id with independent effort budgets', async () => {
    assert.deepEqual(GEMINI_FALLBACK_MODELS.map(row => row.id), ['gemini-3.8-flash'])
    for (const alias of ['', '-low', '-medium', '-high', '-tiered']) {
      for (const [effort, budget] of [['low', 1000], ['medium', 4000], ['high', 10000], ['tiered', -1]]) {
        const model = `gemini-3.8-flash${alias}`
        const spec = geminiModelSpec(model, effort)
        assert.equal(spec.upstream, 'gemini-3.8-flash-tiered')
        assert.equal(spec.thinkingBudget, budget)
        await collect(adapter(async (url, init) => {
          const wire = JSON.parse(init.body)
          assert.equal(wire.model, 'gemini-3.8-flash-tiered')
          const thinking = wire.request.generationConfig.thinkingConfig
          assert.equal(thinking.includeThoughts, true)
          assert.equal(thinking.thinkingBudget, budget === -1 ? undefined : budget)
          return ok()
        }).stream({ ...options, model, reasoningEffort: effort }))
      }
    }
  })

  await test('unknown and internal fallback models stay outside the public catalog', async () => {
    let requests = 0
    const instance = adapter(async () => { requests++; return ok() })
    for (const model of ['unknown', ...GEMINI_ALTERNATE_MODEL_IDS]) {
      await assert.rejects(collect(instance.stream({ ...options, model })), error => error.code === 'INVALID_REQUEST')
    }
    assert.equal(requests, 0)
  })

  await test('404 retries one endpoint then preserves the error without account or model penalties', async () => {
    for (const text of ['Requested entity was not found', 'resource_exhausted Invalid signature']) {
      const pool = makePool(), requests = []
      await assert.rejects(collect(adapter(async (url, init) => {
        requests.push({ url, model: JSON.parse(init.body).model, token: init.headers.get('authorization') })
        return new Response(text, { status: 404 })
      }, { accountPool: pool }).stream(options)), error => error.code === 'SERVER'
        && error.failure.status === 404 && error.message.includes(text))
      assert.equal(requests.length, 2)
      assert.notEqual(requests[0].url, requests[1].url)
      assert.deepEqual(requests.map(row => row.model), ['gemini-3.8-flash-tiered', 'gemini-3.8-flash-tiered'])
      assert.deepEqual(requests.map(row => row.token), ['Bearer fixture-a', 'Bearer fixture-a'])
      assert.deepEqual(pool.limits, [])
      assert.deepEqual(pool.selections, [])
      assert.deepEqual(geminiModelHealth.cooling(), [])
    }
  })

  await test('model capacity failure falls back on the same account', async () => {
    const pool = makePool(), models = []
    await collect(adapter(async (url, init) => {
      const model = JSON.parse(init.body).model
      models.push(model)
      return model === 'gemini-3.8-flash-tiered'
        ? new Response('No capacity available for model', { status: 503 }) : ok()
    }, { accountPool: pool }).stream(options))
    assert.deepEqual(models, ['gemini-3.8-flash-tiered', 'gemini-3-flash'])
    assert.deepEqual(pool.limits, [])
    assert.deepEqual(pool.selections, [])
    const health = new GeminiModelHealth(20)
    health.penalise('gemini-3.8-flash', 10)
    assert.equal(health.isCoolingDown('gemini-3.8-flash', 29), true)
    assert.equal(health.isCoolingDown('gemini-3.8-flash', 30), false)
    assert.equal(buildModelChain('gemini-3.8-flash-high', health)[0], 'gemini-3.8-flash')
  })

  await test('account 429 resets the model cursor so B first retries the preferred model', async () => {
    const pool = makePool(), requests = []
    await collect(adapter(async (url, init) => {
      const model = JSON.parse(init.body).model, token = init.headers.get('authorization')
      requests.push({ model, token })
      if (token === 'Bearer fixture-a') return new Response('account quota exhausted', { status: 429 })
      return model === 'gemini-3.8-flash-tiered' ? ok() : new Response('No capacity available', { status: 503 })
    }, { accountPool: pool }).stream(options))
    const replacement = requests.filter(row => row.token === 'Bearer fixture-b')
    assert.deepEqual(replacement, [{ model: 'gemini-3.8-flash-tiered', token: 'Bearer fixture-b' }])
    assert.equal(pool.limits.length, 1)
    assert.equal(pool.limits[0][0], 'a')
    assert.equal(pool.limits[0][1], options.model)
    assert.equal(pool.selections.length, 1)
  })

  await test('expired credentials refresh the account that supplied the token', async () => {
    const pool = makePool(), refreshes = []
    let current = { ...credential('b'), expiry: '2000-01-01T00:00:00Z' }
    await collect(adapter(async () => ok(), {
      accountPool: pool, resolveCredential: async () => current,
      refresh: async id => { refreshes.push(id); current = credential('b') },
    }).stream(options))
    assert.deepEqual(refreshes, ['b'])
  })

  await test('concurrency defaults and environment overrides keep a finite positive capacity', async () => {
    for (const [raw, expected] of [['', 2], ['invalid', 2], ['0', 2], ['-1', 2], ['3', 3]]) {
      process.env.DSH_GEMINI_MAX_CONCURRENT = raw
      assert.equal(new StreamGate().capacity, expected)
    }
    process.env.DSH_GEMINI_MAX_CONCURRENT = '2'
    for (const limit of [0, Number.NaN, Number.POSITIVE_INFINITY]) {
      const gate = new StreamGate(limit), release = await bounded(gate.acquire())
      release(); release()
      assert.equal(gate.inFlight, 0)
    }
  })

  await test('gate honors its ceiling, FIFO admission and idempotent release', async () => {
    const gate = new StreamGate(2), order = []
    const releaseFirst = await gate.acquire(), releaseSecond = await gate.acquire()
    const third = gate.acquire().then(release => { order.push('third'); return release })
    const fourth = gate.acquire().then(release => { order.push('fourth'); return release })
    await nextTurn()
    assert.deepEqual(order, [])
    assert.equal(gate.inFlight, 2)
    releaseFirst(); releaseFirst()
    const releaseThird = await bounded(third)
    assert.deepEqual(order, ['third'])
    assert.equal(gate.inFlight, 2)
    releaseSecond()
    const releaseFourth = await bounded(fourth)
    assert.deepEqual(order, ['third', 'fourth'])
    releaseThird(); releaseFourth()
    assert.equal(gate.inFlight, 0)
  })

  await test('aborted callers never acquire a slot and queued cancellation removes listeners', async () => {
    const gate = new StreamGate(1), stopped = new AbortController()
    stopped.abort(new DOMException('fixture stop', 'AbortError'))
    await assert.rejects(gate.acquire(stopped.signal), error => error === stopped.signal.reason)
    assert.equal(gate.inFlight, 0)
    const releaseFirst = await gate.acquire(), queued = new AbortController(), admitted = new AbortController()
    const aborted = assert.rejects(bounded(gate.acquire(queued.signal)), error => error === queued.signal.reason)
    const next = gate.acquire(admitted.signal)
    assert.equal(getEventListeners(queued.signal, 'abort').length, 1)
    queued.abort(new DOMException('fixture queued stop', 'AbortError'))
    await aborted
    assert.equal(getEventListeners(queued.signal, 'abort').length, 0)
    assert.equal(gate.inFlight, 1)
    releaseFirst()
    const releaseNext = await bounded(next)
    assert.equal(getEventListeners(admitted.signal, 'abort').length, 0)
    admitted.abort()
    assert.equal(gate.inFlight, 1)
    releaseNext()
    assert.equal(gate.inFlight, 0)
  })

  await test('a queued adapter aborts before other streams release slots and makes no fetch', async () => {
    const releaseFirst = await geminiStreamGate.acquire(), releaseSecond = await geminiStreamGate.acquire()
    const controller = new AbortController()
    let requests = 0
    const stream = adapter(async () => { requests++; return ok() }).stream({ ...options, signal: controller.signal })
    const pending = assert.rejects(bounded(stream.next()), error => error === controller.signal.reason)
    try {
      await nextTurn()
      controller.abort(new DOMException('fixture stop', 'AbortError'))
      await pending
      assert.equal(requests, 0)
      assert.equal(geminiStreamGate.inFlight, 2)
    } finally {
      releaseFirst(); releaseSecond()
      await stream.return()
    }
    assert.equal(geminiStreamGate.inFlight, 0)
  })

  await test('separate adapter instances share slots until consumers end their streams', async () => {
    let requests = 0
    const makeStream = () => adapter(async () => { requests++; return ok() }).stream(options)
    const first = makeStream(), second = makeStream(), third = makeStream()
    try {
      await first.next(); await second.next()
      const pending = third.next()
      await nextTurn()
      assert.equal(requests, 2)
      assert.equal(geminiStreamGate.inFlight, 2)
      await first.return()
      await bounded(pending)
      assert.equal(requests, 3)
      assert.equal(geminiStreamGate.inFlight, 2)
    } finally { await first.return(); await second.return(); await third.return() }
    assert.equal(geminiStreamGate.inFlight, 0)
  })

  await test('transport, HTTP, empty-body, parser failures and normal completion release slots', async () => {
    for (const variant of ['transport', 'http', 'empty', 'parser', 'success']) {
      const stream = adapter(async () => {
        if (variant === 'transport') throw new Error('fixture transport')
        if (variant === 'http') return new Response('invalid', { status: 400 })
        if (variant === 'empty') return new Response(null)
        if (variant === 'parser') return new Response(new ReadableStream({ start(body) { body.error(new Error('fixture parser')) } }))
        return ok()
      }).stream(options)
      if (variant === 'success') await collect(stream)
      else await assert.rejects(collect(stream))
      assert.equal(geminiStreamGate.inFlight, 0, variant)
    }
  })
} finally {
  globalThis.fetch = savedFetch
  if (savedLimit === undefined) delete process.env.DSH_GEMINI_MAX_CONCURRENT
  else process.env.DSH_GEMINI_MAX_CONCURRENT = savedLimit
  if (savedChain === undefined) delete process.env.DSH_GEMINI_MODEL_CHAIN
  else process.env.DSH_GEMINI_MODEL_CHAIN = savedChain
  hooks.deregister()
}
console.log(`Gemini adapter: ${passed} passed, ${failed} failed`)
process.exitCode = failed ? 1 : 0
