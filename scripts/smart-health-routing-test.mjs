import assert from 'node:assert/strict'
import { test } from 'node:test'
import { comboChain, autoComboDraft, resetRotation } from '../src/combos.js'
import { healthId } from '../src/account-health.js'
import { routingHealth, recordAccountHealth } from '../src/health-stats.js'

const now = Date.now()
const rows = ['a', 'b', 'c'].map((provider, i) => ({
  id: 'account:' + provider + '/test', accountProvider: provider, accountChannel: true,
  vision: i !== 1, reasoning: true, efforts: [i === 1 ? 'high' : 'low'], contextWindow: i === 0 ? 256000 : 128000,
}))
const [a, b, c] = rows.map(row => row.id)
const chain = (strategy, options = {}, stickyLimit = 1) => comboChain({
  id: 'combo:test', combo: [a, b, c], strategy, stickyLimit,
}, rows, { now, ...options }).map(row => row.id)
const accounts = rows.map(row => ({ id: 'slot', provider: row.accountProvider, enabled: true }))
const quota = remainingPercent => ({ status: 'ok', checkedAt: new Date(now).toISOString(),
  windows: [{ remainingPercent, resetsAt: new Date(now + 60000).toISOString() }] })

test('cold start is stable; real cooldown or an open circuit only benches a model when all its slots are affected', () => {
  const raw = { days: {} }
  const stats = { get: () => raw, update: patch => Object.assign(raw, patch) }
  const mark = (id, extra = {}) => recordAccountHealth(stats, {
    account: healthId('channel', 'a', id), target: healthId(a), kind: 'rate_limit',
    at: now, enforced: true, cooldownUntil: now + 60000, ...extra,
  })
  assert.deepEqual(chain('smart'), [a, b, c])
  mark('slot')
  const active = [...accounts, { provider: 'a', enabled: true, id: 'second' }]
  assert.deepEqual(chain('smart', { health: routingHealth(raw, rows, active, now) }), [a, b, c])
  mark('second', { kind: 'upstream', openUntil: now + 60000 })
  const health = routingHealth(raw, rows, active, now)
  for (const strategy of ['smart', 'usage', 'pace']) {
    assert.deepEqual(chain(strategy, { health }), [b, c, a])
    assert.deepEqual(chain(strategy, { health, now: now + 60000 }), [a, b, c])
  }
  assert.deepEqual(chain('fallback', { health }), [a, b, c])
  resetRotation()
  assert.deepEqual(chain('round-robin', { health }, 2), [a, b, c])
  assert.deepEqual(chain('round-robin', { health }, 2), [a, b, c])
  assert.deepEqual(chain('round-robin', { health }, 2), [b, c, a])
})
test('penalty requires fresh samples and ignores client errors and replacement accounts', () => {
  const raw = { days: {} }
  const stats = { get: () => raw, update: patch => Object.assign(raw, patch) }
  for (let i = 0; i < 5; i++) {
    for (const row of rows) recordAccountHealth(stats, {
      account: healthId('channel', row.accountProvider, 'slot'), target: healthId(row.id), at: now,
      kind: row.id === a ? 'upstream' : row.id === b ? 'ok' : 'client', firstMs: row.id === b ? 6000 : 10,
    })
    if (i < 4) assert.deepEqual(chain('smart', { health: routingHealth(raw, rows, accounts, now) }), [a, b, c])
  }
  assert.deepEqual(chain('smart', { health: routingHealth(raw, rows, accounts, now) }), [c, b, a])
  assert.deepEqual(chain('smart', { health: routingHealth(raw, rows, accounts, now + 16 * 60000) }), [a, b, c])
  assert.deepEqual(chain('smart', { health: routingHealth(raw, rows, [], now) }), [a, b, c])
})
test('sticky turns ignore ranking jitter, previews do not consume turns and hard blocks override stickiness', () => {
  resetRotation()
  const worse = { health: { [a]: { penalty: 1 } } }
  assert.equal(chain('smart', {}, 2)[0], a)
  assert.equal(chain('smart', { ...worse, peek: true }, 2)[0], a)
  assert.equal(chain('smart', worse, 2)[0], a)
  assert.equal(chain('smart', worse, 2)[0], b)
  assert.equal(chain('smart', { health: { [b]: { blockedUntil: now + 1000 } } }, 2)[0], a)
  assert.equal(chain('smart', { quota: { [a]: quota(0) } }, 2)[0], b)
})
test('one click returns an unsaved compatible draft and cannot overwrite a stored selection', () => {
  const stored = [{ id: 'combo:auto-1', name: 'Other', models: ['x'] }]
  const snapshot = { catalog: rows, routing: { eligible: [a, b, c] } }
  const draft = autoComboDraft(snapshot, stored, now)
  assert.deepEqual(draft, { name: 'Auto-2', models: [a, c], strategy: 'smart', stickyLimit: 3, enabled: true })
  assert.deepEqual(stored[0].models, ['x'])
  assert.deepEqual(snapshot.catalog.map(row => row.id), [a, b, c])
  snapshot.routing.health = { [c]: { blockedUntil: now + 1000 } }
  assert.deepEqual(autoComboDraft(snapshot, [], now).models, [a, b])
  snapshot.routing.quota = { [b]: quota(0) }
  assert.equal(autoComboDraft(snapshot, [], now), null)
  assert.equal(autoComboDraft({ catalog: rows, routing: { eligible: [c] } }, [], now), null)
})
test('live eligibility requires a signed-in enabled account and a visible catalog entry; save is opt-in', async () => {
  const { createRuntimeStores, createModelRuntime } = await import('../src/core/runtime.js')
  const { createRoutingManagement } = await import('../packages/standalone/routing.mjs')
  const fs = await import('node:fs')
  const path = await import('node:path')
  const os = await import('node:os')
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-smart-'))
  const stores = createRuntimeStores({ dataDir })
  const channelAccounts = [{ provider: 'trae', id: 't', enabled: true }, { provider: 'qoder', id: 'q', enabled: false }]
  const core = createModelRuntime({ ...stores, logger: { warn() {} }, accountChannelRuntime: {
    state: () => ({ accounts: channelAccounts }),
    catalog: () => ['trae', 'qoder', 'raccoon'].map(p => ({ id: p + '/model', vision: true })),
    complete() { assert.fail('draft must not dispatch') },
  } })
  try {
    const manager = createRoutingManagement({ runtime: core, stores, persist: () => assert.fail('draft must not save') })
    const original = structuredClone(manager.list().combos)
    assert.ok(original.length, 'test starts with the default free combo')
    assert.equal(manager.list().suggestion, null)
    channelAccounts[1].enabled = true
    assert.deepEqual(new Set(manager.list().suggestion.models), new Set(['account:trae/model', 'account:qoder/model']))
    channelAccounts[1].needsReauth = true
    assert.equal(manager.list().suggestion, null)
    channelAccounts[1].needsReauth = false
    stores.settings.update({ hiddenModelIds: ['account:trae/model'] })
    assert.equal(manager.list().suggestion, null)
    stores.settings.update({ hiddenModelIds: [] })
    recordAccountHealth(stores.stats, { at: Date.now(), account: healthId('channel', 'trae', 't'),
      target: healthId('account:trae/model'), kind: 'rate_limit', enforced: true, cooldownUntil: Date.now() + 60000 })
    assert.equal(manager.list().suggestion, null)
    assert.deepEqual(manager.list().combos, original)
  } finally {
    core.dispose()
    stores.dispose()
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

// Run both production click handlers. Saving is purposely not stubbed: any
// write or model call on the button path must make this test fail.
for (const standalone of [false, true]) test((standalone ? 'standalone' : 'shared') + ' auto opens the editable new-group form only', async () => {
  const fs = await import('node:fs')
  const { runInNewContext } = await import('node:vm')
  const read = file => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8')
  const suggestion = autoComboDraft({ catalog: rows, routing: { eligible: [a, c] } }, [], now)
  const data = { models: rows, strategies: ['smart'], combos: [] }
  const slots = []
  let i = 0
  const view = {
    h: (type, props, ...children) => ({ type, props, children: children.flat() }),
    t: Object.assign(key => key, { format: key => key }),
    useManagementResource: () => ({ data }), usePanel: () => ({ data, status: 'ready' }),
    useMemo: compute => compute(), useEffect() {}, useRef: value => ({ current: value }),
    useState(initial) {
      const n = i++
      if (!(n in slots)) slots[n] = initial
      return [slots[n], next => { slots[n] = next }]
    },
  }
  for (const name of ['RoutingEditor', 'ChainEditor', 'PageHero', 'Button', 'Pill', 'EffectBadge', 'Section',
    'Layers3', 'RefreshCw', 'Search', 'Input', 'Plus', 'Badge', 'Route', 'CircleAlert']) view[name] = name
  let source
  if (standalone) {
    const { transformSync } = await import('esbuild')
    const page = read('packages/standalone/frontend/routing.tsx')
    source = transformSync(page.slice(page.indexOf('export function Routing(')).replace('export ', ''),
      { loader: 'tsx', jsxFactory: 'h' }).code + '\nRouting'
  } else {
    const page = read('client/src/60-pages/63-routing.js')
    source = page.slice(page.indexOf('function RoutingPage(')) + '\nRoutingPage'
  }
  const render = runInNewContext(source, view)
  const flatten = node => !node?.type ? [] : [node, ...node.children.flatMap(flatten)]
  const open = () => { i = 0; return flatten(render({ active: true, t: view.t })) }
  const button = tree => tree.find(node => node.type === 'Button' && node.children.includes(standalone ? 'rt.auto' : 'routing.auto'))
  assert.equal(button(open()).props.disabled, true)
  data.suggestion = suggestion
  const auto = button(open())
  assert.equal(auto.props.disabled, false)
  auto.props.onClick()
  const editor = open().find(node => node.type === (standalone ? 'RoutingEditor' : 'ChainEditor'))
  assert.equal(editor.props[standalone ? 'combo' : 'chain'], suggestion)
  assert.deepEqual(data.combos, [])
  editor.props[standalone ? 'onClose' : 'onCancel']()
  assert.equal(button(open()).props.disabled, false)
})
