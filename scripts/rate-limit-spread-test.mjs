import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

/**
 * 「限流打散」两个可选开关的回归测试。
 *
 * 覆盖三件事：
 * - B1 请求前延迟：开关打开时施加 50–100ms，关闭时不施加，观测已慢时不施加；
 * - B2 多账号轮转：开关打开时按序轮转，关闭时保持「手动顺序优先」，单账号退化；
 * - 两个开关互相独立，且**默认全关**（旧行为逐字节不变）。
 *
 * 本文件既能被 `channel-pack-test.mjs`（source 模式，已装 TS 钩子）导入，
 * 也能作为独立套件 `node scripts/test-all.mjs --only rate-limit-spread` 运行；
 * 后者需要自己把源码目录内的 `.js` 解析到同名 `.ts`（同
 * `channel-pack-response-body-test.mjs` 的做法）。
 */
export async function verifyRateLimitSpread() {
  const {
    RateLimitSpread,
    LatencyWindow,
    spreadDelayMs,
    sanitizeRateLimitSpread,
    DEFAULT_RATE_LIMIT_SPREAD,
    RATE_LIMIT_SPREAD_FILE,
  } = await import('../vendor/channel-pack/src/rate-limit-spread.ts')
  const { AccountPool } = await import('../vendor/channel-pack/src/account-pool.ts')

  // ── 默认值：两个开关都关 ────────────────────────────────────────────────
  assert.equal(DEFAULT_RATE_LIMIT_SPREAD.delay, false)
  assert.equal(DEFAULT_RATE_LIMIT_SPREAD.rotation, false)
  assert.deepEqual(sanitizeRateLimitSpread(undefined), { delay: false, rotation: false })
  assert.deepEqual(sanitizeRateLimitSpread({ delay: 'yes', rotation: 1 }), { delay: false, rotation: false })
  assert.deepEqual(sanitizeRateLimitSpread({ delay: true }), { delay: true, rotation: false })
  assert.equal(RATE_LIMIT_SPREAD_FILE, 'rate-limit-spread.json')

  // ── B1：延迟取值范围 [50, 100) ─────────────────────────────────────────
  assert.equal(spreadDelayMs(() => 0), 50)
  assert.equal(spreadDelayMs(() => 0.999999), 99)
  assert.ok(spreadDelayMs() >= 50 && spreadDelayMs() < 100)

  // ── B1：开关打开时施加延迟，关闭时为 0 ────────────────────────────────
  const off = new RateLimitSpread({ random: () => 0 })
  assert.equal(off.delayMsFor('trae', 'm'), 0, '默认关：不施加延迟')
  const on = new RateLimitSpread({ config: { delay: true, rotation: false }, random: () => 0.5 })
  const delay = on.delayMsFor('trae', 'm')
  assert.ok(delay >= 50 && delay < 100, `延迟落在 [50,100)，实际 ${delay}`)

  // ── B1：观测已慢时抑制延迟 ────────────────────────────────────────────
  const window = new LatencyWindow()
  for (let i = 0; i < 5; i++) window.record('trae', 'm', 5000) // 5 条 ≥3000ms 的慢样本
  assert.equal(window.alreadySlow('trae', 'm'), true)
  assert.equal(new RateLimitSpread({ config: { delay: true }, window }).delayMsFor('trae', 'm'), 0, '已慢则不再额外加延迟')
  // 快样本不触发抑制
  const fast = new LatencyWindow()
  for (let i = 0; i < 5; i++) fast.record('trae', 'm', 100)
  assert.equal(fast.alreadySlow('trae', 'm'), false)
  // 样本不足 5 条时不算慢
  const few = new LatencyWindow()
  few.record('trae', 'm', 9000)
  assert.equal(few.alreadySlow('trae', 'm'), false)

  // ── B2：开启时按序轮转 ────────────────────────────────────────────────
  const rotation = new RateLimitSpread({ config: { delay: false, rotation: true } })
  const ids = ['a', 'b', 'c']
  const picked = []
  for (let i = 0; i < 4; i++) picked.push(ids[rotation.pickIndex(ids, 'trae', 'm')])
  assert.deepEqual(picked, ['a', 'b', 'c', 'a'], '轮转应覆盖所有账号并回到起点')

  // ── B2：关闭时永远取第一个（旧行为） ──────────────────────────────────
  const noRotation = new RateLimitSpread({ config: { delay: false, rotation: false } })
  const offPicked = []
  for (let i = 0; i < 4; i++) offPicked.push(ids[noRotation.pickIndex(ids, 'trae', 'm')])
  assert.deepEqual(offPicked, ['a', 'a', 'a', 'a'], '关闭时保持「手动顺序优先」')

  // ── B2：单账号与空列表退化 ────────────────────────────────────────────
  const single = new RateLimitSpread({ config: { delay: false, rotation: true } })
  assert.equal(single.pickIndex(['only'], 'trae', 'm'), 0)
  assert.equal(single.pickIndex([], 'trae', 'm'), -1)

  // ── B2：不同 provider/model 各记各的游标 ──────────────────────────────
  const scoped = new RateLimitSpread({ config: { delay: false, rotation: true } })
  assert.equal(scoped.pickIndex(ids, 'trae', 'm1'), 0)
  assert.equal(scoped.pickIndex(ids, 'trae', 'm1'), 1)
  assert.equal(scoped.pickIndex(ids, 'qoder', 'm1'), 0, '别的 provider 从 0 起步')

  // ── B1 与 B2 相互独立 ─────────────────────────────────────────────────
  const concurrent = new RateLimitSpread({ config: { delay: false, rotation: true } })
  const first = concurrent.reserveTurn(ids, 'trae', 'parallel')
  const second = concurrent.reserveTurn(ids, 'trae', 'parallel')
  assert.deepEqual([first.start, second.start], [0, 1])
  first.selected(ids[2])
  assert.equal(concurrent.pickIndex(ids, 'trae', 'parallel'), 2, 'late credentials do not rewind the newer turn')

  const onlyDelay = new RateLimitSpread({ config: { delay: true, rotation: false } })
  assert.equal(onlyDelay.rotationEnabled, false)
  assert.ok(onlyDelay.delayMsFor('trae', 'm') > 0)
  const onlyRotation = new RateLimitSpread({ config: { delay: false, rotation: true } })
  assert.equal(onlyRotation.rotationEnabled, true)
  assert.equal(onlyRotation.delayMsFor('trae', 'm'), 0)

  // Cancellation during the pre-dispatch pause must not reach the provider.
  const { dispatchAttempt, observeStream } = await import('../vendor/channel-pack/src/account-health.ts')
  const abort = new AbortController()
  let sent = 0
  let announce
  const waiting = new Promise(resolve => { announce = resolve })
  const delayed = new RateLimitSpread({ config: { delay: true, rotation: false }, random: () => { announce(); return 0 } })
  const iterator = observeStream(undefined, 'trae', 'fixture', abort.signal, async function* () {
    yield await dispatchAttempt(async () => { sent++; return new Response() })
  }, delayed)
  const pending = iterator.next()
  await waiting
  abort.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(sent, 0, 'cancelled delay must not start the outbound request')

  // ── 通过账号池：轮转真的改变 getAvailableAccount 的选中账号 ───────────
  // 用公开的 env override 把 state 目录指向临时目录，避免污染真实 ~/.dsh。
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-spread-'))
  const previousStateDir = process.env.DSH_CHANNEL_PACK_STATE_DIR
  process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
  try {
    const credentials = new Map()
    const accounts = ['a', 'b', 'c'].map(id => ({
      id, provider: 'trae', nickname: id, credentialRef: `REF_${id.toUpperCase()}`, enabled: true,
      refreshable: false, createdAt: 1, modelRateLimits: {},
    }))
    for (const id of ['a', 'b', 'c']) {
      credentials.set(`REF_${id.toUpperCase()}`, { value: JSON.stringify({ access_token: `tok-${id}` }) })
    }
    const ctx = {
      logger: { warn() {}, info() {} },
      credentials: {
        resolve: async ref => credentials.get(ref),
      },
    }
    const pool = new AccountPool(ctx)
    await pool.addAccount(accounts[0])
    await pool.addAccount(accounts[1])
    await pool.addAccount(accounts[2])

    const doc = path.join(scratch, 'channel-pack', RATE_LIMIT_SPREAD_FILE)
    fs.mkdirSync(doc, { recursive: true })
    await assert.rejects(pool.setRateLimitSpread({ delay: true }))
    assert.deepEqual(pool.rateLimitSpread(), { delay: false, rotation: false }, 'failed writes must not activate the switch')
    fs.rmdirSync(doc)
    await Promise.all([pool.setRateLimitSpread({ delay: true }), pool.setRateLimitSpread({ rotation: true })])
    assert.deepEqual(new AccountPool(ctx).rateLimitSpread(), { delay: true, rotation: true }, 'independent writes survive restart')
    await pool.setRateLimitSpread({ delay: false, rotation: false })
    assert.equal(spreadDelayMs(() => 1), 99)

    const seqOff = []
    for (let i = 0; i < 4; i++) {
      seqOff.push((await pool.getAvailableAccount('trae', 'm'))?.entry.id)
    }
    assert.deepEqual(seqOff, ['a', 'a', 'a', 'a'], '关闭轮转：仍取手动顺序第一个')

    await pool.setRateLimitSpread({ rotation: true })
    const seqOn = []
    for (let i = 0; i < 4; i++) {
      seqOn.push((await pool.getAvailableAccount('trae', 'm'))?.entry.id)
    }
    assert.deepEqual(seqOn, ['a', 'b', 'c', 'a'], '打开轮转：按序分摊到多个账号')

    const previousB = credentials.get('REF_B')
    credentials.delete('REF_B')
    const withoutB = []
    for (let i = 0; i < 4; i++) withoutB.push((await pool.getAvailableAccount('trae', 'other'))?.entry.id)
    assert.deepEqual(withoutB, ['a', 'c', 'a', 'c'], 'missing credentials should not give the next account a double turn')
    credentials.set('REF_B', previousB)

    // 限流过滤不因轮转被放宽：被标记限流的账号仍然不会被选中。
    const future = Date.now() + 3_600_000
    await pool.updateModelRateLimit('b', 'm', future)
    const seqLimited = []
    for (let i = 0; i < 4; i++) {
      seqLimited.push((await pool.getAvailableAccount('trae', 'm'))?.entry.id)
    }
    assert.ok(!seqLimited.includes('b'), '被限流的账号永远不入选（轮转不放宽限流过滤）')
    assert.ok(seqLimited.every(id => id === 'a' || id === 'c'))

    // 关掉开关后回到「手动顺序优先」。
    await pool.setRateLimitSpread({ rotation: false })
    const afterOff = await pool.getAvailableAccount('trae', 'm')
    assert.equal(afterOff?.entry.id, 'a', '关闭轮转后回到手动顺序第一个')
  } finally {
    if (previousStateDir === undefined) delete process.env.DSH_CHANNEL_PACK_STATE_DIR
    else process.env.DSH_CHANNEL_PACK_STATE_DIR = previousStateDir
    fs.rmSync(scratch, { recursive: true, force: true })
  }

  console.log('ok  rate-limit spread: 延迟 [50,100) 与已慢抑制、轮转按序分摊、默认全关、限流过滤不放宽')
}

// 独立套件入口：`node scripts/test-all.mjs --only rate-limit-spread` 直接运行本文件；
// 被 `channel-pack-test.mjs` 以 source 回归导入时 import.meta.url 与 argv[1] 不同，不会重复执行。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
  const ts = (await import('typescript')).default
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(sourceRoot) && specifier.endsWith('.js')) {
        const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
        if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url.startsWith(sourceRoot) && url.endsWith('.ts')) {
        return {
          format: 'module',
          source: ts.transpileModule(fs.readFileSync(fileURLToPath(url), 'utf8'), {
            compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
            fileName: fileURLToPath(url),
          }).outputText,
          shortCircuit: true,
        }
      }
      return nextLoad(url, context)
    },
  })
  await verifyRateLimitSpread()
}
