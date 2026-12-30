/** Offline regression for the host publisher and account bridge. */
import assert from 'node:assert/strict'
import { ACCOUNT_CHANNEL_PROVIDERS, createAccountChannelBridge, createTopologyPublisher } from '../src/adapter.js'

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

function mountShippedPlugin({ bus, routes }) {
  let channelReads = 0
  const notify = () => bus.publish('llm/adapters-updated')
  const registration = { replace(next) { this.routes = [...next]; notify() } }
  const publisher = createTopologyPublisher({ llm: { emitAdaptersUpdated: notify }, emit: notify },
    ['our-free-model', 'our-free-model-region'], next => registration.replace(next))
  bus.on('llm/adapters-updated', () => { if (!publisher.consumeEcho()) channelReads++ })
  return { mounted: { emitTopology: () => publisher.publish(routes()) }, registration,
    get channelReads() { return channelReads } }
}

await check('failed replacements retry and deferred echoes do not mask external events', async () => {
  const bus = createEventBus()
  const plugin = mountShippedPlugin({ bus, routes: () => ['one'] })
  plugin.registration.replace = () => { throw Error('sync') }
  assert.throws(plugin.mounted.emitTopology, /sync/)
  plugin.registration.replace = async () => { throw Error('async') }
  await assert.rejects(plugin.mounted.emitTopology(), /async/)
  let calls = 0
  plugin.registration.replace = async () => {
    calls++
    await Promise.resolve()
    bus.publish('llm/adapters-updated')
  }
  const pending = plugin.mounted.emitTopology()
  bus.publish('llm/adapters-updated')
  await pending
  assert.equal(calls, 1)
  assert.equal(plugin.channelReads, 1)
  bus.publish('llm/adapters-updated')
  assert.equal(plugin.channelReads, 2)
})

await check('initial routes and reordered keys need no replacement', async () => {
  let notifications = 0
  const publisher = createTopologyPublisher({ emit: () => { notifications++ } }, ['a', 'b'], assert.fail)
  publisher.publish(['a', 'b'])
  publisher.publish(['b', 'a'])
  assert.equal(notifications, 2)
})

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

await check('the bridge skips only explicitly disabled providers', async () => {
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
  assert.deepEqual(listed, ACCOUNT_CHANNEL_PROVIDERS.filter(id => !['zcode', 'cline', 'gemini'].includes(id)))
  bridge.dispose()
})

await check('a channel with no enabled account contributes no rows', async () => {
  const accounts = [{ id: 'zcode-a', provider: 'zcode', enabled: false }]
  const bridge = createAccountChannelBridge({
    listModels: async provider => [{ id: `${provider}-model` }],
    resolveModelInfo: async () => ({ context: { contextWindow: 1000 } }),
  }, () => {}, () => accounts)
  await bridge.refresh()
  assert.ok(!bridge.catalog().some(row => row.id.startsWith('zcode/')))
  assert.ok(bridge.catalog().some(row => row.id === 'trae/trae-model'))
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
  assert.deepEqual(listed, ACCOUNT_CHANNEL_PROVIDERS)
  bridge.dispose()
})

if (failures > 0) { console.error(failures + ' check(s) failed'); process.exit(1) }
console.log('catalog-announcement-loop-test: all checks passed')
