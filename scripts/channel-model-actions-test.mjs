import assert from 'node:assert/strict'
import fs from 'node:fs'

/** 挂载实际共享渠道卡片，检查批量操作及加载、失败、重复点击路径。 */
export async function verifyChannelModelActions() {
  let bundle
  const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    .replace('exports.__test = {', 'exports.__test = { ChannelCard, DICT,')
  const window = { __ModuleLoader__: { load: value => { bundle = value } } }
  new Function('window', source)(window)
  let cursor = 0
  const cells = []
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Fragment: 'fragment',
    useState(initial) {
      const index = cursor++
      if (!(index in cells)) cells[index] = typeof initial === 'function' ? initial() : initial
      return [cells[index], value => { cells[index] = typeof value === 'function' ? value(cells[index]) : value }]
    },
    useRef(initial) {
      const index = cursor++
      return cells[index] ??= { current: initial }
    },
    useEffect() {},
    useMemo: callback => callback(),
    useCallback: callback => callback,
  }
  const { ChannelCard, DICT } = bundle.factory(() => react).__test
  let rows = [{ id: 'one', disabled: false }, { id: 'two', disabled: true }]
  let changed = 0
  const calls = [], errors = []
  let fail = false, release
  let hold = false
  let failMany = null
  const modelSummary = () => ({
    total: rows.length,
    disabled: rows.filter(row => row.disabled === true).length,
  })
  const props = {
    channel: { id: 'lobsterai', name: 'LobsterAI', org: '测试', accent: '#C7000B' },
    status: { accounts: { total: 0, enabled: 0 }, models: modelSummary() },
    t: key => DICT.zh[key],
    onChanged: () => {
      changed++
      props.status.models = modelSummary()
    },
    onError: (_channel, error) => errors.push(error.message),
    rpc: async (method, payload) => {
      calls.push({ method, payload })
      if (method === 'model.setDisabledMany') {
        if (failMany === (payload.disabled ? 'close' : 'open')) throw new Error('分组更新失败')
        rows = rows.map(row => payload.modelIds.includes(row.id) ? { ...row, disabled: payload.disabled } : row)
        if (payload.disabled && failMany === 'close-response') throw new Error('关闭分组的响应丢失')
        return {}
      }
      if (method === 'model.setAllDisabled') {
        if (hold) await new Promise(resolve => { release = resolve })
        if (fail) throw new Error('批量更新失败')
        rows = rows.map(row => ({ ...row, disabled: payload.disabled }))
        return {}
      }
      assert.equal(method, 'model.list')
      return { models: rows }
    },
  }
  const render = () => { cursor = 0; return ChannelCard(props) }
  render()
  cells[0] = 'models'
  cells[2] = rows
  const findNodes = (tree, predicate) => {
    const result = []
    const visit = node => {
      if (Array.isArray(node)) { node.forEach(visit); return }
      if (!node || typeof node !== 'object') return
      if (predicate(node)) result.push(node)
      visit(node.children)
    }
    visit(tree)
    return result
  }
  const buttons = tree => findNodes(tree, node => node.type === 'button')
  const button = (label, tree = render()) => buttons(tree).find(node => node.children.includes(label))
  const summaryCount = () => {
    const [summary] = findNodes(render(), node => node.type === 'span' &&
      node.children.includes(DICT.zh['chan.meta.models'] + ' '))
    return summary.children.find(child => child?.type === 'b').children[0]
  }
  const setCatalog = models => {
    cells[2] = rows = models
    props.status.models = modelSummary()
  }
  const settle = () => new Promise(resolve => setImmediate(resolve))
  assert.equal(button('全部开启').props.disabled, false)
  assert.equal(button('全部关闭').props.disabled, false)
  assert.ok(button('开启') && button('关闭'), '单模型按钮应说明将执行的动作，不能将动作伪装成当前状态')
  hold = true
  button('全部关闭').props.onClick()
  button('全部开启').props.onClick()
  assert.equal(calls.length, 1, '同一批操作完成前重复点击只能发送一次请求')
  assert.deepEqual(calls[0], { method: 'model.setAllDisabled', payload: { provider: 'lobsterai', disabled: true } })
  const busy = render()
  assert.ok(buttons(busy).every(node => node.props.className === 'ofm_foldtoggle' || node.props.disabled),
    '批量请求期间禁用单模型和其他写入按钮')
  assert.equal(button('全部关闭', busy).props['aria-busy'], 'true')
  release()
  await settle()
  assert.ok(cells[2].every(row => row.disabled === true))
  assert.equal(changed, 1)
  assert.equal(calls.filter(call => call.method === 'model.list').length, 1)
  assert.equal(button('全部关闭').props.disabled, false)
  hold = false
  button('全部开启').props.onClick()
  await settle()
  assert.ok(cells[2].every(row => row.disabled === false))
  assert.equal(changed, 2)
  assert.equal(calls.filter(call => call.method === 'model.setDisabled').length, 0, '禁止逐模型循环写入')
  fail = true
  button('全部关闭').props.onClick()
  await settle()
  assert.deepEqual(errors, ['批量更新失败'])
  assert.ok(cells[2].every(row => row.disabled === false), '失败后不能虚构新的开关状态')
  assert.equal(changed, 2)
  assert.equal(button('全部开启').props.disabled, false, '失败后恢复操作能力')
  cells[2] = undefined
  assert.equal(button('全部开启'), undefined, '加载中不能批量修改')
  cells[2] = []
  assert.equal(button('全部关闭'), undefined, '空目录不能批量修改')

  // #123：仅在免费、收费均已标注时提供分组开关。
  const freeLabel = '开启免费，关闭收费'
  const free = { id: 'free', isFree: true, disabled: true }
  const paid = { id: 'paid', isFree: false, disabled: false }
  const paid2 = { id: 'paid2', isFree: false, disabled: false }
  const unknown = { id: 'unknown', disabled: false }
  const unknownOff = { id: 'unknown-off', disabled: true }
  const dead = { id: 'unknown-dead', dead: true, disabled: false }

  setCatalog([paid, unknown])
  assert.equal(button(freeLabel), undefined, '缺少已知免费模型时不显示')
  setCatalog([free])
  assert.equal(button(freeLabel), undefined, '全是免费模型时不显示')
  setCatalog([free, unknown, unknownOff, dead])
  assert.equal(button(freeLabel), undefined, '计费未知的模型不能充当收费组')

  const openFree = { method: 'model.setDisabledMany', payload: { provider: 'lobsterai', modelIds: ['free'], disabled: false } }
  const closePaid = { method: 'model.setDisabledMany', payload: { provider: 'lobsterai', modelIds: ['paid', 'paid2'], disabled: true } }
  const reload = { method: 'model.list', payload: { provider: 'lobsterai' } }
  setCatalog([free, paid, paid2, unknown, unknownOff, dead])
  calls.length = 0
  const freeClick = button(freeLabel).props.onClick
  const closeAllClick = button('全部关闭').props.onClick
  freeClick()
  freeClick()
  closeAllClick()
  assert.deepEqual(calls, [openFree], '同一批次进行中不能重复点击或触发全部关闭')
  const freeBusy = render()
  assert.equal(button(freeLabel, freeBusy).props['aria-busy'], 'true')
  assert.equal(button(freeLabel, freeBusy).props.disabled, true)
  assert.equal(button('全部关闭', freeBusy).props.disabled, true)
  await settle()
  assert.deepEqual(calls, [openFree, closePaid, reload], '只写已标价分组，成功后读取一次模型列表')
  assert.deepEqual(cells[2].map(row => row.disabled), [false, true, true, false, true, false])
  assert.equal(changed, 3)
  assert.equal(summaryCount(), '3/6')

  for (const { failure, writes, disabled, count, error } of [
    { failure: 'open', writes: [openFree], disabled: [true, false, false], count: '2/3', error: '分组更新失败' },
    { failure: 'close', writes: [openFree, closePaid], disabled: [false, false, false], count: '3/3', error: '分组更新失败' },
    { failure: 'close-response', writes: [openFree, closePaid], disabled: [false, true, true], count: '1/3', error: '关闭分组的响应丢失' },
  ]) {
    setCatalog([free, paid, paid2])
    failMany = failure
    const before = changed
    calls.length = 0
    button(freeLabel).props.onClick()
    await settle()
    assert.deepEqual(calls, [...writes, reload], failure)
    assert.equal(errors.at(-1), error, failure)
    assert.deepEqual(cells[2].map(row => row.disabled), disabled, failure)
    assert.equal(changed, before + 1, '失败后也应通知父级重新获取计数')
    assert.equal(summaryCount(), count, '列表与父级计数都以重载后的状态为准')
    assert.equal(button(freeLabel).props.disabled, false, '失败后恢复操作能力')
  }
}
