/** Offline: a channel model must be testable by the id the console lists it under. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createModelRuntime, createRuntimeStores } from '../src/core/runtime.js'
import { modelAvailability } from '../src/model-test.js'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-account-model-test-'))
const logger = { warn() {}, info() {} }
const stores = []
const runtimes = []

// A raccoon-shaped row: the worker hands its menu back inside reasoning.efforts,
// and its own level ids are on/off — 'balanced' is not one of them.
const crippled = {
  id: 'raccoon/sn-glm-5-3',
  name: 'GLM 5.3',
  reasoning: { efforts: [{ id: 'on', name: 'On' }, { id: 'off', name: 'Off' }], default: 'off', openai_efforts: [] },
}
const plain = { id: 'qodercn/GLM-5.3-Flash', name: 'GLM 5.3 Flash' }
const rows = [crippled, plain]

const dispatched = []
const reply = (_request, emit) => {
  emit({ type: 'block-start', index: 0, blockType: 'text' })
  emit({ type: 'text-delta', index: 0, text: 'OK' })
  emit({ type: 'block-end', index: 0, block: { type: 'text', text: 'OK' } })
  emit({ type: 'usage', usage: { inputTokens: 7, outputTokens: 2 } })
  emit({ type: 'finish', reason: { kind: 'stop' } })
  return { ok: true }
}
const setup = (complete = reply) => {
  const store = createRuntimeStores({ dataDir: path.join(scratch, crypto.randomUUID()), logger })
  stores.push(store)
  const runtime = createModelRuntime({
    ...store, logger,
    accountChannelRuntime: {
      catalog: () => rows,
      complete(request, emit) {
        dispatched.push(request)
        return complete(request, emit)
      },
    },
  })
  runtimes.push(runtime)
  return { store, runtime }
}

let failures = 0
const check = async (name, run) => {
  try { await run(); console.log('ok   ' + name) }
  catch (error) { failures++; console.log('FAIL ' + name + ': ' + error.stack) }
}

try {
  const fixture = setup()

  await check('a channel row keeps its declared menu through the account bridge', async () => {
    const entry = fixture.runtime.catalog.find(row => row.id === 'account:raccoon/sn-glm-5-3')
    assert.ok(entry, 'the bridge must project the channel row')
    assert.equal(entry.reasoning, true)
    assert.deepEqual(entry.efforts, ['on', 'off'], 'the menu lives in reasoning.efforts')
    assert.equal(entry.effortDefault, 'off', 'the declared default can differ from the first level')
    const bare = fixture.runtime.catalog.find(row => row.id === 'account:qodercn/GLM-5.3-Flash')
    assert.equal(bare.reasoning, false, 'a row with no menu must not claim one')
    assert.equal(bare.efforts, undefined)
  })

  await check('the console can test a channel model by the id it lists', async () => {
    dispatched.length = 0
    const result = await fixture.runtime.testModel('raccoon/sn-glm-5-3', undefined)
    assert.equal(result.ok, true)
    assert.equal(result.model, 'account:raccoon/sn-glm-5-3', 'the bridge id is the one dispatched')
    assert.equal(dispatched.length, 1)
    assert.equal(dispatched[0].model, 'raccoon/sn-glm-5-3', 'the native channel receives its own model id')
  })

  await check('a menu model is tested at its own default, not the free ladder default', async () => {
    dispatched.length = 0
    const result = await fixture.runtime.testModel('raccoon/sn-glm-5-3', undefined)
    assert.equal(result.effort, 'off')
    assert.equal(dispatched[0].reasoningEffort, 'off')
    assert.match(dispatched[0].sessionId, /:off$/)
  })

  await check('a requested level the model declares is kept verbatim', async () => {
    dispatched.length = 0
    const result = await fixture.runtime.testModel('raccoon/sn-glm-5-3', 'on')
    assert.equal(result.effort, 'on')
    assert.equal(dispatched[0].reasoningEffort, 'on')
  })

  await check('a level the model does not declare falls back instead of 400ing upstream', async () => {
    dispatched.length = 0
    const result = await fixture.runtime.testModel('raccoon/sn-glm-5-3', 'balanced')
    assert.equal(result.effort, 'off')
    assert.equal(dispatched[0].reasoningEffort, 'off')
  })

  await check('a model with no menu keeps the free ladder default', async () => {
    dispatched.length = 0
    const result = await fixture.runtime.testModel('qodercn/GLM-5.3-Flash', undefined)
    assert.equal(result.effort, 'balanced')
    assert.equal(dispatched[0].reasoningEffort, 'balanced')
  })

  await check('an unknown model still 404s', async () => {
    await assert.rejects(fixture.runtime.testModel('raccoon/nope', undefined), error => error.status === 404)
  })

  await check('both request spellings share one measurement and the latest test wins', async () => {
    const started = Promise.withResolvers()
    const release = Promise.withResolvers()
    const { store, runtime } = setup(async (request, emit) => {
      if (request.reasoningEffort === 'on') {
        started.resolve()
        await release.promise
      }
      return reply(request, emit)
    })
    const older = runtime.testModel('raccoon/sn-glm-5-3', 'on')
    let newer
    try {
      await Promise.race([started.promise, older])
      newer = await runtime.testModel('account:raccoon/sn-glm-5-3', 'off')
    } finally { release.resolve() }

    assert.equal(newer.persisted, true)
    assert.equal((await older).persisted, false, 'both spellings share the same race guard')
    const snapshot = store.availability.get()
    assert.deepEqual(Object.keys(snapshot.manualResults), ['account:raccoon/sn-glm-5-3'])
    assert.equal(modelAvailability('account:raccoon/sn-glm-5-3', snapshot, true).availability, 'available')
  })

  await check('a bare model has its own verdict until the catalog resolves it to the account entry', async () => {
    const snapshot = {
      manualResults: { 'account:raccoon/sn-glm-5-3': { state: 'available', at: 10 } },
    }
    assert.equal(modelAvailability('raccoon/sn-glm-5-3', snapshot).availability, 'unknown')
  })
} finally {
  for (const runtime of runtimes) runtime.dispose()
  for (const store of stores) store.dispose()
  fs.rmSync(scratch, { recursive: true, force: true })
}

if (failures > 0) { console.error(failures + ' check(s) failed'); process.exit(1) }
console.log('account-channel-model-test: all checks passed')
