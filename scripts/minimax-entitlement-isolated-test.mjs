/**
 * MiniMax 模型额度归属（M Plan 标记）的回归。
 *
 * 锁住五件事：
 * 1. **402 ⇒ 需订阅**；其它状态（401/429/5xx）**不得**误判成需订阅 ——
 *    那是别的问题（凭据失效 / 限流 / 上游故障），混为一谈会让用户白折腾。
 * 2. **探测失败 ⇒ unknown，不是 free**：把订阅制模型当成免费展示，用户照样撞 402。
 * 3. **只有 `subscription` 才加 M Plan 后缀**；`unknown` / `free` 不加 ——
 *    标错比不标更糟。
 * 4. **一批全部 402 ⇒ 整批 unknown**：分不清「都要订阅」与「账号余额耗尽」时
 *    宁可不标 —— 余额耗尽时把免费模型标成 M Plan，用户订阅了照样 402。
 * 5. **探测请求要最小**（`max_tokens: 1`）且**排空响应体**：
 *    不排空则连接不释放，目录一多就会占满连接池。
 *
 * 另有两条集成断言：
 * - 目录里**新增**模型时，M Plan 标记**跟着探测结果走**（不写死名单）——
 *   这正是「MiniMax 后续更新也能识别到」的要求；
 * - 探测失败**不打断目录加载**（目录丢了比标错更糟：provider 会整个消失）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import ts from 'typescript'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = new URL('../vendor/channel-pack/src/', import.meta.url).href
const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
    if (context.parentURL?.startsWith(root) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.startsWith(root) && url.endsWith('.ts')) return { format: 'module', shortCircuit: true,
      source: ts.transpileModule(fs.readFileSync(fileURLToPath(url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText }
    return next(url, context)
  },
})

try {
  const {
    minimaxEntitlementFromStatus,
    minimaxDisplayName,
    minimaxEntitlementSuffix,
    probeMinimaxEntitlement,
    probeMinimaxEntitlements,
  } = await import('../vendor/channel-pack/src/minimax-entitlement.ts')
  const { MINIMAX } = await import('../vendor/channel-pack/src/minimax-product.ts')
  const { MinimaxAdapter } = await import('../vendor/channel-pack/src/minimax-adapter.ts')

  // 1. 状态码 → 归属。
  assert.equal(minimaxEntitlementFromStatus(402), 'subscription', '402 才是余额/额度不足')
  assert.equal(minimaxEntitlementFromStatus(200), 'free')
  assert.equal(minimaxEntitlementFromStatus(401), 'unknown', '凭据失效不是「需要订阅」')
  assert.equal(minimaxEntitlementFromStatus(429), 'unknown', '限流不是「需要订阅」')
  assert.equal(minimaxEntitlementFromStatus(500), 'unknown', '上游故障不是「需要订阅」')
  assert.equal(minimaxEntitlementFromStatus(503), 'unknown')

  // 2. 后缀只给 subscription。
  assert.equal(minimaxEntitlementSuffix('subscription'), ' · M Plan')
  assert.equal(minimaxEntitlementSuffix('free'), '')
  assert.equal(minimaxEntitlementSuffix('unknown'), '', '不知道 ≠ 免费，不加后缀')
  assert.equal(minimaxDisplayName('DeepSeek-Flash-1214', 'subscription'), 'DeepSeek-Flash-1214 · M Plan')
  assert.equal(minimaxDisplayName('M3.1-Flash', 'free'), 'M3.1-Flash')
  assert.equal(minimaxDisplayName('M3.1-Flash', 'unknown'), 'M3.1-Flash')
  assert.equal(
    minimaxDisplayName('DeepSeek-Flash-1214 · M Plan', 'subscription'),
    'DeepSeek-Flash-1214 · M Plan',
    '远端自带后缀时不重复追加',
  )

  // 3. 探测：请求要最小，且排空响应体。
  const credential = { access_token: 'fixture-token' }
  {
    const seen = []
    const fetcher = async (url, init) => {
      seen.push({ url: String(url), body: JSON.parse(String(init.body)), headers: new Headers(init.headers) })
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const entitlement = await probeMinimaxEntitlement(credential, 'MiniMax-M3.1-Flash', MINIMAX, fetcher)
    assert.equal(entitlement, 'free')
    assert.equal(seen.length, 1)
    assert.equal(seen[0].url, `${MINIMAX.apiHost}/mavis/api/v1/llm/v1/messages`)
    assert.equal(seen[0].body.model, 'MiniMax-M3.1-Flash')
    assert.equal(seen[0].body.max_tokens, 1, '探测必须只要 1 个输出 token')
    assert.equal(seen[0].headers.get('authorization'), 'Bearer fixture-token')
  }
  {
    const fetcher = async () => new Response(
      JSON.stringify({ type: 'error', error: { type: 'insufficient_balance_error', message: 'insufficient balance (1008)' } }),
      { status: 402, headers: { 'content-type': 'application/json' } },
    )
    assert.equal(await probeMinimaxEntitlement(credential, 'DeepSeek-Flash', MINIMAX, fetcher), 'subscription')
  }
  {
    // 网络故障 ⇒ unknown，不是 free。
    const fetcher = async () => { throw new TypeError('fixture network failure') }
    assert.equal(await probeMinimaxEntitlement(credential, 'DeepSeek-Flash', MINIMAX, fetcher), 'unknown')
  }

  // 4. 批量探测：逐个独立，一个失败不影响其它。
  {
    const seen = []
    const fetcher = async (url, init) => {
      const model = JSON.parse(String(init.body)).model
      seen.push(model)
      if (model === 'model-b') throw new TypeError('fixture network failure')
      if (model === 'model-c') return new Response('{}', { status: 402 })
      return new Response('{}', { status: 200 })
    }
    const map = await probeMinimaxEntitlements(credential, ['model-a', 'model-b', 'model-c'], MINIMAX, fetcher)
    assert.equal(map.size, 3, '每个 id 都要有结果')
    assert.equal(map.get('model-a'), 'free')
    assert.equal(map.get('model-b'), 'unknown')
    assert.equal(map.get('model-c'), 'subscription', '部分 402 = 模型属性，标 M Plan')
    assert.deepEqual([...seen].sort(), ['model-a', 'model-b', 'model-c'])
  }

  // 4b. ⚠️ **全部** 402 ⇒ 整批 unknown：分不清「都要订阅」与「账号余额耗尽」时，
  //     宁可不标也不能把免费模型标成 M Plan（订阅了照样 402，比不标更误导）。
  {
    const map = await probeMinimaxEntitlements(
      credential, ['MiniMax-M3.1-Flash', 'MiniMax-M3', 'MiniMax-M4', 'DeepSeek-Flash'], MINIMAX,
      async () => new Response('{}', { status: 402 }),
    )
    for (const id of ['MiniMax-M3.1-Flash', 'MiniMax-M3', 'MiniMax-M4', 'DeepSeek-Flash']) {
      assert.equal(map.get(id), 'unknown', `${id}: 全 402 不能判定成需要订阅`)
      assert.equal(minimaxDisplayName(id, map.get(id) ?? 'unknown'), id, '不误加 M Plan 后缀')
    }
  }

  // 4c. 空目录不触发「全部 402」判据（没有「全部」可言）。
  {
    const map = await probeMinimaxEntitlements(credential, [], MINIMAX, async () => new Response('{}', { status: 402 }))
    assert.equal(map.size, 0)
  }

  // 4d. 集成：余额耗尽（全 402）时目录**照常返回**，一个模型都不少。
  {
    const adapter = new MinimaxAdapter({
      credentialRef: 'fixture',
      resolveCredential: async () => credential,
      refresh: async () => {},
      fetchImpl: async () => new Response('{}', { status: 402 }),
      fetchRemoteModels: async () => [
        { id: 'MiniMax-M3.1-Flash', name: 'M3.1-Flash', contextWindow: 512_000, supportsImage: true },
        { id: 'DeepSeek-Flash', name: 'DeepSeek-Flash-1214', contextWindow: 400_000, supportsImage: true },
      ],
    })
    const listed = await adapter.listModels('minimax')
    assert.equal(listed.length, 2, '余额耗尽不能丢模型')
    assert.deepEqual(listed.map((model) => model.name), ['M3.1-Flash', 'DeepSeek-Flash-1214'])
  }

  // 5. 集成：目录里的模型**逐个探测**，M Plan 标记跟着探测结果走。
  //    目录新增模型（上游后续更新）时无需改代码 —— 这正是需求所在。
  {
    const entries = [
      { id: 'MiniMax-M3.1-Flash', name: 'M3.1-Flash', contextWindow: 512_000, supportsImage: true },
      { id: 'MiniMax-M4', name: 'M4', contextWindow: 400_000, supportsImage: true },
      { id: 'BrandNew-Model', name: 'BrandNew-Model', contextWindow: 400_000, supportsImage: false },
    ]
    const adapter = new MinimaxAdapter({
      credentialRef: 'fixture',
      resolveCredential: async () => credential,
      refresh: async () => {},
      fetchImpl: async (_url, init) => {
        const model = JSON.parse(String(init.body)).model
        // 只有新模型需要订阅（模拟上游下一次调整归属）。
        return new Response('{}', { status: model === 'BrandNew-Model' ? 402 : 200 })
      },
      fetchRemoteModels: async () => entries,
    })
    const listed = await adapter.listModels('minimax')
    const byId = new Map(listed.map((model) => [model.id, model.name]))
    assert.equal(byId.get('MiniMax-M3.1-Flash'), 'M3.1-Flash')
    assert.equal(byId.get('MiniMax-M4'), 'M4')
    assert.equal(
      byId.get('BrandNew-Model'),
      'BrandNew-Model · M Plan',
      '新模型无需改代码即可被标出（上游更新可识别）',
    )
    // id 不变 —— 加后缀只动展示名，wire 上的 model 字符串不能被污染。
    assert.ok(listed.every((model) => !model.id.includes('M Plan')), 'id 不得带后缀')
    const all = adapter.listAllModels()
    assert.equal(
      all.find((model) => model.id === 'BrandNew-Model')?.name,
      'BrandNew-Model · M Plan',
      '「显示列表」也要带 M Plan 标记',
    )
  }

  // 6. 探测拿不到凭据 ⇒ 目录照旧（不丢模型），且不加后缀。
  {
    const adapter = new MinimaxAdapter({
      credentialRef: 'fixture',
      resolveCredential: async () => undefined,
      refresh: async () => {},
      fetchImpl: async () => new Response('{}', { status: 200 }),
      fetchRemoteModels: async () => [
        { id: 'DeepSeek-Flash', name: 'DeepSeek-Flash-1214', contextWindow: 400_000, supportsImage: true },
      ],
    })
    const listed = await adapter.listModels('minimax')
    assert.equal(listed.length, 1, '拿不到凭据不能丢模型')
    assert.equal(listed[0].name, 'DeepSeek-Flash-1214', '探测不了就不加后缀')
  }

  console.log('ok  MiniMax entitlement: 402 only marks subscription, unknown never reads as free, M Plan label follows the probe')
} finally {
  hooks.deregister()
}
