/**
 * Offline: a catalog announcement must not feed itself.
 *
 * ## The failure this covers
 *
 * The plugin announced a catalog change by emitting `llm/adapters-updated`
 * twice and replacing the route set unconditionally. The host publishes that
 * event itself when the route set is replaced, so one announcement published
 * **three** events.
 *
 * Each event costs the host a full model-catalog rebuild — the host's
 * `buildModelCatalog` keeps no cache, so it re-lists every provider and
 * resolves the metadata of every model. This plugin also listens to the same
 * event, and its listener re-reads the account channels. So the plugin's own
 * announcement started work that announced again:
 *
 *   announce → the host rebuilds the catalog → the plugin re-reads the
 *           channels → the merge announces → the host rebuilds the catalog → …
 *
 * The loop settled only because the merged rows stopped changing, and by then
 * the model picker had already waited for several full catalog rebuilds per
 * open. On a machine where a channel's listing is a network round, that is
 * the difference between an instant menu and a visibly stalled one.
 *
 * ## How this suite tests the shipped code
 *
 * `index.js` is a plugin entry point: importing it mounts a whole
 * composition, which needs the host kernel. So the suite lifts the
 * announcement function **out of the shipped file** and runs it — the very
 * source text, not a copy — against the host's event semantics.
 *
 * A change to `index.js` that breaks the contract fails here. Reverting the
 * fix turns the matching check red; each check says which edit does that.
 *
 * The account-channel bridge is imported normally, so its checks run the real
 * module.
 *
 * Run: node scripts/catalog-announcement-loop-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ACCOUNT_CHANNEL_PROVIDERS, createAccountChannelBridge } from '../src/adapter.js'

const root = path.join(fileURLToPath(new URL('..', import.meta.url)))
let failures = 0
const check = async (name, run) => {
  try { await run(); console.log('ok   ' + name) }
  catch (error) { failures++; console.log('FAIL ' + name + ': ' + (error?.stack ?? error)) }
}

/**
 * The host's event semantics, reduced to what this suite needs.
 *
 * `dsh-llm`'s `emitAdaptersUpdated()` enumerates the listeners of
 * `llm/adapters-updated` through `ctx.events.dispatch('emit', [...])` and
 * calls each one; the plugin's own `ctx.emit` reaches the same listeners.
 * The route replace publishes the event the same way, because the host
 * publishes it when it commits the route set.
 */
function createEventBus() {
  const listeners = new Map()
  const publish = event => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener()
  }
  return {
    publish,
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(listener)
      return () => listeners.get(event).delete(listener)
    },
  }
}

/**
 * Lift the announcement function out of the shipped `index.js`.
 *
 * The function body is self-contained: it reads `disposed`, `routes`,
 * `announcedRoutes`, `registration`, `announcing` and `ctx`, all of which the
 * harness below supplies. Reading it from the file — rather than pasting a
 * copy here — is what makes a change to the shipped code fail this suite.
 */
function readShippedSources() {
  const source = fs.readFileSync(path.join(root, 'index.js'), 'utf8')
  const start = source.indexOf('  function emitTopology() {')
  assert.ok(start >= 0, 'index.js must define emitTopology()')
  const end = source.indexOf('\n  }\n', start)
  assert.ok(end > start, 'index.js must define emitTopology() with a body')
  const announce = source.slice(start, end + 4)
    .replace('  function emitTopology() {', 'const emitTopology = function () {')
    .replace(/\n  \}$/, '\n  }')

  const listenerStart = source.indexOf("  ctx.on?.('llm/adapters-updated', () => {")
  assert.ok(listenerStart >= 0, 'index.js must register an llm/adapters-updated listener')
  const listenerEnd = source.indexOf('\n  })', listenerStart)
  assert.ok(listenerEnd > listenerStart, 'index.js must register an llm/adapters-updated listener with a body')
  const listener = source.slice(listenerStart, listenerEnd + 4)
    .replace("ctx.on?.('llm/adapters-updated', () => {", '')
    .replace(/\n  \}\)\s*$/, '\n  }')
    .replace(/\n  \}$/, '')

  return { announce, listener }
}

/**
 * Run the shipped announcement against the host's event semantics.
 *
 * The `announcing` flag is shared between the announcement and the listener,
 * so both sides live in one scope: the harness evaluates the two shipped
 * fragments together, exactly as `index.js` closes over them.
 */
function mountShippedPlugin({ bus, routes }) {
  const { announce, listener } = readShippedSources()
  const registration = {
    routes: [],
    replace(next) {
      this.routes = [...next]
      // The host publishes the event for a route-set commit.
      bus.publish('llm/adapters-updated')
    },
  }
  const ctx = {
    llm: { emitAdaptersUpdated: () => bus.publish('llm/adapters-updated') },
    emit: event => bus.publish(event),
  }
  let channelReads = 0
  const accountChannelRuntime = {
    refresh: async () => { channelReads += 1; return [] },
  }
  const logger = { warn() {} }

  const factory = new Function(
    'routes', 'registration', 'ctx', 'disposed', 'accountChannelRuntime',
    'refreshNativeModelsForTraePreference', 'logger',
    `
    let announcedRoutes = null
    let announcing = false
    ${announce}
    const listener = function () {${listener}\n}
    return {
      emitTopology,
      listener,
      setAnnouncedRoutes: value => { announcedRoutes = value },
      getAnnouncedRoutes: () => announcedRoutes,
    }
  `)
  const mounted = factory(
    routes, registration, ctx, false, accountChannelRuntime, async () => {}, logger,
  )
  bus.on('llm/adapters-updated', mounted.listener)
  return {
    mounted,
    registration,
    get channelReads() { return channelReads },
  }
}

await check('one announcement publishes one event, not three', async () => {
  const bus = createEventBus()
  let published = 0
  bus.on('llm/adapters-updated', () => { published += 1 })
  const plugin = mountShippedPlugin({ bus, routes: () => ['our-free-model'] })

  plugin.mounted.emitTopology()
  assert.equal(published, 1, 'a first announcement publishes exactly one event')
  published = 0
  plugin.mounted.emitTopology()
  assert.equal(published, 1, 'an announcement with an unchanged route set publishes one event')
  published = 0
  plugin.mounted.emitTopology()
  assert.equal(published, 1, 'and it stays at one, so the loop cannot restart')
})

await check('the route set is replaced only when it changed', async () => {
  const bus = createEventBus()
  let routes = () => ['our-free-model']
  const plugin = mountShippedPlugin({ bus, routes: () => routes() })
  const replaces = []
  const original = plugin.registration.replace.bind(plugin.registration)
  plugin.registration.replace = next => { replaces.push([...next]); original(next) }

  plugin.mounted.emitTopology()
  assert.equal(replaces.length, 1, 'the first announcement installs the route set')
  plugin.mounted.emitTopology()
  assert.equal(replaces.length, 1, 'an unchanged route set is not replaced again')
  routes = () => ['our-free-model', 'our-free-model-region']
  plugin.mounted.emitTopology()
  assert.equal(replaces.length, 2, 'a changed route set is replaced')
  assert.deepEqual(plugin.registration.routes, ['our-free-model', 'our-free-model-region'])
})

await check("the plugin's own announcement does not re-read the account channels", async () => {
  const bus = createEventBus()
  const plugin = mountShippedPlugin({ bus, routes: () => ['our-free-model'] })

  plugin.mounted.emitTopology()
  assert.equal(plugin.channelReads, 0,
    'the plugin must not re-read the channels for its own announcement')
  // Somebody else announces: the rows may really be stale, so the channels are
  // read again.
  bus.publish('llm/adapters-updated')
  assert.equal(plugin.channelReads, 1,
    'an announcement from somebody else still refreshes the channels')
})

await check('the announcement settles instead of feeding itself', async () => {
  // The whole point: a single catalog change must not grow without bound.
  const bus = createEventBus()
  let published = 0
  bus.on('llm/adapters-updated', () => { published += 1 })
  const plugin = mountShippedPlugin({ bus, routes: () => ['our-free-model'] })

  plugin.mounted.emitTopology()
  const afterFirst = published
  // The listener would have re-read the channels and merged them, announcing
  // again. With the guard in place the count does not move.
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(published, afterFirst, 'the announcement must not restart the cycle')
  assert.equal(plugin.channelReads, 0, 'and it must not re-read the channels')
})

await check('the bridge reads only the channels that have an enabled account', async () => {
  const listed = []
  const accounts = [
    { id: 'trae-a', provider: 'trae', enabled: true },
    { id: 'qoder-a', provider: 'qoder', enabled: true },
    { id: 'zcode-a', provider: 'zcode', enabled: false },
    { id: 'cline-a', provider: 'cline', enabled: false },
    { id: 'gemini-a', provider: 'gemini', enabled: false },
  ]
  const bridge = createAccountChannelBridge({
    listModels: async provider => { listed.push(provider); return [] },
  }, () => {}, () => accounts)
  await bridge.refresh()
  assert.deepEqual(listed.sort(), ['qoder', 'trae'],
    'only the channels with an enabled account are read')
  assert.ok(listed.length < ACCOUNT_CHANNEL_PROVIDERS.length,
    'the fan-out must be smaller than the full provider list')
  bridge.dispose()
})

await check('a channel with no enabled account contributes no rows', async () => {
  const accounts = [{ id: 'zcode-a', provider: 'zcode', enabled: false }]
  const bridge = createAccountChannelBridge({
    listModels: async provider => [{ id: `${provider}-model` }],
    resolveModelInfo: async () => ({ context: { contextWindow: 1000 } }),
  }, () => {}, () => accounts)
  await bridge.refresh()
  assert.deepEqual(bridge.catalog(), [], 'a disabled channel offers no rows')
  bridge.dispose()
})

await check('without a mounted account pool every channel stays in the fan-out', async () => {
  // The account pool lives in the optional channel-pack fiber. When it is not
  // mounted the bridge cannot tell which channels exist, so it must keep
  // reading all of them rather than silently dropping every channel.
  const listed = []
  const bridge = createAccountChannelBridge({
    listModels: async provider => { listed.push(provider); return [] },
  })
  await bridge.refresh()
  assert.deepEqual(listed, ACCOUNT_CHANNEL_PROVIDERS,
    'an unmounted account pool must not empty the catalog')
  bridge.dispose()
})

await check('a disabled account does not make its channel unreadable', async () => {
  // One disabled and one enabled account of the same channel: the channel is
  // still usable through the enabled one.
  const listed = []
  const accounts = [
    { id: 'trae-a', provider: 'trae', enabled: false },
    { id: 'trae-b', provider: 'trae', enabled: true },
  ]
  const bridge = createAccountChannelBridge({
    listModels: async provider => { listed.push(provider); return [] },
  }, () => {}, () => accounts)
  await bridge.refresh()
  assert.deepEqual(listed, ['trae'], 'the channel is read once, and it is read')
  bridge.dispose()
})

if (failures > 0) { console.error(failures + ' check(s) failed'); process.exit(1) }
console.log('catalog-announcement-loop-test: all checks passed')
