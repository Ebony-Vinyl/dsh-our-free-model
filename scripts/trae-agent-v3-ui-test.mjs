import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { standaloneSharedUi } from './lib/standalone-shared-ui.mjs'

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

let bundle
const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  .replace('exports.__test = {', 'exports.__test = { ChannelCard, DICT,')
new Function('window', source)({ __ModuleLoader__: { load: value => { bundle = value } } })
// 独立端不另写渠道卡片，构建时从 client.js 转换出同一组件，两端都要验证。
const standaloneModule = standaloneSharedUi().load('\0ofm-shared-client')
const standalonePrefix = "import * as React from 'react'; export const shared ="
assert.ok(standaloneModule.startsWith(standalonePrefix), 'the standalone shared module changed shape')
const HOSTS = {
  plugin: bundle.factory(() => react).__test,
  standalone: new Function('React', `return ${standaloneModule.slice(standalonePrefix.length)}`)(react),
}
const { DICT } = HOSTS.plugin
const LOCALES = ['zh', 'en', 'ru']
const SWITCHES = [
  { suffix: 'AgentV3', copyKey: 'agentV3', label: 'Agent v3' },
  { suffix: 'AgentV5', copyKey: 'agentV5', label: 'Agent v5' },
  { suffix: 'AgentIncremental', copyKey: 'agentIncremental', label: 'incremental sending' },
]
const HINTS = ['agentV3Hint', 'agentV5Hint', 'agentIncrementalHint', 'agentIncrementalScope', 'agentIncrementalNeedsV3']

const testState = (on, overriddenByEnv = false) => ({ on, overriddenByEnv })
const settle = () => new Promise(resolve => setImmediate(resolve))
const copy = (locale, key) => DICT[locale][`chan.model.${key}`]

function find(tree, predicate) {
  if (Array.isArray(tree)) return tree.map(node => find(node, predicate)).find(Boolean)
  if (!tree || typeof tree !== 'object') return undefined
  return predicate(tree) ? tree : find(tree.children, predicate)
}
const hasText = (tree, text) => find(tree, node => node.children.includes(text)) !== undefined

function render(component, props, slots) {
  cells = slots
  effects = []
  cursor = 0
  return { tree: component(props), effects }
}

function modelCard(provider, rpc, { locale = 'zh', open = 'models', host = 'plugin' } = {}) {
  return render(HOSTS[host].ChannelCard, {
    channel: { id: provider, name: provider, org: 'Fixture' },
    status: { models: { total: 0, disabled: 0 } },
    t: key => HOSTS[host].DICT[locale][key], rpc, onError() {}, onChanged() {},
  }, [open]).tree
}
const locatePanel = tree => find(tree, node => node.type?.name === 'TraeAgentControls')

/** 保存三个开关的服务端状态；`hold` 的写入由用例决定成败，`failReads` 的读取直接失败。 */
function preferences(initial = {}, { hold = [], failReads = [] } = {}) {
  const state = { AgentV3: testState(true), AgentV5: testState(false), AgentIncremental: testState(false), ...initial }
  const calls = []
  const pending = {}
  const rpc = async (method, payload) => {
    calls.push({ method, payload })
    const [, action, suffix] = /^model\.(get|set)(\w+)$/.exec(method)
    if (action === 'get') {
      if (failReads.includes(suffix)) throw new Error('fixture read failed')
      return state[suffix]
    }
    if (hold.includes(suffix)) return new Promise((resolve, reject) => { pending[suffix] = { resolve, reject } })
    return state[suffix] = testState(payload.on)
  }
  return { rpc, pending, calls, writes: () => calls.filter(call => call.method.startsWith('model.set')) }
}

function mount(rpc, options) {
  const panel = locatePanel(modelCard('trae', rpc, options))
  assert.ok(panel, 'TRAE model settings must show the agent switches')
  const slots = []
  const switchSlots = {}
  const control = () => render(panel.type, panel.props, slots)
  const cleanups = control().effects.map(effect => effect())
  const section = copyKey => {
    const label = panel.props.t(`chan.model.${copyKey}`)
    const view = find(control().tree, node => typeof node.type === 'function' && node.props.label === label)
    assert.ok(view, `missing switch ${copyKey}`)
    return view.type(view.props)
  }
  return {
    section,
    switch: copyKey => {
      const toggle = find(section(copyKey), node => node.type?.name === 'Switch')
      return render(toggle.type, toggle.props, switchSlots[copyKey] ??= []).tree.props
    },
    cleanup: () => cleanups.forEach(cleanup => cleanup?.()),
  }
}

for (const host of Object.keys(HOSTS)) {
  test(`${host}: only TRAE shows the localized agent switches with the verified defaults`, async () => {
    const { rpc, writes } = preferences()
    assert.equal(locatePanel(modelCard('cline', rpc, { host })), undefined)
    assert.equal(locatePanel(modelCard('trae', rpc, { host, open: 'accounts' })), undefined)
    for (const locale of LOCALES) {
      const control = mount(rpc, { host, locale })
      try {
        await settle()
        for (const { copyKey } of SWITCHES) {
          assert.equal(control.switch(copyKey)['aria-checked'], String(copyKey === 'agentV3'))
          assert.ok(hasText(control.section(copyKey), copy(locale, `${copyKey}Hint`)), `${copyKey} hint (${locale})`)
        }
        assert.ok(hasText(control.section('agentIncremental'), copy(locale, 'agentIncrementalScope')))
      } finally { control.cleanup() }
    }
    assert.deepEqual(writes(), [])
  })

  test(`${host}: incremental sending stays locked while Agent v3 is off`, async () => {
    for (const locale of LOCALES) {
      // 已保存为开启的旧偏好也不能在 v3 关闭时操作，Agent v5 开启不代替 v3。
      for (const saved of [false, true]) {
        const { rpc, writes } = preferences({ AgentV3: testState(false), AgentV5: testState(true), AgentIncremental: testState(saved) })
        const control = mount(rpc, { host, locale })
        try {
          await settle()
          assert.equal(control.switch('agentV3').disabled, false)
          assert.equal(control.switch('agentIncremental').disabled, true)
          assert.equal(control.switch('agentIncremental')['aria-checked'], String(saved))
          assert.equal(control.section('agentIncremental').props.className, 'ofm_switchlocked')
          assert.ok(hasText(control.section('agentIncremental'), copy(locale, 'agentIncrementalNeedsV3')))
          control.switch('agentIncremental').onClick()
          await settle()
          assert.deepEqual(writes(), [])
        } finally { control.cleanup() }
      }
    }
  })

  test(`${host}: incremental sending follows the saved Agent v3 state`, async () => {
    const { rpc, pending, writes } = preferences({ AgentV3: testState(false) }, { hold: ['AgentV3'] })
    const control = mount(rpc, { host })
    const incremental = () => control.switch('agentIncremental')
    const needsV3 = () => hasText(control.section('agentIncremental'), copy('zh', 'agentIncrementalNeedsV3'))
    const saveV3 = async on => {
      control.switch('agentV3').onClick()
      assert.equal(incremental().disabled, true, 'locked until the Agent v3 write is confirmed')
      pending.AgentV3.resolve(testState(on))
      await settle()
    }
    try {
      await settle()
      control.switch('agentV3').onClick()
      assert.equal(incremental().disabled, true)
      pending.AgentV3.reject(new Error('fixture write failed'))
      await settle()
      assert.equal(incremental().disabled, true, 'a failed Agent v3 write must not unlock incremental sending')
      assert.equal(needsV3(), true)

      await saveV3(true)
      assert.equal(incremental().disabled, false)
      assert.equal(control.section('agentIncremental').props.className, undefined)
      assert.equal(needsV3(), false)
      for (const on of [true, false, true]) {
        incremental().onClick()
        await settle()
        assert.equal(incremental()['aria-checked'], String(on))
        assert.equal(incremental().disabled, false)
      }
      assert.deepEqual(writes().filter(call => call.method === 'model.setAgentIncremental').map(call => call.payload), [
        { provider: 'trae', on: true }, { provider: 'trae', on: false }, { provider: 'trae', on: true },
      ])

      await saveV3(false)
      assert.equal(incremental().disabled, true)
      assert.equal(needsV3(), true)
    } finally { control.cleanup() }
  })
}

test('incremental sending stays locked while Agent v3 is loading or unreadable', async () => {
  const { rpc, writes } = preferences({}, { failReads: ['AgentV3'] })
  const control = mount(rpc)
  try {
    for (let round = 0; round < 2; round++) {
      assert.equal(control.switch('agentIncremental').disabled, true)
      assert.equal(hasText(control.section('agentIncremental'), copy('zh', 'agentIncrementalNeedsV3')), false,
        'an unknown Agent v3 state must not be reported as off')
      control.switch('agentIncremental').onClick()
      await settle()
    }
    assert.ok(hasText(control.section('agentV3'), copy('zh', 'agentV3ReadFailed')))
    assert.deepEqual(writes(), [])
  } finally { control.cleanup() }
})

test('an Agent v3 environment override decides whether incremental sending is available', async () => {
  for (const on of [true, false]) {
    const control = mount(preferences({ AgentV3: testState(on, true) }).rpc)
    try {
      await settle()
      assert.equal(control.switch('agentV3').disabled, true)
      assert.equal(control.switch('agentIncremental').disabled, !on)
    } finally { control.cleanup() }
  }
})

for (const { suffix, copyKey, label } of SWITCHES) {
  // 增量发送只有在 v3 开启后才能操作，读写与回滚行为在该前提下验证。
  const base = suffix === 'AgentIncremental' ? { AgentV3: testState(true) }
    : suffix === 'AgentV3' ? { AgentV3: testState(false) } : {}

  test(`the ${label} switch reads the default, prevents duplicate writes and rolls back a failed write`, async () => {
    const { rpc, calls, pending, writes } = preferences(base, { hold: [suffix] })
    const control = mount(rpc)
    try {
      assert.equal(control.switch(copyKey).disabled, true)
      await settle()
      assert.deepEqual(calls, SWITCHES.map(row => ({ method: `model.get${row.suffix}`, payload: { provider: 'trae' } })))
      assert.equal(control.switch(copyKey)['aria-checked'], 'false')
      assert.equal(control.switch(copyKey).disabled, false)
      const staleClick = control.switch(copyKey).onClick
      staleClick()
      staleClick()
      assert.equal(control.switch(copyKey)['aria-checked'], 'true')
      assert.equal(control.switch(copyKey).disabled, true)
      assert.deepEqual(writes(), [{ method: `model.set${suffix}`, payload: { provider: 'trae', on: true } }])
      pending[suffix].reject(new Error('fixture write failed'))
      await settle()
      assert.equal(control.switch(copyKey)['aria-checked'], 'false')
      assert.equal(control.switch(copyKey).disabled, false)
      assert.ok(find(control.section(copyKey), node => node.props.role === 'alert'
        && node.children.includes(copy('zh', `${copyKey}WriteFailed`))))
      control.switch(copyKey).onClick()
      pending[suffix].resolve(testState(true))
      await settle()
      assert.equal(control.switch(copyKey)['aria-checked'], 'true')
      assert.equal(control.switch(copyKey).disabled, false)
      assert.equal(find(control.section(copyKey), node => node.props.role === 'alert'), undefined)
    } finally { control.cleanup() }
  })

  test(`the ${label} switch shows the effective environment override as read-only`, async () => {
    const { rpc, writes } = preferences({ ...base, [suffix]: testState(true, true) })
    const control = mount(rpc, { locale: 'en' })
    try {
      await settle()
      assert.equal(control.switch(copyKey)['aria-checked'], 'true')
      assert.equal(control.switch(copyKey).disabled, true)
      assert.ok(hasText(control.section(copyKey), copy('en', `${copyKey}Env`)))
      control.switch(copyKey).onClick()
      assert.deepEqual(writes(), [])
    } finally { control.cleanup() }
  })
}

test('the agent switch copy is complete in every language and free of internal development terms', () => {
  const internal = /PR\s*#|#\d+|单元测试|实测|移植|unit[- ]test|battle-tested|ported from|модульн|портирован|обкатан|dsh-connect-trae|create_agent_task|\/api\//i
  const keysOf = locale => Object.keys(DICT[locale]).filter(key => key.startsWith('chan.model.agent')).sort()
  for (const locale of LOCALES) {
    assert.deepEqual(keysOf(locale), keysOf('zh'), `${locale} agent copy keys`)
    for (const key of keysOf(locale)) {
      assert.ok(DICT[locale][key].trim(), `${locale} ${key} is empty`)
      assert.doesNotMatch(DICT[locale][key], internal, `${locale} ${key}`)
    }
    for (const key of HINTS) assert.ok(copy(locale, key), `${locale} ${key} is missing`)
  }
  const expected = {
    zh: { on: /默认走官方的新版任务通道/, off: /默认关闭/, onDefault: /默认开启/, experimental: /实验性/, fallback: /回退到 Agent v3/, turnOff: /随时关闭/, session: /会话 ID 保持不变/, full: /独立端或网关.*随机会话 ID.*全量发送/ },
    en: { on: /use the new official task transport by default/, off: /Off by default/, onDefault: /On by default/, experimental: /experimental/i, fallback: /falls back to Agent v3/, turnOff: /turn this off at any time/, session: /same conversation ID/, full: /standalone service or a gateway.*full history.*random conversation ID/ },
    ru: { on: /по умолчанию использует новый официальный транспорт задач/, off: /По умолчанию выключено/, onDefault: /По умолчанию включено/, experimental: /экспериментально/i, fallback: /переключается на Agent v3/, turnOff: /выключить в любой момент/, session: /постоянным ID диалога/, full: /автономную службу или шлюз.*случайный ID.*вся история/ },
  }
  for (const locale of LOCALES) {
    const { on, off, onDefault, experimental, fallback, turnOff, session, full } = expected[locale]
    assert.match(copy(locale, 'agentV3Hint'), on, `${locale} agentV3Hint`)
    assert.match(copy(locale, 'agentV5Hint'), off, `${locale} agentV5Hint`)
    assert.match(copy(locale, 'agentIncrementalHint'), onDefault, `${locale} agentIncrementalHint`)
    for (const key of ['agentV5Hint', 'agentIncremental']) assert.match(copy(locale, key), experimental, `${locale} ${key}`)
    assert.match(copy(locale, 'agentV5Hint'), fallback)
    assert.match(copy(locale, 'agentV5Hint'), turnOff)
    const scope = copy(locale, 'agentIncrementalScope')
    assert.match(scope, /Agent v3/)
    assert.match(scope, /Agent v5/)
    assert.match(scope, session)
    assert.match(scope, full)
  }
})
