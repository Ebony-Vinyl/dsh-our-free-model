import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

let bundle
const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  .replace('exports.__test = {', 'exports.__test = { ChannelCard, DICT,')
new Function('window', source)({ __ModuleLoader__: { load: value => { bundle = value } } })
let cells, effects, cursor
const react = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  Fragment: 'fragment',
  useState(initial) {
    const index = cursor++
    const slots = cells
    if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial
    return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value }]
  },
  useRef(initial) { return cells[cursor++] ??= { current: initial } },
  useEffect(effect) { effects.push(effect) },
  useCallback: callback => callback,
  useMemo: callback => callback(),
}
const { ChannelCard, DICT } = bundle.factory(() => react).__test
const testState = (on, overriddenByEnv = false) => ({ on, overriddenByEnv })
const settle = () => new Promise(resolve => setImmediate(resolve))

function find(tree, predicate) {
  if (Array.isArray(tree)) return tree.map(node => find(node, predicate)).find(Boolean)
  if (!tree || typeof tree !== 'object') return undefined
  return predicate(tree) ? tree : find(tree.children, predicate)
}

function render(component, props, slots) {
  cells = slots
  effects = []
  cursor = 0
  return { tree: component(props), effects }
}

function modelCard(provider, rpc, locale = 'zh', open = 'models') {
  return render(ChannelCard, {
    channel: { id: provider, name: provider, org: 'Fixture' },
    status: { models: { total: 0, disabled: 0 } },
    t: key => DICT[locale][key], rpc, onError() {}, onChanged() {},
  }, [open]).tree
}
const locatePanel = tree => find(tree, node => node.type?.name === 'TraeAgentV3Control')

function mountControl(panel) {
  const slots = []
  const control = () => render(panel.type, panel.props, slots)
  const cleanup = control().effects[0]()
  const view = () => control().tree
  return {
    view, cleanup,
    switch: () => {
      const toggle = find(view(), node => node.props.label === panel.props.t('chan.model.agentV3'))
      return toggle.type(toggle.props).props
    },
  }
}

test('TRAE alone has a localized Agent v3 switch in its model settings', () => {
  const rpc = async () => testState(false)
  assert.equal(locatePanel(modelCard('cline', rpc)), undefined)
  assert.equal(locatePanel(modelCard('trae', rpc, 'zh', 'accounts')), undefined)
  for (const locale of ['zh', 'en', 'ru']) {
    const panel = locatePanel(modelCard('trae', rpc, locale))
    assert.ok(panel, `TRAE model settings must show the Agent v3 switch (${locale})`)
    const view = render(panel.type, panel.props, []).tree
    assert.ok(DICT[locale]['chan.model.agentV3'])
    assert.ok(DICT[locale]['chan.model.agentV3Hint'])
    assert.ok(find(view, node => node.children.includes(DICT[locale]['chan.model.agentV3Hint'])))
  }
})

test('the Agent v3 switch reads the default, prevents duplicate writes and rolls back a failed write', async () => {
  const calls = []
  let pending
  const rpc = async (method, payload) => {
    calls.push({ method, payload })
    if (method === 'model.getAgentV3') return testState(false)
    return new Promise((resolve, reject) => { pending = { resolve, reject } })
  }
  const panel = locatePanel(modelCard('trae', rpc))
  assert.ok(panel, 'TRAE model settings must show the Agent v3 switch')
  const control = mountControl(panel)
  try {
    assert.equal(control.switch().disabled, true)
    await settle()
    assert.equal(control.switch()['aria-checked'], 'false')
    assert.equal(control.switch().disabled, false)
    const staleClick = control.switch().onClick
    staleClick()
    staleClick()
    assert.equal(control.switch()['aria-checked'], 'true')
    assert.equal(control.switch().disabled, true)
    assert.deepEqual(calls, [
      { method: 'model.getAgentV3', payload: { provider: 'trae' } },
      { method: 'model.setAgentV3', payload: { provider: 'trae', on: true } },
    ])
    pending.reject(new Error('fixture write failed'))
    await settle()
    assert.equal(control.switch()['aria-checked'], 'false')
    assert.equal(control.switch().disabled, false)
    assert.ok(find(control.view(), node => node.props.role === 'alert'
      && node.children.includes(DICT.zh['chan.model.agentV3WriteFailed'])))
    control.switch().onClick()
    pending.resolve(testState(true))
    await settle()
    assert.equal(control.switch()['aria-checked'], 'true')
    assert.equal(control.switch().disabled, false)
    assert.equal(find(control.view(), node => node.props.role === 'alert'), undefined)
  } finally { control.cleanup?.() }
})

test('the Agent v3 switch shows the effective environment override as read-only', async () => {
  const calls = []
  const rpc = async (method, payload) => {
    calls.push({ method, payload })
    return testState(true, true)
  }
  const panel = locatePanel(modelCard('trae', rpc, 'en'))
  assert.ok(panel, 'TRAE model settings must show the Agent v3 switch')
  const control = mountControl(panel)
  try {
    await settle()
    assert.equal(control.switch()['aria-checked'], 'true')
    assert.equal(control.switch().disabled, true)
    assert.ok(find(control.view(), node => node.children.includes(DICT.en['chan.model.agentV3Env'])))
    control.switch().onClick()
    assert.deepEqual(calls, [{ method: 'model.getAgentV3', payload: { provider: 'trae' } }])
  } finally { control.cleanup?.() }
})
