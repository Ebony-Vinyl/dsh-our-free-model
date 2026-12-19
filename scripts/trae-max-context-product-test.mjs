import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createNativeProductModels } from '../src/plugin-platform/product-models.mjs'
import {
  readTraeMaxContextPreference,
  resolveTraeMaxContextHome,
  withTraeMaxContextPreference,
} from '../src/trae-max-context.mjs'

const scope = { packageId: 'trae', providerId: 'trae-cn' }
const accountRef = { ...scope, accountId: 'offline-account' }

function createTemporaryHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-trae-context-'))
}

function savePreference(home, on) {
  const directory = path.join(home, 'channel-pack')
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(path.join(directory, 'trae-max-context.json'), JSON.stringify({ on }) + '\n')
}

function createCandidate({ maxSupported = true } = {}) {
  const requests = [], modelRequests = []
  const candidate = {
    onChanged() { return () => {} },
    async dispatch(input) {
      if (input.method === 'accounts.list') return [{ accountRef, enabled: true, state: 'ready', order: 0, modelAllowlist: [] }]
      if (input.method === 'models.list' || input.method === 'models.refresh') {
        modelRequests.push(input.params.extensions?.traeMaxContext === true)
        const maxMode = maxSupported && input.params.extensions?.traeMaxContext === true
        return [{
          id: 'offline-model', providerId: scope.providerId, accountRef,
          operationKinds: ['chat'], contextWindow: maxMode ? 1_000_000 : 200_000,
          maxOutput: 32_000, extensions: { maxMode: maxSupported, effectiveMaxMode: maxMode },
        }]
      }
      if (input.method === 'request.execute') {
        requests.push(structuredClone(input.params.request))
        return (async function* () {
          yield { type: 'finish', reason: 'stop', requestId: 'offline-request', sequence: 0 }
        })()
      }
      throw new Error(`unexpected fixture method ${input.method}`)
    },
  }
  return { candidate, requests, modelRequests }
}

function createRuntime(candidate, home, onModelPreference = () => {}) {
  const productCandidate = withTraeMaxContextPreference(
    candidate,
    () => readTraeMaxContextPreference(home, {}),
    onModelPreference,
  )
  return createNativeProductModels({
    candidate: productCandidate,
    snapshot: { packages: [{ manifest: { id: 'trae', contributes: { providers: [{ id: scope.providerId }] } } }] },
  })
}

test('TRAE preference home follows the channel-pack override and profile precedence', () => {
  const fallback = path.join(os.tmpdir(), 'dsh-fallback')
  const profile = path.join(os.tmpdir(), 'dsh-profile')
  const override = path.join(os.tmpdir(), 'channel-pack-state')
  const ctx = { get(name) { return name === 'profileContext' ? { home: profile } : undefined } }

  assert.equal(resolveTraeMaxContextHome(ctx, fallback, {}), profile)
  assert.equal(resolveTraeMaxContextHome(ctx, fallback, { DSH_HOME: fallback }), profile)
  assert.equal(resolveTraeMaxContextHome(ctx, fallback, { DSH_CHANNEL_PACK_STATE_DIR: ` ${override} ` }), override)
  assert.equal(resolveTraeMaxContextHome({}, fallback, { DSH_HOME: ` ${fallback} ` }), fallback)
  assert.equal(resolveTraeMaxContextHome({}, fallback, {}), fallback)
})

test('stored 200K/1M preference drives API3 discovery and requests after restart', async t => {
  const home = createTemporaryHome()
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))

  const first = createCandidate()
  const modelPreferences = []
  const runtime = createRuntime(first.candidate, home, value => modelPreferences.push(value))
  t.after(() => runtime.close())

  await runtime.refresh()
  assert.equal(runtime.catalog()[0].contextWindow, 200_000)
  await runtime.complete({ model: runtime.catalog()[0].id, messages: [] })
  assert.equal(first.requests[0].extensions.traeMaxContext, false)

  savePreference(home, true)
  assert.equal(readTraeMaxContextPreference(home, {}), true)
  await runtime.refresh()
  assert.equal(runtime.catalog()[0].contextWindow, 1_000_000)
  await runtime.complete({ model: runtime.catalog()[0].id, messages: [] })
  assert.equal(first.requests[1].extensions.traeMaxContext, true)
  assert.deepEqual(first.modelRequests, [false, true])
  assert.deepEqual(modelPreferences, [false, true])

  runtime.close()
  const resumed = createRuntime(createCandidate().candidate, home)
  t.after(() => resumed.close())
  await resumed.refresh()
  assert.equal(resumed.catalog()[0].contextWindow, 1_000_000)
})

test('unsupported remote Max metadata keeps API3 context at the declared standard window', async t => {
  const home = createTemporaryHome()
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  savePreference(home, true)

  const { candidate, modelRequests } = createCandidate({ maxSupported: false })
  const runtime = createRuntime(candidate, home)
  t.after(() => runtime.close())
  await runtime.refresh()

  assert.equal(runtime.catalog()[0].contextWindow, 200_000)
  assert.deepEqual(modelRequests, [true])
})

test('environment override wins over the saved preference and non-TRAE requests pass through', async t => {
  const home = createTemporaryHome()
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  savePreference(home, true)

  assert.equal(readTraeMaxContextPreference(home, { DSH_TRAE_MAX_MODE: ' off ' }), false)
  assert.equal(readTraeMaxContextPreference(home, { DSH_TRAE_MAX_MODE: ' YES ' }), true)

  const calls = []
  const candidate = { async dispatch(input) { calls.push(input); return 'ok' } }
  const wrapped = withTraeMaxContextPreference(candidate, async () => true)
  assert.equal(await wrapped.dispatch({ packageId: 'other', providerId: 'model', method: 'models.list', params: {} }), 'ok')
  assert.deepEqual(calls, [{ packageId: 'other', providerId: 'model', method: 'models.list', params: {} }])
})
