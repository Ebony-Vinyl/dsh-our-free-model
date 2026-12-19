/**
 * 跨天巡检：常驻进程过了零点也要补一轮签到。
 *
 * 只测「什么时候该叫 runIfDue」，不碰真实渠道 —— `claim()` 用替身并计数，
 * 断言的是可观测的调用次数，而不是内部实现。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { fileURLToPath } from 'node:url'

const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-checkin-tick-'))
process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch

// 用 typescript 的 transpileModule 而不是 Node 内置 strip：后者不支持构造函数参数
// 属性（依赖链里的 channel-pack-store 就用了），会直接抛 ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX。
const ts = (await import('typescript')).default

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
    if (context.parentURL?.startsWith(sourceRoot) && specifier.startsWith('.') && specifier.endsWith('.js')) {
      const target = new URL(specifier.slice(0, -3) + '.ts', context.parentURL)
      if (fs.existsSync(target)) return { url: target.href, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith(sourceRoot) && url.endsWith('.ts')) return {
      format: 'module', shortCircuit: true,
      source: ts.transpileModule(fs.readFileSync(fileURLToPath(url), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        fileName: fileURLToPath(url),
      }).outputText,
    }
    return nextLoad(url, context)
  },
})

const { createAutoCheckin, createAutoCheckinStore, AUTO_CHECKIN_FILE, AUTO_CHECKIN_TICK_MS, AUTO_CHECKIN_RETRY_MS } =
  await import('../vendor/channel-pack/src/auto-checkin.ts')

let checks = 0
const check = async (name, run) => {
  await run()
  checks++
  console.log(`ok   ${name}`)
}

const EMPTY_DOC = () => ({
  enabled: true, lastDate: '', lastResult: '', lastAt: 0,
  channels: [], todayDate: '', today: [], dismissedRunAt: 0,
})

/** UTC+8 的某个时刻 → 毫秒时间戳（避免手算时区）。 */
const utc8 = (date, hour = 12) => Date.parse(`${date}T00:00:00+08:00`) + hour * 3_600_000

function harness({ doc = {}, clock = utc8('2026-10-27', 16) } = {}) {
  const state = { clock, claims: [], providers: ['fixture'], listCalls: 0, listFailure: false }
  const stored = { ...EMPTY_DOC(), ...doc }
  const timers = { start: null, tick: null }
  const checkin = createAutoCheckin({
    store: { load: () => stored, save: value => Object.assign(stored, value), flush() {} },
    now: () => state.clock,
    listProviderIds: async () => {
      state.listCalls++
      if (state.listFailure) throw new Error('fixture enumeration failed')
      return state.providers
    },
    claim: async provider => {
      state.claims.push(provider)
      // coversToday=false → 不记 lastDate，正好用来观察退避
      return state.respond ? state.respond(provider)
        : { ok: true, value: { summary: { claimed: 1, coversToday: false }, accounts: [] } }
    },
    delayMs: 0,
    tickMs: 1_000,
    schedule: fn => { timers.start = fn; return { cancel() {} } },
    scheduleTick: (fn, ms) => { timers.tick = { fn, ms, cancelled: false }; return { cancel() { timers.tick.cancelled = true; timers.tick = null } } },
    warn() {},
  })
  return { checkin, stored, timers, state }
}

const settle = () => new Promise(resolve => setImmediate(resolve))

const checkinFile = path.join(scratch, 'channel-pack', AUTO_CHECKIN_FILE)
const fileStore = warnings => createAutoCheckinStore({
  profileContext: { home: scratch }, logger: { warn: message => warnings.push(message) },
})
async function assertDisabledFileStore(warnings) {
  let listCalls = 0, claimCalls = 0
  const checkin = createAutoCheckin({
    store: fileStore(warnings),
    listProviderIds: async () => { listCalls++; return ['fixture'] },
    claim: async () => { claimCalls++; return { ok: true, value: {} } },
  })
  assert.equal(checkin.state().enabled, false)
  await checkin.runIfDue()
  assert.equal(listCalls, 0)
  assert.equal(claimCalls, 0)
}

await check('missing auto-checkin document keeps the enabled default', async () => {
  const warnings = []
  assert.equal(fileStore(warnings).load().enabled, true)
  assert.deepEqual(warnings, [])
})

await check('valid disabled document prevents automatic claims', async () => {
  fs.mkdirSync(path.dirname(checkinFile), { recursive: true })
  fs.writeFileSync(checkinFile, JSON.stringify({ enabled: false }))
  const warnings = []
  await assertDisabledFileStore(warnings)
  assert.deepEqual(warnings, [])
})

await check('truncated auto-checkin document stays disabled and logs the path', async () => {
  fs.writeFileSync(checkinFile, '{"enabled":false')
  const warnings = []
  await assertDisabledFileStore(warnings)
  assert.equal(warnings.length, 1)
  assert.ok(warnings[0].includes(checkinFile))
  assert.match(warnings[0], /自动签到已关闭.*SyntaxError/)
  assert.equal(fs.readFileSync(checkinFile, 'utf8'), '{"enabled":false')
})

await check('unreadable auto-checkin document stays disabled and logs EACCES', async () => {
  fs.writeFileSync(checkinFile, JSON.stringify({ enabled: false }))
  const readFile = fs.readFileSync
  fs.readFileSync = (file, ...args) => {
    if (file === checkinFile) throw Object.assign(new Error('EACCES: fixture read denied'), { code: 'EACCES' })
    return readFile(file, ...args)
  }
  syncBuiltinESMExports()
  const warnings = []
  try {
    await assertDisabledFileStore(warnings)
  } finally {
    fs.readFileSync = readFile
    syncBuiltinESMExports()
  }
  assert.equal(warnings.length, 1)
  assert.ok(warnings[0].includes(checkinFile))
  assert.match(warnings[0], /自动签到已关闭.*EACCES/)
})

await check('non-object auto-checkin documents stay disabled with a diagnostic', async () => {
  for (const raw of ['null', '[]', 'false']) {
    fs.writeFileSync(checkinFile, raw)
    const warnings = []
    await assertDisabledFileStore(warnings)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /自动签到已关闭.*配置必须是对象/)
  }
})

await check('start() 挂上跨天巡检，间隔取自 tickMs', async () => {
  const { checkin, timers } = harness()
  checkin.start()
  assert.ok(timers.tick !== null, 'start() 必须排定巡检')
  assert.equal(timers.tick.ms, 1_000)
  checkin.stop()
})

await check('stop() 取消巡检，不留下悬挂定时器', async () => {
  const { checkin, timers } = harness()
  checkin.start()
  const scheduled = timers.tick
  checkin.stop()
  assert.equal(scheduled.cancelled, true, 'stop() 必须真的取消巡检')
  assert.equal(timers.tick, null)
})

await check('tickMs=0 时不排巡检（宿主不需要常驻）', async () => {
  let scheduled = null
  const checkin = createAutoCheckin({
    store: { load: EMPTY_DOC, save() {}, flush() {} },
    now: () => utc8('2026-10-27'),
    listProviderIds: async () => [], claim: async () => ({ ok: true, value: {} }),
    delayMs: 0, tickMs: 0,
    schedule: () => ({ cancel() {} }),
    scheduleTick: fn => { scheduled = fn; return { cancel() {} } },
    warn() {},
  })
  checkin.start()
  assert.equal(scheduled, null, 'tickMs=0 表示关闭巡检')
  checkin.stop()
})

await check('今天已经跑成过 → 巡检不重复打上游', async () => {
  const { checkin, timers, state } = harness({
    doc: { lastDate: '2026-10-27', lastAt: utc8('2026-10-27', 9) },
    clock: utc8('2026-10-27', 16),
  })
  checkin.start()
  state.clock = utc8('2026-10-27', 20)
  timers.tick.fn()
  await settle()
  assert.deepEqual(state.claims, [], '当天已成功，巡检不得再调 claim')
  checkin.stop()
})

await check('跨天后巡检补跑一轮', async () => {
  const { checkin, timers, state } = harness({
    doc: { lastDate: '2026-10-26', lastAt: utc8('2026-10-26', 9) },
    clock: utc8('2026-10-27', 1),
  })
  checkin.start()
  state.clock = utc8('2026-10-28', 1)
  timers.tick.fn()
  await settle()
  assert.deepEqual(state.claims, ['fixture'], '进入新的一天后必须补跑')
  checkin.stop()
})

await check('今天试过但失败 → 退避期内不再打上游', async () => {
  const start = utc8('2026-10-27', 9)
  const { checkin, timers, state } = harness({ clock: start })
  checkin.start()
  await settle()
  // start() 的 delayMs=0 立刻跑了一轮；claim 返回 coversToday=false，
  // 所以 lastDate 仍为空、lastAt 停在 09:00 —— 正是「今天试过但失败」的形态。
  assert.deepEqual(state.claims, ['fixture'], '前提：已经试过一轮')
  const tried = state.claims.length
  state.clock = start + 10 * 60_000
  timers.tick.fn()
  await settle()
  assert.equal(state.claims.length, tried, '退避期内（<1h）不应重试')
  checkin.stop()
})

await check('过了退避下限 → 巡检允许重试', async () => {
  const start = utc8('2026-10-27', 9)
  const { checkin, timers, state } = harness({ clock: start })
  checkin.start()
  await settle()
  const tried = state.claims.length
  state.clock = start + AUTO_CHECKIN_RETRY_MS + 60_000
  timers.tick.fn()
  await settle()
  assert.equal(state.claims.length, tried + 1, '超过 1 小时后应允许重试')
  checkin.stop()
})

await check('关闭自动签到时巡检不请求，重新启用后正常执行', async () => {
  const { checkin, timers, state } = harness({ doc: { enabled: false } })
  checkin.start()
  timers.tick.fn()
  await settle()
  assert.equal(state.listCalls, 0)
  await checkin.setEnabled(true)
  assert.deepEqual(state.claims, ['fixture'])
  checkin.stop()
})

await check('渠道枚举异常也受退避保护，不因未落盘结果而反复重试', async () => {
  const start = utc8('2026-10-27', 9)
  const { checkin, timers, state } = harness({ clock: start })
  state.listFailure = true
  checkin.start()
  await settle()
  assert.equal(state.listCalls, 1)
  state.clock = start + 10 * 60_000
  timers.tick.fn()
  await settle()
  assert.equal(state.listCalls, 1)
  state.clock = start + AUTO_CHECKIN_RETRY_MS
  timers.tick.fn()
  await settle()
  assert.equal(state.listCalls, 2)
  checkin.stop()
})

await check('mixed providers retry Qoder after its refresh without repeating completed channels', async () => {
  const { checkin, timers, state, stored } = harness({ clock: utc8('2026-10-27', 9) })
  state.providers = ['fixture', 'qoder']
  state.respond = provider => ({ ok: true, value: { summary: {
    claimed: 0, alreadyClaimed: 1, failed: 0, inactive: 0, totalCredit: 0,
    coversToday: provider === 'qoder' && state.clock < utc8('2026-10-27', 10) ? 0 : 1,
  }, accounts: [] } })
  checkin.start()
  await settle()
  assert.equal(checkin.state().ranToday, false)
  assert.deepEqual(stored.providerDates, { fixture: '2026-10-27' })
  assert.deepEqual(state.claims, ['fixture', 'qoder'])
  state.clock = utc8('2026-10-27', 12)
  timers.tick.fn()
  await settle()
  assert.deepEqual(state.claims, ['fixture', 'qoder', 'qoder'])
  assert.equal(checkin.state().ranToday, true)
  assert.equal(checkin.state().channels.length, 2, 'successful provider status is retained')
  timers.tick.fn()
  await settle()
  assert.equal(state.claims.length, 3)
  checkin.stop()
})

await check('partial coverage survives restart, while failed attempts retain useful status', async () => {
  const first = harness({ clock: utc8('2026-10-27', 9) })
  first.state.providers = ['fixture', 'qoder']
  first.state.respond = provider => provider === 'qoder' ? { ok: false, error: { message: 'fixture offline' } }
    : { ok: true, value: { summary: { claimed: 1, alreadyClaimed: 0, failed: 0, inactive: 0,
      totalCredit: 1, coversToday: 1 }, accounts: [] } }
  first.checkin.start()
  await settle()
  assert.equal(first.stored.lastDate, '')
  assert.equal(first.stored.lastAt, utc8('2026-10-27', 9))
  assert.equal(first.stored.channels.find(row => row.provider === 'qoder').text, '出错')
  first.checkin.stop()
  const next = harness({ doc: JSON.parse(JSON.stringify(first.stored)), clock: utc8('2026-10-27', 12) })
  next.state.providers = ['fixture', 'qoder']
  next.state.respond = () => ({ ok: true, value: { summary: { claimed: 1, alreadyClaimed: 0,
    failed: 0, inactive: 0, totalCredit: 1, coversToday: 1 }, accounts: [] } })
  next.checkin.start()
  await settle()
  assert.deepEqual(next.state.claims, ['qoder'])
  assert.equal(next.checkin.state().ranToday, true)
  next.state.clock = utc8('2026-10-28', 12)
  next.timers.tick.fn()
  await settle()
  assert.deepEqual(next.state.claims, ['qoder', 'fixture', 'qoder'], 'a new billing day retries every provider')
  next.checkin.stop()
})

await check('a provider with a failed account is not covered by another successful account', async () => {
  const { checkin, state, stored } = harness()
  state.respond = () => ({ ok: true, value: { summary: { claimed: 1, alreadyClaimed: 0,
    failed: 1, inactive: 0, totalCredit: 1, coversToday: 1 }, accounts: [] } })
  checkin.start()
  await settle()
  assert.equal(stored.lastDate, '')
  assert.deepEqual(stored.providerDates, {})
  assert.match(stored.lastResult, /失败/)
  checkin.stop()
})

await check('unconfirmed accounts are reported but never counted as claimed or marked complete', async () => {
  const { checkin, state, stored } = harness({ clock: utc8('2026-10-27', 9) })
  state.respond = () => ({ ok: true, value: { summary: {
    claimed: 1, unconfirmed: 1, alreadyClaimed: 0, failed: 0, inactive: 0,
    totalCredit: 400, totalByUnit: { token: 0, credit: 400 }, coversToday: 1,
  }, accounts: [] } })
  await checkin.runIfDue()
  assert.equal(stored.lastDate, '')
  assert.deepEqual(stored.providerDates, {})
  assert.match(stored.lastResult, /1 个账号领取成功/)
  assert.match(stored.lastResult, /1 个未确认/)
  assert.doesNotMatch(stored.lastResult, /个失败/)
  assert.match(stored.channels[0].text, /1 个未确认/)
  assert.equal(checkin.state().ranToday, false)

  state.clock = utc8('2026-10-27', 12)
  state.respond = () => ({ ok: true, value: { summary: {
    claimed: 1, unconfirmed: 0, alreadyClaimed: 1, failed: 0, inactive: 0,
    totalCredit: 400, totalByUnit: { token: 0, credit: 400 }, coversToday: 2,
  }, accounts: [] } })
  await checkin.runIfDue()
  assert.equal(stored.lastDate, '2026-10-27')
  assert.deepEqual(stored.providerDates, { fixture: '2026-10-27' })
  assert.equal(checkin.state().ranToday, true)
  checkin.stop()
})

await check('MiniMax local midnight survives a restart without repeating other completed channels', async () => {
  const zone = process.env.TZ
  try {
    process.env.TZ = 'America/Los_Angeles'
    const midnight = Date.parse('2026-12-19T08:00:00Z')
    const first = harness({ clock: midnight - 30_000 })
    const ok = () => ({ ok: true, value: { summary: { claimed: 1, totalCredit: 400, alreadyClaimed: 0, failed: 0, inactive: 0 } } })
    first.state.providers = ['minimax', 'minimaxintl', 'trae']
    first.state.respond = ok
    await first.checkin.runIfDue()
    assert.deepEqual(first.stored.providerDates, { minimax: '2026-12-18', minimaxintl: '2026-12-18', trae: '2026-12-19' })
    first.checkin.stop()
    const next = harness({ doc: JSON.parse(JSON.stringify(first.stored)), clock: midnight + 30_000 })
    next.state.providers = first.state.providers
    next.state.respond = ok
    assert.equal(next.checkin.state().ranToday, false)
    await next.checkin.runIfDue()
    assert.deepEqual(next.state.claims, ['minimax', 'minimaxintl'])
    assert.equal(next.checkin.state().ranToday, true)
    next.state.clock = Date.parse('2026-12-19T16:01:00Z')
    await next.checkin.runIfDue()
    assert.deepEqual(next.state.claims, ['minimax', 'minimaxintl', 'trae'])
    next.checkin.stop()
  } finally {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  }
})

await check('an only-unconfirmed provider never shows attempt credit as success', async () => {
  const { checkin, state, stored } = harness()
  state.respond = () => ({ ok: true, value: { summary: {
    claimed: 0, unconfirmed: 1, alreadyClaimed: 0, failed: 0, inactive: 0,
    totalCredit: 0, totalByUnit: { token: 0, credit: 0 }, coversToday: 0,
  }, accounts: [] } })
  await checkin.runIfDue()
  assert.equal(stored.lastDate, '')
  assert.deepEqual(stored.providerDates, {})
  assert.doesNotMatch(stored.lastResult, /领取成功|积分/)
  assert.match(stored.lastResult, /1 个未确认/)
  assert.match(stored.channels[0].text, /1 个未确认/)
  checkin.stop()
})

await check('默认常量符合设计（巡检 2.5h、退避 1h）', async () => {
  assert.equal(AUTO_CHECKIN_TICK_MS, 150 * 60 * 1000)
  assert.equal(AUTO_CHECKIN_RETRY_MS, 60 * 60 * 1000)
})

console.log(`\n${checks} 项跨天巡检检查通过`)
fs.rmSync(scratch, { recursive: true, force: true })
