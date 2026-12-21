import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { callRoute, fakeContext, until } from './lib/fake-kernel.mjs'
import { createLoopbackFetchGuard } from './lib/loopback-fetch-guard.mjs'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-channel-loader-'))
const savedHome = process.env.DSH_HOME
const savedFetch = globalThis.fetch
process.env.DSH_HOME = scratch
globalThis.fetch = createLoopbackFetchGuard(savedFetch)
const { apply, inject, loadChannelPack } = await import('../index.js')
const missing = () => Object.assign(new Error("Cannot find package '@deepseek-ai/dsh-credentials' imported from fixture/pack.js"), {
  code: 'ERR_MODULE_NOT_FOUND',
})

test('channel import retries once and returns the successfully imported module', async () => {
  const attempts = []
  const waits = []
  const pack = { apply() {} }
  const imported = await loadChannelPack({
    importPack: async attempt => {
      attempts.push(attempt)
      if (attempt === 1) throw missing()
      return pack
    },
    wait: async delay => { waits.push(delay) },
  })
  assert.equal(imported, pack)
  assert.deepEqual(attempts, [1, 2])
  assert.deepEqual(waits, [150])
})

test('channel import stops after three failures and identifies the missing host package', async () => {
  const attempts = []
  const waits = []
  const failure = missing()
  await assert.rejects(loadChannelPack({
    importPack: async attempt => { attempts.push(attempt); throw failure },
    wait: async delay => { waits.push(delay) },
  }), error => {
    assert.match(error.message, /failed after 3 attempts; missing host package "@deepseek-ai\/dsh-credentials"/)
    assert.equal(error.cause, failure)
    return true
  })
  assert.deepEqual(attempts, [1, 2, 3])
  assert.deepEqual(waits, [150, 300])
})

test('a disposed channel scope cancels pending import retries', async () => {
  let stopped = false
  let attempts = 0
  const imported = await loadChannelPack({
    importPack: async () => { attempts += 1; throw missing() },
    isStopped: () => stopped,
    wait: async () => { stopped = true },
  })
  assert.equal(imported, undefined)
  assert.equal(attempts, 1)
})

let scenario = ''
let failuresRemaining = 0
let requested = []
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!specifier.includes('/vendor/channel-pack/pack.js')) return nextResolve(specifier, context)
    requested.push(specifier)
    if (failuresRemaining > 0) {
      failuresRemaining -= 1
      throw missing()
    }
    return { url: `ofm-channel-fixture:${scenario}`, shortCircuit: true }
  },
  load(url, context, nextLoad) {
    if (!url.startsWith('ofm-channel-fixture:')) return nextLoad(url, context)
    return {
      format: 'module', shortCircuit: true,
      source: 'export function apply(ctx) { ctx.__packMounts = (ctx.__packMounts ?? 0) + 1 }',
    }
  },
})

async function boot(name, failures, state) {
  scenario = name
  failuresRemaining = failures
  requested = []
  const home = path.join(scratch, name)
  const settings = path.join(home, 'our-free-model', 'settings.json')
  fs.mkdirSync(path.dirname(settings), { recursive: true })
  fs.writeFileSync(settings, JSON.stringify({ enabled: false, forward: { enabled: false } }))
  process.env.DSH_HOME = home
  const routes = []
  const ctx = fakeContext({ inject, mounted: ['llm', 'webServer', 'credentials', 'commands'],
    profileContext: { name: 'channel-loader-fixture', home }, onRegister: route => routes.push(route) })
  ctx.__services.credentials = { resolve: async () => undefined, describe: async () => undefined }
  ctx.__services.commands = {}
  try {
    apply(ctx, { distribution: 'managed' })
    let summary
    await until(async () => {
      const handler = routes.find(route => route.kind === 'prefix')?.handler
      if (!handler) return false
      summary = (await callRoute(handler, 'GET', '/api/our-free-model/summary')).json
      return summary?.channels?.state === state
    }, { what: `channel pack ${state}`, timeoutMs: 5000 })
    return { ctx, summary }
  } finally {
    for (const dispose of ctx.__disposers.splice(0).reverse()) await dispose()
  }
}

test('the host retries the real dynamic import and mounts once after a transient missing package', async () => {
  const { ctx, summary } = await boot('recover', 1, 'ready')
  assert.equal(ctx.__packMounts, 1)
  assert.equal(summary.channels.state, 'ready')
  assert.equal(summary.channels.error, '')
  assert.equal(requested.length, 2)
  assert.notEqual(requested[0], requested[1], 'a retry uses a fresh module URL after a rejected import')
  assert.equal(ctx.__logs.some(line => line.includes('free-channel pack unavailable')), false)
})

test('a final channel import failure is visible in the summary and error log', async () => {
  const { ctx, summary } = await boot('fail', 3, 'failed')
  assert.equal(ctx.__packMounts, undefined)
  assert.equal(requested.length, 3)
  assert.equal(new Set(requested).size, 3)
  assert.match(summary.channels.error, /failed after 3 attempts; missing host package "@deepseek-ai\/dsh-credentials"/)
  assert.ok(ctx.__logs.some(line => line.startsWith('error ') && line.includes(summary.channels.error)))
})

test.after(() => {
  hooks.deregister()
  globalThis.fetch = savedFetch
  if (savedHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedHome
  fs.rmSync(scratch, { recursive: true, force: true })
})
