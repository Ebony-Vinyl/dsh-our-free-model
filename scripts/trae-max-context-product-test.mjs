import assert from 'node:assert/strict'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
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

async function productWithCandidate(candidate, standalone = false) {
  // Keep the bundled product catalog and substitute just the provider host.
  const host = new URL('../src/plugin-platform/dist/host.mjs', import.meta.url)
  const fixture = `data:text/javascript,${encodeURIComponent(`
    export * from ${JSON.stringify(host.href)}
    export const provider = {}
    export async function openCandidateHost() { return provider }
  `)}`
  Object.assign((await import(fixture)).provider, candidate)
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === (standalone ? '../../src/plugin-platform/dist/host.mjs' : './src/plugin-platform/dist/host.mjs')) {
        return { url: fixture, shortCircuit: true }
      }
      return next(specifier, context)
    },
  })
  try {
    return await (standalone ? import('../packages/standalone/service.mjs?fixture') : import('../index.js?fixture'))
  } finally { hooks.deregister() }
}

async function mountProduct(t, candidate) {
  const home = fs.realpathSync(createTemporaryHome())
  const previous = { DSH_HOME: process.env.DSH_HOME, DSH_TRAE_MAX_MODE: process.env.DSH_TRAE_MAX_MODE }
  process.env.DSH_HOME = home
  process.env.DSH_TRAE_MAX_MODE = '0'
  let ctx
  t.after(async () => {
    try {
      for (const dispose of ctx?.__disposers.reverse() ?? []) await dispose()
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
  const { fakeContext, until } = await import('./lib/fake-kernel.mjs')
  const { apply, inject } = await (candidate ? productWithCandidate(candidate) : import('../index.js'))
  ctx = fakeContext({ inject, mounted: ['llm'] })
  // Exercise the native mount without starting unrelated network refreshes.
  const effect = ctx.effect
  ctx.effect = (fn, label) => {
    if (label !== 'our-free-model: boot refresh' && label !== 'our-free-model: extensions') return effect(fn, label)
  }
  const event = 'llm/adapters-updated'
  const host = { broadcasts: 0 }
  let echoes = 0
  ctx.on = (name, listener) => { if (name === event) host.notify = listener }
  // Bound feedback on a broken implementation so it cannot starve the test runner.
  const echo = () => { if (++echoes < 16) host.notify() }
  const register = ctx.llm.registerAdapter
  ctx.llm.registerAdapter = (...args) => {
    const handle = register(...args)
    const replace = handle.replace
    handle.replace = next => { replace(next); ctx.llm.emitAdaptersUpdated() }
    return handle
  }
  ctx.llm.emitAdaptersUpdated = () => ctx.emit(event)
  ctx.emit = name => {
    if (name !== event) return
    host.broadcasts += 1
    echo()
    host.onPublish?.()
  }
  apply(ctx, {
    distribution: 'managed',
    nativeCandidate: {
      id: 'fixture-product', purpose: 'product', dataDir: path.join(home, 'native'),
      snapshot: { contract: 'ofm-native-mechanism/1', packages: [] },
    },
  })
  await until(() => host.broadcasts > 0, { what: 'initial native catalog' })
  return host
}

test('an empty native catalog ignores its own updates and follows external TRAE changes', async t => {
  const host = await mountProduct(t)
  assert.equal(host.broadcasts, 1)
  host.notify()
  await tick()
  assert.equal(host.broadcasts, 1)

  // Another listener can change the preference during the notification itself.
  host.onPublish = () => {
    host.onPublish = undefined
    process.env.DSH_TRAE_MAX_MODE = '0'
    host.notify()
  }
  process.env.DSH_TRAE_MAX_MODE = '1'
  host.notify()
  await tick()
  assert.equal(host.broadcasts, 3)
  host.notify()
  await tick()
  assert.equal(host.broadcasts, 3)
})

test('unchanged provider refresh keeps the mounted host silent', async t => {
  const { candidate, modelRequests } = createCandidate()
  let refresh
  const host = await mountProduct(t, {
    ...candidate, providerScopes: () => [scope], close() {},
    onChanged(fn) { refresh = fn; return () => {} },
  })
  assert.equal(host.broadcasts, 1)
  await refresh()
  assert.deepEqual(modelRequests, [false, false], 'candidate event actually re-listed models')
  assert.equal(host.broadcasts, 1)
})

test('a TRAE preference change retries a failed listing only once', async t => {
  const { candidate, modelRequests } = createCandidate()
  let failures = 0, attempts = 0
  const host = await mountProduct(t, {
    ...candidate,
    providerScopes: () => [scope],
    close() {},
    async dispatch(input) {
      if (input.method === 'models.list') {
        attempts += 1
        if (failures > 0) {
          failures -= 1
          throw new Error('offline')
        }
      }
      return candidate.dispatch(input)
    },
  })
  failures = 1
  process.env.DSH_TRAE_MAX_MODE = '1'
  host.notify()
  await tick()
  assert.deepEqual(modelRequests, [false, true])
  assert.equal(attempts, 3)

  failures = Infinity
  process.env.DSH_TRAE_MAX_MODE = '0'
  host.notify()
  await tick()
  host.notify()
  await tick()
  assert.equal(attempts, 5)
})

test('standalone refresh records the last preference even with no native provider rows', async t => {
  const home = fs.realpathSync(createTemporaryHome())
  const { until } = await import('./lib/fake-kernel.mjs')
  const previous = process.env.DSH_TRAE_MAX_MODE
  delete process.env.DSH_TRAE_MAX_MODE
  let service
  t.after(async () => {
    try { await service?.close() } finally {
      if (previous !== undefined) process.env.DSH_TRAE_MAX_MODE = previous
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  const fixture = createCandidate()
  let scans = 0
  let scopes = []
  let refreshNative
  let failNextListing = false
  const { startStandalone } = await productWithCandidate({
    ...fixture.candidate,
    providerScopes: () => { scans++; return scopes },
    onChanged(listener) { refreshNative = listener; return () => {} },
    async dispatch(input) {
      if (input.method === 'models.list' && failNextListing) {
        failNextListing = false
        throw new Error('fixture unavailable')
      }
      return fixture.candidate.dispatch(input)
    },
    close() {},
  }, true)
  service = await startStandalone({
    dataDir: home, port: 0, refresh: false, logger: { warn() {} },
    nativeCandidate: { id: 'fixture-standalone', purpose: 'product', snapshot: { contract: 'ofm-native-mechanism/1', packages: [] } },
  })
  await service.ready
  await until(() => scans >= 1, { what: 'standalone initial native catalog' })
  const refreshChannels = async () => { await service.channels.refresh(); await tick() }
  await refreshChannels()
  assert.equal(scans, 1, 'unchanged preference must not rescan an empty native catalog')

  savePreference(home, true)
  await refreshChannels()
  assert.equal(scans, 2, 'change scans exactly once even without accounts')
  await refreshChannels()
  assert.equal(scans, 2, 'the empty scan must retain the new preference')

  // A real provider-topology update must still trigger an unconditional scan.
  scopes = [scope]
  refreshNative()
  await until(() => service.runtime.state().catalog.some(row => row.nativeProvider && row.contextWindow === 1_000_000), { what: 'native provider appears with Max preference' })
  savePreference(home, false)
  await refreshChannels()
  await until(() => service.runtime.state().catalog.some(row => row.nativeProvider && row.contextWindow === 200_000), { what: 'native provider drops to standard preference' })
  assert.equal(scans, 4)
  assert.deepEqual(fixture.modelRequests, [true, false])

  // A failed listing for a new preference still gets one retry.
  failNextListing = true
  savePreference(home, true)
  await refreshChannels()
  await until(() => service.runtime.state().catalog.some(row => row.nativeProvider && row.contextWindow === 1_000_000), { what: 'native provider recovers on retry' })
  assert.equal(scans, 6)
  assert.deepEqual(fixture.modelRequests, [true, false, true])
})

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
