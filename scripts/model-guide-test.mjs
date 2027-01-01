import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { GUIDE_TASKS, guideFiltersFor, guideAvailability, guideMeasurement, guideRankScore, selectGuideModels, sortGuideModels } from '../src/model-guide.js'
import { readClientSource } from './build-client.mjs'
import fs from 'node:fs'

test('NVIDIA embedding entries stay out of all chat recommendations', () => {
  const registry = JSON.parse(fs.readFileSync(new URL('../src/providers/registry.json', import.meta.url), 'utf8'))
  const provider = registry.find(row => row.id === 'eac_models')
  const embeddings = provider.models
    .filter(row => row.kind === 'embedding')
    .map(row => ({ id: `eac_models/${row.id}`, name: row.name, channel: 'eac', kind: row.kind, routable: true }))
  assert.equal(embeddings.length, 2)
  for (const task of GUIDE_TASKS) assert.equal(selectGuideModels(embeddings, guideFiltersFor(task)).total, 0)
})

const model = (id, facts = {}) => ({ id, name: id, channel: 'test', routable: true, reasoning: true, contextWindow: 262144, maxOutput: 32768, ...facts })

test('task presets enforce declared capacities and capabilities', () => {
  const catalog = [model('full', { vision: true }), model('no-reasoning', { reasoning: false }), model('small', { contextWindow: 16384 }), model('short-output', { maxOutput: 4096 })]
  for (const task of ['code', 'creative']) assert.deepEqual(selectGuideModels(catalog, guideFiltersFor(task)).recommendations.map(row => row.model.id), ['full'])
  assert.equal(selectGuideModels(catalog, guideFiltersFor('document')).total, 2)
  assert.deepEqual(selectGuideModels(catalog, guideFiltersFor('vision')).recommendations.map(row => row.model.id), ['full'])
  assert.equal(GUIDE_TASKS.length, 4)
})

test('available models precede unprobed and unavailable rows even without TTFT', () => {
  const catalog = [model('unavailable', { availability: 'unavailable', availabilitySource: 'manual', ttftMs: 1 }), model('unknown-fast', { availabilitySource: 'probe', ttftMs: 1 }), model('available-unknown-time', { availability: 'available' }), model('available-measured', { availability: 'available', availabilitySource: 'manual', ttftMs: 900 }), model('hidden', { routable: false, availability: 'available', availabilitySource: 'manual', ttftMs: 0 })]
  const filters = { ...guideFiltersFor('code'), routable: 'all' }
  assert.deepEqual(selectGuideModels(catalog, filters).recommendations.map(row => row.model.id), ['available-measured', 'available-unknown-time', 'unknown-fast'])
})

test('unknown, null and invalid capacities never pass a positive threshold', () => {
  for (const contextWindow of [undefined, null, 0, -1, NaN, Infinity, '262144']) {
    assert.equal(selectGuideModels([model('unknown', { contextWindow })], guideFiltersFor('document')).total, 0)
  }
  assert.equal(selectGuideModels([], guideFiltersFor('code')).total, 0)
})

test('visual selection requires explicit support; no means false, not missing', () => {
  const catalog = [model('yes', { vision: true }), model('no', { vision: false }), model('unknown')]
  assert.deepEqual(selectGuideModels(catalog, guideFiltersFor('vision')).recommendations.map(row => row.model.id), ['yes'])
  assert.deepEqual(selectGuideModels(catalog, { ...guideFiltersFor('vision'), vision: 'no' }).recommendations.map(row => row.model.id), ['no'])
})

test('availability filters distinguish listing, transport failure and throttling', () => {
  const catalog = [model('listed', { availability: 'unknown', availabilitySource: 'listing' }), model('unknown'), model('throttled', { availability: 'throttled' }), model('transport', { availabilityState: 'transport-unavailable' })]
  for (const availability of ['listed', 'unknown', 'throttled', 'transport-unavailable']) {
    const result = selectGuideModels(catalog, { ...guideFiltersFor('code'), availability })
    assert.equal(result.total, 1)
    assert.equal(guideAvailability(result.recommendations[0].model), availability)
  }
})

test('TTFT is local evidence and missing sample or timestamp stays unknown', () => {
  assert.deepEqual(guideMeasurement(model('m', { availabilitySource: 'manual', ttftMs: 0, probedAt: 1234, sample: 'OK' })), { ttftMs: 0, at: 1234, sample: 'OK' })
  assert.deepEqual(guideMeasurement(model('m', { availabilitySource: 'listing', ttftMs: 1, probedAt: 1234, sample: 'OK' })), { ttftMs: undefined, at: undefined, sample: undefined })
  assert.deepEqual(guideMeasurement(model('m', { availabilitySource: 'probe', ttftMs: 300 })), { ttftMs: 300, at: undefined, sample: undefined })
})

test('the recommended order ranks a live model above a faster unavailable one', () => {
  const dead = model('fast-dead', { availability: 'unavailable', availabilitySource: 'manual', ttftMs: 50 })
  const live = model('live-slow', { availability: 'available', availabilitySource: 'manual', ttftMs: 1200 })
  const listed = model('listed', { availability: 'unknown', availabilitySource: 'listing' })
  const sorted = sortGuideModels([dead, listed, live], 'recommended')
  assert.deepEqual(sorted.map(row => row.id), ['live-slow', 'listed', 'fast-dead'])
  assert.ok(guideRankScore(live) > guideRankScore(dead))
  // A larger context adds a bounded bonus but cannot outrank a live model.
  assert.ok(guideRankScore(model('huge-unprobed', { availability: 'unknown', contextWindow: 1_048_576 })) < guideRankScore(live))
})

test('explicit orders answer their own question and stay deterministic', () => {
  const rows = [
    model('slow', { availability: 'available', availabilitySource: 'probe', ttftMs: 2000, contextWindow: 128_000 }),
    model('fast', { availability: 'available', availabilitySource: 'probe', ttftMs: 120, contextWindow: 262_144 }),
    model('wide', { availability: 'available', availabilitySource: 'probe', ttftMs: 900, contextWindow: 1_048_576 }),
  ]
  assert.deepEqual(sortGuideModels(rows, 'ttft').map(row => row.id), ['fast', 'wide', 'slow'])
  assert.deepEqual(sortGuideModels(rows, 'context').map(row => row.id), ['wide', 'fast', 'slow'])
  assert.deepEqual(sortGuideModels(rows, 'name').map(row => row.id), ['fast', 'slow', 'wide'])
})

test('first-token order and rank only trust local measurements', () => {
  const rows = [
    model('listed', { availability: 'unknown', availabilitySource: 'listing', ttftMs: 1 }),
    model('slow', { availability: 'available', availabilitySource: 'probe', ttftMs: 800 }),
    model('instant', { availability: 'available', availabilitySource: 'probe', ttftMs: 0 }),
    model('unknown', { availability: 'unknown', availabilitySource: 'probe' }),
  ]
  assert.deepEqual(sortGuideModels(rows, 'ttft').map(row => row.id), ['instant', 'slow', 'listed', 'unknown'])
  // A listing-only TTFT is not local evidence, so it cannot improve the rank.
  const listed = model('listed', { availability: 'available', availabilitySource: 'listing', ttftMs: 1 })
  const listedSlow = model('listed', { availability: 'available', availabilitySource: 'listing', ttftMs: 9000 })
  assert.equal(guideRankScore(listed), guideRankScore(listedSlow))
  // A measured zero-millisecond first token is a real sample and earns the bonus.
  const measuredZero = model('zero', { availability: 'available', availabilitySource: 'probe', ttftMs: 0 })
  const measuredSlow = model('slow', { availability: 'available', availabilitySource: 'probe', ttftMs: 4000 })
  assert.ok(guideRankScore(measuredZero) > guideRankScore(measuredSlow))
})

test('selection is bounded, deterministic and does not mutate input', () => {
  const catalog = ['c', 'b', 'a', 'd'].map(id => model(id))
  const before = structuredClone(catalog)
  const result = selectGuideModels(catalog, guideFiltersFor('code'))
  assert.equal(result.total, 4)
  assert.deepEqual(result.models.map(row => row.id), ['a', 'b', 'c', 'd'])
  assert.deepEqual(result.recommendations.map(row => row.model.id), ['a', 'b', 'c'])
  assert.deepEqual(catalog, before)
  assert.deepEqual(result.recommendations[0].reasons, { vision: false, reasoning: true, minContext: 32768, minOutput: 8192, routable: true })
})

test('the full fact-matched list stays ordered while recommendations stay bounded', () => {
  const catalog = ['e', 'd', 'c', 'b', 'a'].map(id => model(id))
  const result = selectGuideModels(catalog, guideFiltersFor('code'))
  assert.equal(result.models.length, 5)
  assert.equal(result.recommendations.length, 3)
  assert.deepEqual(result.models.map(row => row.id), ['a', 'b', 'c', 'd', 'e'])
})

test('the plugin embeds the same pure rules consumed by the desktop', () => {
  const part = readClientSource().parts.find(entry => entry.name === 'src/model-guide.js')
  assert.ok(part)
  const shared = vm.runInNewContext(`${part.bytes.toString('utf8')}\n({ guideFiltersFor, selectGuideModels })`)
  const catalog = [model('vision', { vision: true }), model('text')]
  for (const task of GUIDE_TASKS) {
    assert.deepEqual(JSON.parse(JSON.stringify(shared.selectGuideModels(catalog, shared.guideFiltersFor(task)))), selectGuideModels(catalog, guideFiltersFor(task)))
  }
})

test('the plugin guide opens the owning page even when several channels share a picker route', () => {
  let bundle
  const window = {
    __ModuleLoader__: { load: value => { bundle = value } },
    localStorage: { getItem: key => key === 'ofm.tab' ? 'guide' : null },
  }
  vm.runInNewContext(readClientSource().bytes.toString('utf8'), { window })
  let cursor = 0
  const state = []
  const actions = []
  const react = {
    createElement(type, props, ...children) {
      if (children.includes('guide.openModels')) actions.push(props.onClick)
      return { type, props, children }
    },
    useState(initial) {
      const index = cursor++
      if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial
      return [state[index], value => { state[index] = typeof value === 'function' ? value(state[index]) : value }]
    },
    useRef: current => ({ current }),
    useCallback: callback => callback,
    useMemo: compute => compute(),
    useEffect() {},
  }
  const { Shell } = bundle.factory(() => react).__test
  const cases = [
    [{ channel: 'combo' }, 'routing'],
    [{ channel: 'subscription', nativeProvider: true }, 'studio'],
    [{ channel: 'subscription' }, 'workspace'],
    [{ channel: 'trae', accountChannel: true }, 'channels'],
    [{ channel: 'aggregate' }, 'aggregate'],
    [{ channel: 'eac' }, 'eac'],
    [{ channel: 'anonymous' }, 'free'],
    [{ channel: 'extension' }, 'free'],
    [{ channel: 'kilo' }, 'free'],
    [{ channel: undefined }, 'free'],
  ]
  for (const route of ['our-free-model', 'our-free-model-region']) {
    for (const [facts, target] of cases) {
      state.length = 0
      const data = { settings: { enabled: true }, catalog: [model('candidate', { route, ...facts })] }
      const render = () => {
        cursor = 0
        return Shell({ t: key => key, data }).children.find(node => node?.props?.role === 'tabpanel')
      }
      const guide = render().children[0]
      guide.type(guide.props)
      assert.equal(actions.length, 1)
      actions.pop()()
      const selected = render()
      assert.equal(selected.props['aria-labelledby'], `ofm-tab-${target}`, `${route}: ${JSON.stringify(facts)}`)
      const page = selected.children[0]
      if (target === 'workspace') assert.equal(page.props.section, 'accounts')
      if (target === 'studio') assert.match(page.type(page.props).props.src, /\/studio\/\?page=native$/)
    }
  }
})
