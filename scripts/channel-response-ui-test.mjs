import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { stripTypeScriptTypes } from 'node:module'
import { t as consoleT } from '../packages/standalone/frontend/i18n.mjs'

const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  .replace('exports.__test = {', 'exports.__test = { validateChannelResult,')
const settle = () => new Promise(resolve => setImmediate(resolve))
const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}
const nodes = (tree, result = []) => {
  if (Array.isArray(tree)) tree.forEach(child => nodes(child, result))
  else if (tree && typeof tree === 'object') { result.push(tree); nodes(tree.children, result) }
  return result
}

function mount(rpcImpl, page = false, channelId = 'minimax') {
  let bundle, cursor = 0, pending = [], disposed = false, lateWrites = 0
  const cells = [], cleanups = new Map(), events = new Map()
  const same = (left, right) => left && right && left.length === right.length && left.every((value, index) => Object.is(value, right[index]))
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Fragment: 'fragment',
    useState(initial) {
      const index = cursor++
      if (!(index in cells)) cells[index] = typeof initial === 'function' ? initial() : initial
      return [cells[index], value => { if (disposed) lateWrites++; cells[index] = typeof value === 'function' ? value(cells[index]) : value }]
    },
    useRef(initial) { return cells[cursor++] ??= { current: initial } },
    useMemo(factory, deps) {
      const index = cursor++
      if (!same(cells[index]?.deps, deps)) cells[index] = { deps, value: factory() }
      return cells[index].value
    },
    useCallback(callback, deps) { return react.useMemo(() => callback, deps) },
    useEffect(setup, deps) {
      const index = cursor++
      if (!same(cells[index], deps)) { cells[index] = deps; pending.push({ index, setup }) }
    },
  }
  const window = {
    __ModuleLoader__: { load: value => { bundle = value } },
    addEventListener: (name, callback) => events.set(name, callback),
    removeEventListener: name => events.delete(name),
    dispatchEvent() {},
  }
  const timers = new Set()
  new Function('window', 'setInterval', 'clearInterval', source)(window, (fn, delay) => {
    const timer = { fn, delay }; timers.add(timer); return timer
  }, timer => timers.delete(timer))
  const api = bundle.factory(() => react).__test
  const props = {
    channel: { id: channelId, name: 'MiniMax' },
    status: { accounts: { total: 1, enabled: 1 } },
    t: key => api.DICT.zh[key] ?? key,
    onChanged() {}, onError() {}, rpc: rpcImpl,
    ctx: { connection: { rpc: { call: async (_base, _name, request) => ({ ok: true, value: await rpcImpl(request.method, request.payload) }) } } },
    summary: { channels: { state: 'ready' } },
  }
  const render = () => {
    cursor = 0; pending = []
    const tree = page ? api.ChannelsPage(props) : api.ChannelCard(props)
    for (const { index, setup } of pending) { cleanups.get(index)?.(); cleanups.set(index, setup()) }
    return tree
  }
  const button = label => nodes(render()).find(node => node.type === 'button' && node.children.includes(label))
  render()
  return {
    api, props, events, render, button, timers,
    text: () => JSON.stringify(render()),
    unmount() { disposed = true; for (const cleanup of cleanups.values()) cleanup?.() },
    get lateWrites() { return lateWrites },
  }
}

const account = { id: 'one', nickname: '账号一', enabled: true }
const good = {
  'account.list': { accounts: [account] },
  'model.list': { models: [{ id: 'model-one', name: '模型一', disabled: false }] },
  'credits.status': { accounts: [{ accountId: 'one', status: { todayCheckedIn: true, todayCredit: 12 } }] },
  'credits.balances': { accounts: [{ accountId: 'one', balance: { total: 456 } }] },
}

for (const [method, key, fold] of [
  ['account.list', 'accounts', '账号'], ['model.list', 'models', '模型'],
  ['credits.status', 'accounts', '账号'], ['credits.balances', 'accounts', null],
]) {
  for (const broken of [{}, null, [null], [false], [{ id: {}, accountId: {} }]]) {
    let damaged = true
    const app = mount(async name => name === method && damaged ? { [key]: broken } : good[name])
    await settle()
    if (fold) { await app.button(fold).props.onClick(); await settle() }
    assert.ok(app.text().includes('渠道返回的数据格式无效'), `${method}: ${JSON.stringify(broken)} shows a recoverable error`)
    damaged = false
    await app.button(method === 'credits.balances' ? '刷新余额' : '重试').props.onClick()
    await settle()
    assert.ok(!app.text().includes('渠道返回的数据格式无效'), `${method} retry clears its own error`)
    assert.ok(app.text().includes(method === 'model.list' ? '模型一' : method === 'credits.balances' ? '456' : '账号一'))
    app.unmount()
  }
}
console.log('ok channel RPC arrays reject objects, null and invalid records; retries recover actual cards')

// Exercise the actual account button and status dialog with an isolated local RPC.
{
  let started = 0, polls = 0, changed = 0
  const initialRead = deferred()
  const app = mount(async (method, payload) => {
    if (method === 'account.create') {
      started++
      assert.equal(payload.provider, 'minimaxintl')
      return { accountId: 'fixture' }
    }
    if (method !== 'login.poll') return good[method]
    assert.equal(payload.accountId, 'fixture')
    if (++polls === 1) { await initialRead.promise; throw Error('sensitive-internal-error') }
    return polls === 2 ? { done: false } : { done: true, success: true, login: 'fixture user' }
  }, false, 'minimaxintl')
  app.props.onChanged = () => { changed++ }
  await app.button('添加账号').props.onClick()
  const text = () => app.text()
  assert.match(text(), /等待授权/)
  const tick = Array.from(app.timers).find(timer => timer.delay === 3000).fn
  const first = tick()
  await tick()
  assert.equal(polls, 1, 'one pending read must not overlap another')
  initialRead.resolve(); await first
  assert.match(text(), /暂时无法读取本机登录状态/)
  const unreadable = nodes(app.render()).find(node => node.props.role === 'status' && /暂时无法读取/.test(node.children.join('')))
  assert.ok(unreadable && !unreadable.props.className?.includes('ofm_scanline'))
  assert.doesNotMatch(text(), /sensitive-internal-error/)
  await tick()
  assert.match(text(), /等待授权/)
  assert.doesNotMatch(text(), /暂时无法读取本机登录状态/)
  await tick()
  assert.match(text(), /已接入：fixture user/)
  assert.equal(started, 1)
  assert.equal(changed, 1)
  app.unmount()
}
console.log('ok account channel recovers a single authorized login after unreadable and pending local status')

for (const provider of ['minimaxintl', 'minimax', 'trae']) {
  const requests = []
  const app = mount(async (method, payload) => {
    if (method === 'account.create') return { accountId: 'fixture' }
    if (method === 'login.poll') return { done: true, success: false, error: '授权码已过期' }
    if (method === 'account.delete' || method === 'login.cancel') requests.push([method, { ...payload }])
    return good[method]
  }, false, provider)
  await app.button('添加账号').props.onClick()
  await app.button('取消').props.onClick()
  assert.deepEqual(requests, [['login.cancel', { provider, accountId: 'fixture' }]])
  assert.doesNotMatch(app.text(), /等待授权/)
  await app.button('添加账号').props.onClick()
  assert.match(app.text(), /等待授权/)
  await Array.from(app.timers).find(timer => timer.delay === 3000).fn()
  assert.match(app.text(), /登录未完成：授权码已过期/)
  assert.doesNotMatch(app.text(), /等待授权/)
  app.unmount()
}

{
  let cancellations = 0
  const pending = deferred()
  const app = mount(async method => {
    if (method === 'account.create') return { accountId: 'fixture' }
    if (method === 'login.poll') return pending.promise
    if (method === 'login.cancel' && ++cancellations === 1) throw new Error('private fixture detail')
    return good[method]
  }, false, 'minimaxintl')
  await app.button('添加账号').props.onClick()
  assert.match(app.text(), /等待授权/)
  const poll = Array.from(app.timers).find(timer => timer.delay === 3000).fn()
  await app.button('取消').props.onClick()
  pending.resolve({ done: true, success: true })
  await poll
  assert.doesNotMatch(app.text(), /private fixture detail|已接入：/)
  assert.match(app.text(), /取消失败/)
  const alert = nodes(app.render()).find(node => node.props.role === 'alert' && /取消失败/.test(node.children.join('')))
  assert.ok(alert, 'failed cancellation must be announced')
  assert.doesNotMatch(alert.props.className ?? '', /ofm_scanline/, 'actionable errors must not fade like pending status')
  await app.button('取消').props.onClick()
  assert.equal(cancellations, 2)
  assert.doesNotMatch(app.text(), /取消失败|等待授权/)
  app.unmount()
}

const validation = mount(async method => good[method])
await settle()
const { validateChannelResult } = validation.api
for (const value of [null, {}, { statuses: [] }, { statuses: { minimax: null } }, { statuses: { minimax: { accounts: [] } } }, { statuses: { minimax: { accounts: { total: {} } } } }]) {
  assert.throws(() => validateChannelResult('provider.status', value), error => error.code === 'INVALID_CHANNEL_RESPONSE')
}
for (const value of [
  { accounts: [{ ...account, nickname: {} }] }, { accounts: [{ ...account, enabled: {} }] },
]) assert.throws(() => validateChannelResult('account.list', value))
for (const value of [
  { accounts: [{ accountId: 'one', balance: [] }] },
  { accounts: [{ accountId: 'one', balance: { total: 1, packages: {} } }] },
  { accounts: [{ accountId: 'one', balance: { total: 1, packages: [null] } }] },
]) assert.throws(() => validateChannelResult('credits.balances', value))
assert.throws(() => validateChannelResult('credits.status', { accounts: [{ accountId: 'one', status: [] }] }))
validateChannelResult('credits.status', { accounts: [{ accountId: 'one', status: null }] })
validateChannelResult('credits.balances', { accounts: [{ accountId: 'one', balance: null, error: '无法读取配额' }] })
const liveModels = refreshedAt => ({ ...good['model.list'], catalog: { source: 'live', refreshedAt, refreshSupported: true } })
const fetched = '2026-12-03T04:50:00.000Z'
for (const refreshedAt of [fetched, Date.parse(fetched), '2024-02-29T23:30:00Z', '2024-03-01T00:30:00+01:00']) {
  validateChannelResult('model.list', liveModels(refreshedAt))
}
for (const cached of [true, false]) {
  validateChannelResult('model.list', { ...liveModels(fetched), catalog: { ...liveModels(fetched).catalog, cached } })
}
assert.throws(() => validateChannelResult('model.list', { models: [], catalog: { source: 'static-snapshot', snapshotDate: '2026-09-27', cached: true } }),
  { code: 'INVALID_CHANNEL_RESPONSE' }, 'only a live catalog may carry the cached flag')
assert.throws(() => validateChannelResult('model.list', { ...liveModels(fetched), catalog: { ...liveModels(fetched).catalog, cached: 'yes' } }),
  { code: 'INVALID_CHANNEL_RESPONSE' }, 'cached must be a boolean')
// A remote browser can be behind the host. Freeze its clock for the exact cutoff.
const realNow = Date.now
try {
  const browserNow = Date.parse(fetched)
  Date.now = () => browserNow
  const cutoff = browserNow + 5 * 60_000
  for (const ms of [browserNow + 5_000, cutoff]) {
    validateChannelResult('model.list', liveModels(new Date(ms).toISOString()))
    validateChannelResult('model.list', liveModels(ms))
  }
  for (const stamp of [cutoff + 1, new Date(cutoff + 1).toISOString()]) {
    assert.throws(() => validateChannelResult('model.list', liveModels(stamp)), { code: 'INVALID_CHANNEL_RESPONSE' })
  }
} finally { Date.now = realNow }
const future = Date.now() + 86_400_000
for (const refreshedAt of [
  undefined, null, false, {}, [], '', 'not-a-date', '0', '12/03/2025', '2025-12-03', '2025-12-03T04:50:00',
  '2025-02-29T04:50:00.000Z', '2024-02-30T04:50:00+01:00', '2024-01-01T24:00:00Z', '2024-01-01T00:00:00+25:00',
  NaN, Infinity, -1, 1.5, 1e20, future, new Date(future).toISOString(),
]) {
  assert.throws(() => validateChannelResult('model.list', liveModels(refreshedAt)),
    error => error.code === 'INVALID_CHANNEL_RESPONSE', `${String(refreshedAt)} cannot name a catalog instant`)
}
validateChannelResult('model.list', { models: [], catalog: { source: 'static-snapshot', snapshotDate: '2026-09-27' } })
validateChannelResult('model.list', { models: [] })
validation.unmount()
console.log('ok damaged account state, provider records, nested balance packages and catalog instants fail at the shared boundary')

let catalogTime = '2026-02-30T00:00:00.000Z'
const catalogCard = mount(async method => method === 'model.list' ? liveModels(catalogTime) : good[method])
catalogCard.props.channel = { id: 'qodercn', name: 'Qoder CN' }
await settle()
await catalogCard.button('模型').props.onClick()
await settle()
assert.match(catalogCard.text(), /渠道返回的数据格式无效/)
assert.doesNotMatch(catalogCard.text(), /官方实时目录|Invalid Date/)
catalogTime = fetched
await catalogCard.button('重试').props.onClick()
await settle()
assert.match(catalogCard.text(), /官方实时目录/)
assert.doesNotMatch(catalogCard.text(), /渠道返回的数据格式无效|Invalid Date|2026-09-27/)
catalogCard.unmount()
console.log('ok Qoder replaces a malformed live timestamp with the retried catalog')

for (const broken of [null, [], { minimax: null }, { minimax: { accounts: { total: {} } } }]) {
  let damaged = true
  const app = mount(async method => method === 'provider.status'
    ? { statuses: damaged ? broken : { minimax: { accounts: { total: 1, enabled: 1 } } } }
    : {}, true)
  await settle()
  assert.ok(app.text().includes('渠道返回的数据格式无效'), 'the actual channel directory exposes invalid provider data immediately')
  damaged = false
  await app.button('重试').props.onClick(); await settle()
  assert.ok(!app.text().includes('渠道返回的数据格式无效'))
  app.unmount()
}
console.log('ok shared channel directory validates provider status records and retries without cold-start delays')

for (const [method, fold] of [['account.list', '账号'], ['model.list', '模型'], ['credits.status', '账号']]) {
  const old = deferred(), next = deferred()
  let reads = 0
  const app = mount(async name => name === method ? ++reads === 1 ? old.promise : next.promise : good[name])
  const opened = app.button(fold).props.onClick()
  await settle(); app.render()
  app.events.get('ofm:channels')()
  await settle()
  next.resolve(good[method]); await settle()
  old.resolve({ [method === 'model.list' ? 'models' : 'accounts']: [null] })
  await opened; await settle()
  assert.ok(!app.text().includes('渠道返回的数据格式无效'), `${method}: stale failure must not replace current data`)
  if (method !== 'credits.status') assert.ok(app.text().includes(method === 'model.list' ? '模型一' : '账号一'))
  app.unmount()
}
for (const [method, fold] of [['account.list', '账号'], ['model.list', '模型'], ['credits.status', '账号'], ['credits.balances', null]]) {
  const read = deferred()
  const app = mount(async name => name === method ? read.promise : good[name])
  if (fold) void app.button(fold).props.onClick()
  await settle(); app.unmount()
  read.resolve({ [method === 'model.list' ? 'models' : 'accounts']: [null] }); await settle()
  assert.equal(app.lateWrites, 0, `${method}: unmount fences late invalid responses`)
}
console.log('ok account, model and check-in reads fence stale failures and all reads fence unmounts')

const oldBalance = deferred()
let balanceReads = 0
const balanceRace = mount(async method => method === 'credits.balances' && ++balanceReads === 1 ? oldBalance.promise
  : method === 'credits.claimAll' ? { summary: { claimed: 1 }, results: [] } : good[method])
await balanceRace.button('一键领取').props.onClick(); await settle()
oldBalance.resolve({ accounts: {} }); await settle()
assert.ok(balanceRace.text().includes('456'))
assert.ok(!balanceRace.text().includes('渠道返回的数据格式无效'), 'a stale malformed balance cannot replace the post-write reading')
balanceRace.unmount()

const compact = mount(async method => method === 'credits.balances' ? { accounts: {} } : good[method])
compact.props.compact = true
await settle()
assert.ok(nodes(compact.render()).some(node => node.props.role === 'alert'), 'collapsed cards expose malformed balance errors')
assert.ok(compact.button('重试'), 'collapsed cards offer recovery without opening the account panel')
compact.unmount()

const boundarySource = fs.readFileSync(new URL('../packages/standalone/frontend/components/channel-error-boundary.tsx', import.meta.url), 'utf8')
const boundaryCode = stripTypeScriptTypes(boundarySource).replace(/^import .*$/gm, '').replace('export class ', 'class ')
class Component {
  constructor(props) { this.props = props; this.state = {} }
  setState(update) { this.state = { ...this.state, ...update(this.state) } }
}
const context = {
  Component, t: consoleT,
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
}
vm.runInNewContext(boundaryCode + '\nglobalThis.Boundary = ChannelErrorBoundary', context)
const boundary = new context.Boundary({ children: 'actual channel subtree' })
assert.equal(boundary.render().children[0], 'actual channel subtree')
boundary.state = { ...boundary.state, ...context.Boundary.getDerivedStateFromError(new Error('render failure')) }
const failed = boundary.render()
assert.equal(failed.props.role, 'alert')
nodes(failed).find(node => node.type === 'button').props.onClick()
assert.equal(boundary.render().children[0], 'actual channel subtree')
assert.equal(boundary.render().props.key, 1)
const channels = fs.readFileSync(new URL('../packages/standalone/frontend/channels.mjs', import.meta.url), 'utf8')
assert.match(channels, /root\.render\(h\(ChannelErrorBoundary/)
assert.match(channels, /return shared\.validateChannelResult\(method, result\.value\)/)
const browser = fs.readFileSync(new URL('../packages/standalone/frontend/components/channel-browser.tsx', import.meta.url), 'utf8')
assert.match(browser, /shared\.validateChannelResult\('provider.status'/)
console.log('ok standalone channel error boundary renders a local failure and remounts on retry')
