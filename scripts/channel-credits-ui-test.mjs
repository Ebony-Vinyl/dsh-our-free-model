import assert from 'node:assert/strict'
import fs from 'node:fs'

/** 实际共享组件的余额能力、查询反馈与请求交错回归。 */
export async function verifyChannelCreditsUi() {
  const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    .replace('exports.__test = {', 'exports.__test = { ChannelCard, DICT,')
  const settle = () => new Promise(resolve => setImmediate(resolve))
  function mount(provider, rpcImpl, storage = new Map(), compact = false) {
    let bundle, cursor = 0, effects = []
    const cells = [], calls = [], errors = [], events = new Map()
    const window = {
      __ModuleLoader__: { load: value => { bundle = value } },
      localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
      addEventListener: (name, callback) => events.set(name, callback),
      removeEventListener: name => events.delete(name),
    }
    const react = {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      Fragment: 'fragment',
      useState(initial) {
        const index = cursor++
        if (!(index in cells)) cells[index] = typeof initial === 'function' ? initial() : initial
        return [cells[index], value => { cells[index] = typeof value === 'function' ? value(cells[index]) : value }]
      },
      useRef(initial) { return cells[cursor++] ??= { current: initial } },
      useEffect(fn) { effects.push(fn) },
      useMemo: fn => fn(),
      useCallback: fn => fn,
    }
    new Function('window', source)(window)
    const { ChannelCard, DICT } = bundle.factory(() => react).__test
    const props = {
      channel: { id: provider, name: provider },
      compact,
      status: { accounts: { total: 2, enabled: 2 }, models: { total: 0 } },
      t: key => DICT.zh[key],
      onChanged() {},
      onError: (_channel, error) => errors.push(error.message),
      rpc: async (method, payload) => {
        calls.push({ method, payload })
        return rpcImpl(method, payload)
      },
    }
    function render() {
      cursor = 0; effects = []
      return ChannelCard(props)
    }
    function nodes(tree) {
      const all = []
      const visit = node => {
        if (Array.isArray(node)) return node.forEach(visit)
        if (!node || typeof node !== 'object') return
        all.push(node); visit(node.children)
      }
      visit(tree)
      return all
    }
    const button = label => nodes(render()).find(node => node.type === 'button' && node.children.includes(label))
    const text = () => JSON.stringify(render())
    render()
    const load = effects[0], subscribe = effects[2]
    const cleanup = load()
    subscribe()
    return { calls, errors, cells, button, text, cleanup, events, nodes: () => nodes(render()) }
  }
  const claimable = new Set(['lobsterai', 'qoder', 'qodercn', 'trae', 'loomy', 'minimax', 'minimaxintl', 'zcode'])
  for (const provider of [...claimable, 'cline', 'raccoon', 'gemini']) {
    const app = mount(provider, async () => ({ accounts: [] }))
    await settle()
    assert.equal(app.calls[0].method, 'credits.balances', `${provider} 必须查询已有后端余额能力`)
    assert.equal(app.calls[0].payload.provider, provider)
    assert.ok(app.button('刷新余额'))
    assert.equal(Boolean(app.button('一键领取')), claimable.has(provider), `${provider} 必须单独判断签到能力`)
    if (provider === 'zcode') assert.ok(app.text().includes('剩余 Token'))
    if (provider === 'cline') assert.ok(app.text().includes('USD'))
    if (provider === 'gemini') assert.ok(app.text().includes('剩余配额'))
    app.cleanup()
  }

  let fail = false
  const accountRows = [{ id: 'one', nickname: '账号一', enabled: true }, { id: 'two', nickname: '账号二', enabled: true }]
  const zcodeCard = mount('zcode', async method => ({ accounts: method === 'account.list' ? accountRows
    : method === 'credits.balances' ? [{ accountId: 'one', balance: { total: 8000000 } }] : [] }))
  await settle()
  zcodeCard.button('账号').props.onClick()
  await settle()
  assert.ok(zcodeCard.text().includes('有余额不代表能在 OFM 中聊天'))
  zcodeCard.cleanup()

  let balances = [
    { accountId: 'one', balance: { total: 0 } },
    { accountId: 'two', balance: null, error: '凭据已失效，请重新登录' },
  ]
  const app = mount('minimax', async method => {
    if (method === 'account.list') return { accounts: accountRows }
    if (method === 'credits.status') return { accounts: [{ accountId: 'one', status: { todayCheckedIn: true, todayCredit: 10 } }] }
    if (method === 'credits.balances') {
      if (fail) throw new Error('网络暂时断开')
      return { accounts: balances }
    }
    if (method === 'credits.claimAll') return { summary: { claimed: 0 }, results: [{ accountId: 'two', outcome: { kind: 'failed', message: '签到凭据过期' } }] }
    throw new Error(`意外的 RPC ${method}`)
  })
  await settle()
  assert.ok(app.text().includes('1 个账号未能查询余额'))
  app.button('账号').props.onClick()
  await settle()
  assert.ok(app.text().includes('凭据已失效，请重新登录'))
  assert.ok(app.text().includes('剩余积分 0'), '零余额必须显示，不能变成查询失败')
  assert.ok(app.text().includes('今日已领 10'), '签到状态只解包一次')
  fail = true
  app.button('刷新余额').props.onClick()
  await settle()
  assert.equal(app.calls.filter(row => row.method === 'credits.balances').at(-1).payload.force, true, '手动重试必须跳过配额缓存')
  assert.ok(app.text().includes('余额查询失败：网络暂时断开'))
  assert.equal(app.button('刷新余额').props.disabled, false)
  fail = false
  balances = accountRows.map(row => ({ accountId: row.id, balance: { total: 123 } }))
  app.button('刷新余额').props.onClick()
  await settle()
  assert.ok(app.text().includes('剩余积分 123'))
  assert.ok(!app.text().includes('网络暂时断开'))
  const beforeEvent = app.calls.length
  app.events.get('ofm:channels')()
  await settle()
  assert.ok(app.calls.slice(beforeEvent).some(row => row.method === 'credits.balances'), '账号变化事件必须刷新余额')
  app.button('一键领取').props.onClick()
  await settle()
  assert.ok(app.text().includes('领取失败：签到凭据过期'), '后端领取失败不能伪装成无可领积分')
  app.cleanup()

  const unconfirmedApp = mount('minimax', async method => {
    if (method === 'account.list') return { accounts: accountRows }
    if (method === 'credits.balances') return { accounts: [] }
    if (method === 'credits.claimAll') return {
      summary: { claimed: 0, totalCredit: 0, failed: 0, unconfirmed: 1, coversToday: 0, totalByUnit: { token: 0, credit: 0 } },
      results: [{ accountId: 'one', outcome: { kind: 'unconfirmed', message: '签到请求已返回成功，但积分明细没有新增入账，未确认到账' } }],
    }
    throw new Error(`意外的 RPC ${method}`)
  })
  await settle()
  unconfirmedApp.button('一键领取').props.onClick()
  await settle()
  const unconfirmedText = unconfirmedApp.text()
  assert.ok(unconfirmedText.includes('未确认到账 1 个账号'), 'unconfirmed outcomes need an explicit notice')
  assert.ok(unconfirmedText.includes('签到请求已返回成功，但积分明细没有新增入账，未确认到账'), 'notice carries backend outcome.message')
  assert.ok(unconfirmedText.includes('稍后刷新余额或重新签到确认'), 'notice gives a retry path')
  assert.ok(!unconfirmedText.includes('今天没有可领取的积分'), 'unconfirmed must not render as nothing to claim')
  assert.ok(!unconfirmedText.includes('已领取 0 个账号'), 'unconfirmed must not render as success')
  unconfirmedApp.cleanup()

  let resolveOld, resolveNew, readCount = 0
  const race = mount('qoder', async method => {
    if (method === 'credits.balances') {
      readCount++
      return new Promise(resolve => { if (readCount === 1) resolveOld = resolve; else resolveNew = resolve })
    }
    if (method === 'account.list') return { accounts: accountRows }
    if (method === 'credits.claimAll') return { summary: { claimed: 1, totalCredit: 100 }, results: [] }
    throw new Error(`意外的 RPC ${method}`)
  })
  const busyText = race.text()
  assert.ok(busyText.includes('余额查询中'))
  race.events.get('ofm:channels')()
  assert.equal(readCount, 1, '轮询和事件共用正在执行的只读请求')
  const claimButton = race.button('一键领取')
  claimButton.props.onClick()
  claimButton.props.onClick()
  await settle()
  assert.equal(race.calls.filter(row => row.method === 'credits.claimAll').length, 1, '重复点击不能重复领取')
  assert.equal(readCount, 2, '写入后必须查询新余额，不能复用写入前的在途请求')
  resolveNew({ accounts: [{ accountId: 'one', balance: { total: 456 } }] })
  await settle()
  resolveOld({ accounts: [{ accountId: 'one', balance: { total: 123 } }] })
  await settle()
  assert.ok(race.text().includes('456'))
  assert.ok(!race.text().includes('"123"'), '旧请求晚到不能覆盖新余额')
  race.cleanup()

  let resolveUnmount
  const unmounted = mount('qoder', async () => new Promise(resolve => { resolveUnmount = resolve }))
  unmounted.cleanup()
  resolveUnmount({ accounts: [{ accountId: 'one', balance: { total: 999 } }] })
  await settle()
  assert.equal(unmounted.cells[4], undefined, '卸载后不回写余额')

  const quota = mount('gemini', async method => method === 'account.list'
    ? { accounts: [accountRows[0]] }
    : { accounts: [{ accountId: 'one', balance: { total: 60, packages: [{ name: '5 小时', remaining: 80 }, { name: '每周', remaining: 40 }] } }] })
  await settle()
  quota.button('账号').props.onClick()
  await settle()
  assert.ok(quota.text().includes('5 小时 80% · 每周 40%'), '不同配额窗口不能相加成积分')
  assert.ok(quota.text().includes('已查询 1 个账号'))
  quota.cleanup()

  const preference = new Map()
  const precisionRpc = async method => ({ accounts: method === 'credits.balances'
    ? [{ accountId: 'one', balance: { total: 1999.75 } }, { accountId: 'two', balance: { total: 0 } }]
    : method === 'account.list' ? accountRows : [] })
  const assertBalanceGroup = (card, state) => {
    const all = card.nodes()
    const button = all.find(node => node.type === 'button' && node.children.includes('显示完整余额'))
    const total = all.find(node => node.props.className === 'ofm_credittotal')
    assert.ok(button && total, state)
    const group = all.find(node => node.children.includes(button))
    assert.deepEqual(group.children.filter(Boolean), [total, button],
      `#1190 ${state}: the total and its display toggle must wrap together`)
  }
  const zcode = mount('zcode', precisionRpc, new Map(), true)
  await settle()
  assertBalanceGroup(zcode, 'collapsed ZCode card')
  zcode.button('管理').props.onClick()
  await settle()
  assert.ok(zcode.nodes().some(node => node.props.className === 'ofm_acctlist'), 'ZCode accounts actually expanded')
  assertBalanceGroup(zcode, 'expanded ZCode card')
  zcode.button('收起').props.onClick()
  assertBalanceGroup(zcode, 'ZCode card after collapsing')
  zcode.cleanup()

  const precise = mount('minimax', precisionRpc, preference)
  await settle()
  assertBalanceGroup(precise, 'channel detail card')
  assert.ok(precise.text().includes('2.0K'), 'compact display remains the default')
  assert.equal(precise.button('显示完整余额').props['aria-pressed'], false)
  precise.button('显示完整余额').props.onClick()
  assert.equal(preference.get('ofm.credits.full'), 'true')
  assert.ok(precise.text().includes('1,999.75'), 'full balance preserves grouping and fractional credits')
  precise.button('账号').props.onClick()
  await settle()
  assert.ok(precise.text().includes('剩余积分 1,999.75'))
  assert.ok(precise.text().includes('剩余积分 0'))
  const reloaded = mount('minimax', precisionRpc, preference)
  await settle()
  assert.equal(reloaded.button('显示完整余额').props['aria-pressed'], true, 'full-balance choice survives remount')
  assert.ok(reloaded.text().includes('1,999.75'))
  reloaded.button('显示完整余额').props.onClick()
  assert.ok(reloaded.text().includes('2.0K'))
  precise.cleanup(); reloaded.cleanup()

  let ordered = [...accountRows], releaseOrder
  let holdOrder = true
  const ordering = mount('minimax', async (method, payload) => {
    if (method === 'account.list') return { accounts: [...ordered] }
    if (method === 'account.reorder') {
      if (holdOrder) await new Promise(resolve => { releaseOrder = resolve })
      ordered = payload.orderedIds.map(id => ordered.find(row => row.id === id))
      return {}
    }
    return { accounts: [] }
  })
  await settle()
  ordering.button('账号').props.onClick()
  await settle()
  const accountNodes = () => ordering.nodes().filter(node => node.props.className?.split(' ').includes('ofm_acct'))
  const labelsIn = row => JSON.stringify(row.children)
  assert.equal(accountNodes().length, 2)
  assert.ok(!labelsIn(accountNodes()[0]).includes('上移'), 'first account has no move-up action')
  assert.ok(!labelsIn(accountNodes()[1]).includes('下移'), 'last account has no move-down action')
  ordering.button('下移').props.onClick()
  assert.deepEqual(ordering.calls.find(row => row.method === 'account.reorder').payload, { provider: 'minimax', orderedIds: ['two', 'one'] })
  assert.ok(ordering.nodes().filter(node => node.type === 'button' && (node.children.includes('上移') || node.children.includes('下移'))).every(node => node.props.disabled), 'all reorder controls are disabled while saving')
  releaseOrder()
  await settle()
  assert.ok(labelsIn(accountNodes()[0]).includes('账号二'), 'saved order is reloaded from the real RPC callback')
  holdOrder = false
  ordering.button('上移').props.onClick()
  await settle()
  assert.deepEqual(ordering.calls.filter(row => row.method === 'account.reorder').at(-1).payload.orderedIds, ['one', 'two'])
  assert.ok(labelsIn(accountNodes()[0]).includes('账号一'))
  assert.equal(ordering.errors.length, 0)
  ordering.cleanup()
  console.log('ok channel credit precision and account-order UI callbacks (#440/#935)')

  // #1555: Loomy unchecked-in daily check-in hint on 0-balance row and read-only claim notice.
  const loomyCard = mount('loomy', async method => {
    if (method === 'account.list') return { accounts: [{ id: 'loomy-1', nickname: 'Loomy 主号', enabled: true }] }
    if (method === 'credits.balances') return {
      accounts: [{
        accountId: 'loomy-1',
        balance: { total: 0, packages: [{ name: '永久积分', remaining: 0 }, { name: '每日赠送', remaining: 0 }] },
        extra: { dailyCheckInHint: '今日签到未领取，请在 Loomy 官方客户端领取' },
      }],
    }
    if (method === 'credits.status') return {
      accounts: [{
        accountId: 'loomy-1',
        status: { todayCheckedIn: false, actionRequired: true, activityName: '今日签到未领取，请在 Loomy 官方客户端领取' },
      }],
    }
    if (method === 'credits.claimAll') return {
      summary: { claimed: 0 },
      results: [{
        accountId: 'loomy-1',
        outcome: { kind: 'inactive', actionRequired: true, coversToday: false, message: '今日签到未领取，请在 Loomy 官方客户端领取' },
      }],
    }
    return { accounts: [] }
  })
  await settle()
  loomyCard.button('账号').props.onClick()
  await settle()
  assert.ok(loomyCard.text().includes('今日签到未领取，请在 Loomy 官方客户端领取'), 'Loomy zero-balance unchecked-in row must show official-client hint')
  loomyCard.button('一键领取').props.onClick()
  await settle()
  assert.ok(loomyCard.text().includes('今日签到未领取，请在 Loomy 官方客户端领取'), 'Loomy claim action must surface actionRequired hint')
  assert.equal(loomyCard.errors.length, 0)
  loomyCard.cleanup()
  console.log('ok  #1555 Loomy UI: zero-balance manual check-in hint and actionRequired claim notice')
}
