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
  reasoning: { efforts: [{ id: 'on', name: 'On' }, { id: 'off', name: 'Off' }], openai_efforts: [] },
}
const plain = { id: 'qodercn/GLM-5.3-Flash', name: 'GLM 5.3 Flash' }
const rows = [crippled, plain]

const dispatched = []
const setup = () => {
  const store = createRuntimeStores({ dataDir: path.join(scratch, crypto.randomUUID()), logger })
  stores.push(store)
  const runtime = createModelRuntime({
    ...store, logger,
    accountChannelRuntime: {
      catalog: () => rows,
      complete(request, emit) {
        dispatched.push(request)
        emit({ type: 'block-start', index: 0, blockType: 'text' })
        emit({ type: 'text-delta', index: 0, text: 'OK' })
        emit({ type: 'block-end', index: 0, block: { type: 'text', text: 'OK' } })
        emit({ type: 'usage', usage: { inputTokens: 7, outputTokens: 2 } })
        emit({ type: 'finish', reason: { kind: 'stop' } })
        return { ok: true }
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
    assert.equal(result.effort, 'on', 'the first declared level is the model default')
    assert.equal(dispatched[0].reasoningEffort, 'on')
    assert.match(dispatched[0].sessionId, /:on$/)
  })

  await check('a requested level the model declares is kept verbatim', async () => {
    dispatched.length = 0
    const result = await fixture.runtime.testModel('raccoon/sn-glm-5-3', 'off')
    assert.equal(result.effort, 'off')
    assert.equal(dispatched[0].reasoningEffort, 'off')
  })

  await check('a level the model does not declare falls back instead of 400ing upstream', async () => {
    dispatched.length = 0
    const result = await fixture.runtime.testModel('raccoon/sn-glm-5-3', 'balanced')
    assert.equal(result.effort, 'on')
    assert.equal(dispatched[0].reasoningEffort, 'on')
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

  await check('one measurement is readable through either id spelling', async () => {
    await fixture.runtime.testModel('raccoon/sn-glm-5-3', undefined)
    const snapshot = fixture.store.availability.get()
    assert.ok(snapshot.manualResults['raccoon/sn-glm-5-3'], 'the test persists under the id the console sent')
    // The console reads the bare id; the core registers the same model as
    // account:raccoon/sn-glm-5-3 and reads its availability under that id.
    const card = modelAvailability('raccoon/sn-glm-5-3', snapshot, true)
    assert.equal(card.availability, 'available')
    assert.equal(card.availabilitySource, 'manual')
    const core = modelAvailability('account:raccoon/sn-glm-5-3', snapshot, true)
    assert.equal(core.availability, 'available', 'the core verdict follows the same measurement')
    assert.equal(core.availabilitySource, 'manual')
  })
} finally {
  for (const runtime of runtimes) runtime.dispose()
  for (const store of stores) store.dispose()
  fs.rmSync(scratch, { recursive: true, force: true })
}

if (failures > 0) { console.error(failures + ' check(s) failed'); process.exit(1) }
console.log('account-channel-model-test: all checks passed')
