/**
 * store.js 的数据完整性检查。
 *
 * settings 与 usage 两个 JsonStore 都自称"宁可保留损坏文件也不被默认值覆盖"，
 * 这里钉住两件容易回退的事：
 *
 * 1. 合法 JSON 但形状不对（数组/字符串/null）的 settings 文件同样是损坏文件，
 *    必须走 .corrupt-* 备份路径，而不是被静默接受后又被下一次 flush 覆盖。
 * 2. recordUsage 对落盘数值不做任何完整性假设——与 lifetime 块的 `?? 0` 防
 *    御一致，缺字段的旧版/手工修复过的 bucket 不能把 NaN 写进日累计。
 *
 * 纯本地文件操作，无网络。
 * 运行：node scripts/store-usage-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { JsonStore, recordUsage, SETTINGS_INITIAL, STATS_INITIAL } from '../src/store.js'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-store-'))
let passed = 0
const failures = []
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ok  ${name}`)
  } catch (error) {
    failures.push(name)
    console.log(`FAIL  ${name}\n       ${String(error?.message ?? error).split('\n')[0]}`)
    process.exitCode = 1
  }
}

const corruptBackups = file => fs.readdirSync(path.dirname(file)).filter(row => row.startsWith(path.basename(file) + '.corrupt-'))

await check('a settings file holding valid JSON of the wrong shape is backed up, not silently accepted', () => {
  for (const damaged of ['[1, 2, 3]', '"just a string"', 'null']) {
    const file = path.join(scratch, `settings-${damaged.replace(/\W/g, '_')}.json`)
    fs.writeFileSync(file, damaged)
    const store = new JsonStore(file, { kept: true })
    assert.deepEqual(store.get(), { kept: true }, `defaults stand for ${damaged}`)
    const backups = corruptBackups(file)
    assert.equal(backups.length, 1, `the damaged file is preserved for ${damaged}`)
    assert.equal(fs.readFileSync(path.join(path.dirname(file), backups[0]), 'utf8'), damaged)
  }
})

await check('a truncated settings file still lands in the same backup path', () => {
  const file = path.join(scratch, 'settings-truncated.json')
  fs.writeFileSync(file, '{"forward": "ke')
  const store = new JsonStore(file, { forward: 'default' })
  assert.deepEqual(store.get(), { forward: 'default' })
  assert.equal(corruptBackups(file).length, 1)
})

await check('a well-formed settings file merges and leaves no backup', () => {
  const file = path.join(scratch, 'settings-good.json')
  fs.writeFileSync(file, JSON.stringify({ forward: 'user value', extra: true }))
  const store = new JsonStore(file, { forward: 'default' })
  assert.equal(store.get().forward, 'user value')
  assert.equal(corruptBackups(file).length, 0)
})

const usageRecord = at => ({
  model: 'deepseek-v4.1-flash-free', at, ok: true,
  input: 100, output: 200, reasoning: 0, cacheRead: 0,
  ttftMs: 300, decodeMs: 1000, decodeTokens: 50,
})

await check('recordUsage keeps counting when a persisted day bucket lacks total', () => {
  const file = path.join(scratch, 'stats-no-total.json')
  const day = new Date().toISOString().slice(0, 10)
  fs.writeFileSync(file, JSON.stringify({ ...STATS_INITIAL, days: { [day]: { models: {} } } }))
  const stats = new JsonStore(file, STATS_INITIAL)
  recordUsage(stats, usageRecord(Date.now()))
  recordUsage(stats, usageRecord(Date.now()))
  const bucket = stats.get().days[day]
  assert.equal(bucket.total, 600, 'the day total is a number, not NaN')
})

await check('recordUsage keeps counting when a persisted per-model entry is missing fields', () => {
  const file = path.join(scratch, 'stats-no-fields.json')
  const day = new Date().toISOString().slice(0, 10)
  fs.writeFileSync(file, JSON.stringify({
    ...STATS_INITIAL,
    days: { [day]: { total: 0, models: { 'deepseek-v4.1-flash-free': { calls: 2 } } } },
  }))
  const stats = new JsonStore(file, STATS_INITIAL)
  recordUsage(stats, usageRecord(Date.now()))
  const row = stats.get().days[day].models['deepseek-v4.1-flash-free']
  assert.equal(row.input, 100, 'missing input counts from zero, not NaN')
  assert.equal(row.output, 200)
  assert.equal(row.calls, 3)
  const lifetime = stats.get().models['deepseek-v4.1-flash-free']
  assert.equal(lifetime.input, 100)
})

await check('recordUsage on a fresh store matches the long-standing shape', () => {
  const file = path.join(scratch, 'stats-fresh.json')
  const stats = new JsonStore(file, STATS_INITIAL)
  const day = new Date().toISOString().slice(0, 10)
  recordUsage(stats, usageRecord(Date.now()))
  const bucket = stats.get().days[day]
  assert.equal(bucket.total, 300)
  assert.equal(bucket.models['deepseek-v4.1-flash-free'].calls, 1)
})

fs.rmSync(scratch, { recursive: true, force: true })
console.log(`\n${failures.length === 0 ? 'all store-usage checks passed' : `${failures.length} check(s) failed`} (${passed} passed)`)
if (failures.length > 0) process.exitCode = 1
