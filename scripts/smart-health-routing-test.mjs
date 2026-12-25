import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildComboCatalog, comboChain, autoComboDraft, resetRotation } from '../src/combos.js'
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
const retired = 'eac_models/eac/nemotron-3-ultra'
const shared = { ...rows[0], id: 'account:a/nemotron-3-ultra' }
const archived = { ...rows[0], id: retired, accountProvider: 'eac_models', contextWindow: 1000000 }

test('stale catalogs cannot suggest a paused id or alias, but an independent namesake is usable', () => {
  const alias = { ...archived, id: 'alias', accountProvider: 'other', providerId: 'eac_models' }
  const draft = catalog => autoComboDraft({ catalog, routing: { eligible: catalog.map(row => row.id) } })
  assert.equal(draft([archived, rows[2]]), null)
  assert.equal(draft([alias, rows[2]]), null)
  assert.equal(draft([{ ...archived, id: 'eac/magpie-tts-multilingual', accountProvider: 'a' }, rows[2]]), null)
  assert.deepEqual(draft([archived, alias, shared, rows[2]]).models, [shared.id, c])
})

test('routing health excludes paused rows even when a recent enforced cooldown exists', () => {
  const raw = { days: {} }
  const stats = { get: () => raw, update: patch => Object.assign(raw, patch) }
  for (const row of [archived, shared]) recordAccountHealth(stats, {
    account: healthId('channel', row.accountProvider, 'slot'), target: healthId(row.id), kind: 'rate_limit',
    at: now, enforced: true, cooldownUntil: now + 60000,
  })
  const health = routingHealth(raw, [archived, shared], [...accounts, { id: 'slot', provider: 'eac_models', enabled: true }], now)
  assert.deepEqual(Object.keys(health), [shared.id])
})

test('a held smart choice cannot survive a pause or redirect the saved chain to its sibling', () => {
  resetRotation()
  const entry = { id: 'combo:pinned', channel: 'combo', combo: [a, b], strategy: 'smart', stickyLimit: 4 }
  assert.equal(comboChain(entry, rows)[0].id, a)
  const paused = [{ ...rows[0], providerId: 'eac_models' }, rows[1]]
  assert.deepEqual(comboChain(entry, paused), [])
  assert.equal(comboChain(entry, rows, { health: { [a]: { penalty: 2 } } })[0].id, b)
  const inner = { ...entry, id: 'combo:child', combo: [retired, a] }
  for (const strategy of ['smart', 'usage', 'pace', 'round-robin', 'fallback']) {
    assert.deepEqual(comboChain({ ...entry, strategy, combo: [b, inner.id] }, [...rows, inner]), [])
    assert.deepEqual(comboChain({ ...entry, strategy, combo: [retired] }, [archived]), [])
  }
})

test('preview keeps nested paused definitions intact and reports no capacity or candidates', async () => {
  const { createRoutingManagement } = await import('../packages/standalone/routing.mjs')
  const combos = [
    { id: 'combo:inner', name: 'Inner', models: [a, retired], strategy: 'smart', enabled: true },
    { id: 'combo:outer', name: 'Outer', models: [b, 'combo:inner'], strategy: 'smart', enabled: true },
  ]
  const original = structuredClone(combos)
  const management = createRoutingManagement({
    stores: { settings: { get: () => ({ combos }) } },
    runtime: { catalog: rows, state: () => ({ routing: {} }) }, persist: () => assert.fail('read-only'),
  })
  assert.deepEqual(buildComboCatalog(combos, rows), [])
  assert.deepEqual(management.preview({ models: ['combo:outer', c], strategy: 'smart' }), { capacity: null, order: [] })
  assert.deepEqual(new Set(management.list().paused), new Set([retired, 'combo:inner', 'combo:outer']))
  assert.deepEqual(combos, original)
  assert.equal(management.preview({ models: [a, b], strategy: 'smart' }).order.length, 2)
})

test('the runtime does not suggest a paused native alias even when its account is available', async t => {
  const { createRuntimeStores, createModelRuntime } = await import('../src/core/runtime.js')
  const fs = await import('node:fs')
  const path = await import('node:path')
  const os = await import('node:os')
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-routing-'))
  const stores = createRuntimeStores({ dataDir })
  const model = { id: 'subscription:native:demo:eac_models:old', nativeProvider: true, providerId: 'eac_models',
    subscriptionId: 'native:demo', subscriptionProvider: 'ofm-native' }
  const live = { id: 'subscription:demo/nemotron-3-ultra', subscriptionId: 'demo', subscriptionProvider: 'api' }
  const core = createModelRuntime({ ...stores, subscriptionRuntime: {
    catalog: () => [model, live], complete() { assert.fail('draft must not dispatch') },
  } })
  t.after(() => { core.dispose(); stores.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }) })
  assert.equal(core.suggestCombo(), null)
  assert.ok(!core.catalog.some(row => row.id === model.id))
  assert.ok(core.catalog.some(row => row.id === live.id))
  const { createRoutingManagement } = await import('../packages/standalone/routing.mjs')
  const manager = createRoutingManagement({ runtime: core, stores, persist: () => assert.fail('read-only') })
  assert.deepEqual(manager.list().paused, [], 'do not send hidden catalog ids to an editor without matching settings')
  assert.deepEqual(manager.preview({ models: [model.id, live.id] }), { capacity: null, order: [] })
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
    strategyName: value => value,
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
  for (const name of ['ChainCard', 'Switch', 'Pencil', 'Trash2', 'RoutingEditor', 'ChainEditor', 'PageHero', 'Button', 'Pill', 'EffectBadge', 'Section',
    'Layers3', 'RefreshCw', 'Search', 'Input', 'Plus', 'Badge', 'Route', 'CircleAlert', 'Upload', 'Download']) view[name] = name
  let source
  if (standalone) {
    const { transformSync } = await import('esbuild')
    const page = read('packages/standalone/frontend/routing.tsx')
    const names = transformSync(read('packages/standalone/frontend/eac-models.ts'), { loader: 'ts', format: 'cjs' })
    view.displayModelName = runInNewContext(names.code + '\nmodule.exports.displayModelName', { module: {} })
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

  const mixed = { ...suggestion, id: 'combo:mixed', models: [retired, a] }
  data.combos = [mixed]
  data.paused = [retired, mixed.id]
  const tree = open()
  if (standalone) {
    const toggle = tree.find(node => node.type === 'Switch')
    assert.equal(toggle.props.checked, false)
    assert.equal(toggle.props.disabled, true)
    assert.ok(tree.some(node => node.children.includes('lh.eacModels.maintenance')))
    assert.ok(tree.some(node => node.children.includes('nemotron-3-ultra')))
    assert.ok(!tree.some(node => node.children.includes(retired)))
  } else {
    const card = tree.find(node => node.type === 'ChainCard')
    assert.equal(card.props.maintenance, true)
    assert.equal(card.props.resolved.length, 0)
    card.props.onEdit()
    assert.ok(open().find(node => node.type === 'ChainEditor').props.paused.has(retired))
  }
})
