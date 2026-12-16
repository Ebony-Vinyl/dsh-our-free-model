import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 「账号过期自动换号」与「首次过期自动续签一次」的行为验证。
 *
 * 每条断言都对准一个**会真的坏掉**的用户场景，不是为了让覆盖率先绿：
 * - 过期号能自动跳到下一个号 → 用户不用手工换号；
 * - 续签只做一次 → 不会在死号上无限续签烧请求；
 * - 关掉开关后错误原样上抛 → 不改变未启用前的语义；
 * - 断网导致的续签失败不能把账号判死 → 一次网络抖动不会连锁毁掉十个号；
 * - 已经投递过分片后绝不换号重放 → 不会把同一段内容输出两遍。
 */
export async function verifyAccountFailover() {
  const failover = await import('../vendor/channel-pack/src/account-failover.ts')
  const { withQueueAccountRotation } = await import('../vendor/channel-pack/src/queue-rotation.ts')

  /**
   * 偏好文件的落盘位置由 `resolveChannelPackHome` 决定：`DSH_CHANNEL_PACK_STATE_DIR`
   * → `profileContext.home` → `DSH_HOME` → `~/.dsh`。这里用优先级最高的那个环境
   * 变量指到临时目录，**绝不碰用户真实配置**。
   *
   * ⚠️ 还必须 `configureAccountFailover` 注入一次：`accountFailoverEnabled()` 在
   * 未注入 ctx 时直接返回默认 `true`（且不读环境变量）—— 那是给大量不关心本模块
   * 的既有单测留的回落。本套件要验证开关确实生效，就必须走注入过的路径。
   */
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-account-failover-'))
  const savedStateDir = process.env.DSH_CHANNEL_PACK_STATE_DIR
  process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
  failover.configureAccountFailover({ logger: { info() {}, warn() {} } })
  try {
    await runAccountFailover({ failover, withQueueAccountRotation, scratch })
  } finally {
    failover.resetAccountFailoverContext()
    if (savedStateDir === undefined) delete process.env.DSH_CHANNEL_PACK_STATE_DIR
    else process.env.DSH_CHANNEL_PACK_STATE_DIR = savedStateDir
    rmSync(scratch, { recursive: true, force: true })
  }
}

async function runAccountFailover({ failover, withQueueAccountRotation, scratch }) {
  const { LlmError } = await import('@deepseek-ai/dsh-llm')
  const collect = async iterable => { const result = []; for await (const chunk of iterable) result.push(chunk); return result }
  const credential = id => ({ access_token: `token-${id}`, refresh_token: `refresh-${id}`, expires_at: '2099-01-01T00:00:00Z' })

  const makePool = (provider, ids = ['a', 'b']) => {
    const rows = ids.map(id => ({ entry: { id, provider, enabled: true, credentialRef: `ref-${id}`, modelRateLimits: {} }, credential: credential(id) }))
    return {
      rows,
      listAccountsByProvider: id => rows.filter(row => row.entry.provider === id).map(row => row.entry),
      findAccountIdByCredential: async (id, token) => rows.find(row => row.entry.provider === id && row.credential.access_token === token)?.entry.id ?? '',
      findAccountIdByIdentityField: async (id, field, token) => rows.find(row => row.entry.provider === id && row.credential[field] === token)?.entry.id ?? '',
      resolveCredentialForAccount: async id => rows.find(row => row.entry.id === id)?.credential,
      disabledModelsFor: () => new Set(),
      getAvailableAccount: async (id, model, excluded = new Set()) => rows.find(row => row.entry.provider === id && row.entry.enabled
        && !excluded.has(row.entry.id) && !(row.entry.modelRateLimits[model] > Date.now())) ?? null,
    }
  }
  const authError = id => new LlmError(`fixture: 账号 ${id} 的凭据已过期`, 'AUTH')
  const clock = () => ({ now: () => 0, sleep: async () => {} })

  /** 让偏好开关可控：环境变量优先，且不依赖磁盘上的用户真实配置。 */
  const withSwitches = async (switches, body) => {
    const keys = ['DSH_ACCOUNT_FAILOVER', 'DSH_ACCOUNT_RESIGN_ONCE']
    const saved = keys.map(key => [key, process.env[key]])
    for (const key of keys) delete process.env[key]
    for (const [key, value] of Object.entries(switches)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value ? '1' : '0'
    }
    try { return await body() } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }

  // ===== 偏好读写：默认全开、非法磁盘数据容错、部分写入不串味 =====
  {
    const ctx = { logger: { info() {}, warn() {} } }
    const initial = failover.readAccountFailover(ctx)
    assert.deepEqual(
      { failover: initial.failover, resignOnce: initial.resignOnce },
      { failover: true, resignOnce: true },
      '默认必须是全开（与自动签到一致：只有显式 false 才算关闭）',
    )
    assert.equal(existsSync(join(scratch, 'channel-pack', 'account-failover.json')), false, '只读不得创建偏好文件')

    // 部分写入不得把另一个字段写回旧值。
    failover.writeAccountFailover(ctx, { failover: false })
    assert.deepEqual(
      { ...failover.readAccountFailover(ctx) },
      { failover: false, resignOnce: true, overriddenByEnv: false },
      '只改 failover 不能影响 resignOnce',
    )
    failover.writeAccountFailover(ctx, { resignOnce: false })
    assert.deepEqual(
      { ...failover.readAccountFailover(ctx) },
      { failover: false, resignOnce: false, overriddenByEnv: false },
      '第二次部分写入必须保留第一次的结果',
    )

    // 磁盘脏数据读取侧容错，且非布尔值不能当成 false（否则等于静默关掉功能）。
    const file = join(scratch, 'channel-pack', 'account-failover.json')
    mkdirSync(join(scratch, 'channel-pack'), { recursive: true })
    for (const broken of ['{broken', '{"failover":"true"}', 'null', '[]']) {
      writeFileSync(file, broken)
      const parsed = failover.readAccountFailover(ctx)
      assert.equal(parsed.failover, true, `脏数据 ${broken} 必须容错为开`)
      assert.equal(parsed.resignOnce, true, `脏数据 ${broken} 必须容错为开`)
    }

    // 环境变量压过磁盘，且必须如实报告被压过。
    writeFileSync(file, '{"failover":true,"resignOnce":true}')
    await withSwitches({ DSH_ACCOUNT_FAILOVER: false }, () => {
      const state = failover.readAccountFailover(ctx)
      assert.equal(state.failover, false, 'env 必须压过磁盘')
      assert.equal(state.resignOnce, true, '未设置的字段仍读磁盘')
      assert.equal(state.overriddenByEnv, true, '被 env 压过必须如实上报')
    })
  }

  // ===== 开关关闭时必须逐字保持原有语义 =====
  await withSwitches({ DSH_ACCOUNT_FAILOVER: false, DSH_ACCOUNT_RESIGN_ONCE: false }, async () => {
    const pool = makePool('fixture', ['a', 'b'])
    const sent = [], refreshed = []
    const adapter = withQueueAccountRotation('fixture', {
      accountPool: pool,
      resolveCredential: async () => credential('a'),
      refresh: async id => { refreshed.push(id) },
    }, options => ({ async *stream() {
      const value = await options.resolveCredential('model')
      sent.push(value.access_token)
      throw authError('a')
    } }), clock())
    await assert.rejects(collect(adapter.stream({ model: 'model' })), error => error.code === 'AUTH')
    assert.deepEqual(sent, ['token-a'], '关闭后必须只尝试一次，不能换号')
    assert.deepEqual(refreshed, [], '关闭后不得自动续签')
  })

  // ===== 核心场景：过期号自动换到下一个号 =====
  await withSwitches({ DSH_ACCOUNT_FAILOVER: true, DSH_ACCOUNT_RESIGN_ONCE: false }, async () => {
    const pool = makePool('fixture', ['a', 'b', 'c'])
    const sent = []
    const adapter = withQueueAccountRotation('fixture', {
      accountPool: pool,
      resolveCredential: async () => credential('a'),
      refresh: async () => { throw authError('a') },
    }, options => ({ async *stream() {
      const value = await options.resolveCredential('model')
      sent.push(value.access_token)
      if (value.access_token !== 'token-c') throw authError(value.access_token)
      yield { text: 'ok' }
    } }), clock())
    assert.equal((await collect(adapter.stream({ model: 'model' })))[0].text, 'ok')
    assert.deepEqual(sent, ['token-a', 'token-b', 'token-c'], '必须逐个换号直到可用的那个')
  })

  // ===== 只开续签、不开换号：续签成功就用同一账号继续 =====
  await withSwitches({ DSH_ACCOUNT_FAILOVER: false, DSH_ACCOUNT_RESIGN_ONCE: true }, async () => {
    const pool = makePool('fixture', ['a', 'b'])
    const sent = [], refreshed = []
    const adapter = withQueueAccountRotation('fixture', {
      accountPool: pool,
      resolveCredential: async () => credential('a'),
      refresh: async id => {
        refreshed.push(id)
        // 续签真的换掉了凭据：必须让适配器拿到**新**凭据，而不是旧副本。
        pool.rows.find(row => row.entry.id === 'a').credential = { ...credential('a'), access_token: 'token-a-renewed' }
      },
    }, options => ({ async *stream() {
      const value = await options.resolveCredential('model')
      sent.push(value.access_token)
      if (value.access_token === 'token-a') throw authError('a')
      yield { text: 'ok' }
    } }), clock())
    assert.equal((await collect(adapter.stream({ model: 'model' })))[0].text, 'ok')
    assert.deepEqual(refreshed, ['a'], '续签一次')
    assert.deepEqual(sent, ['token-a', 'token-a-renewed'], '续签后必须拿到新凭据重试同一账号，不能换号')
  })

  // ===== 「仅一次」：续签失败后不得在同一账号上反复续签 =====
  await withSwitches({ DSH_ACCOUNT_FAILOVER: true, DSH_ACCOUNT_RESIGN_ONCE: true }, async () => {
    const pool = makePool('fixture', ['a', 'b'])
    const refreshed = [], sent = []
    const adapter = withQueueAccountRotation('fixture', {
      accountPool: pool,
      resolveCredential: async () => credential('a'),
      refresh: async id => { refreshed.push(id); throw new LlmError('401', 'AUTH') },
    }, options => ({ async *stream() {
      const value = await options.resolveCredential('model')
      sent.push(value.access_token)
      if (value.access_token !== 'token-b') throw authError(value.access_token)
      yield { text: 'ok' }
    } }), clock())
    assert.equal((await collect(adapter.stream({ model: 'model' })))[0].text, 'ok')
    assert.equal(refreshed.filter(id => id === 'a').length, 1, '同一账号在本次请求内最多续签一次')
    assert.deepEqual(sent, ['token-a', 'token-b'], '续签失败后换到下一个号')
  })

  // ===== 断网导致续签失败：排除本轮、但绝不写「不可用」标记 =====
  await withSwitches({ DSH_ACCOUNT_FAILOVER: true, DSH_ACCOUNT_RESIGN_ONCE: true }, async () => {
    const pool = makePool('fixture', ['a', 'b'])
    let marked = 0
    pool.updateModelRateLimit = () => { marked++ }
    pool.setPermanentLocked = () => { marked++ }
    pool.setAccountsEnabled = () => { marked++ }
    const refreshed = []
    const adapter = withQueueAccountRotation('fixture', {
      accountPool: pool,
      resolveCredential: async () => credential('a'),
      refresh: async id => {
        refreshed.push(id)
        throw new Error('fetch failed')
      },
    }, options => ({ async *stream() {
      const value = await options.resolveCredential('model')
      if (value.access_token === 'token-a') throw authError('a')
      yield { text: 'ok' }
    } }), clock())
    assert.equal((await collect(adapter.stream({ model: 'model' })))[0].text, 'ok', '网络类续签失败后应继续尝试下一个号')
    assert.equal(marked, 0, '网络错误绝不能把账号记成不可用')
    assert.deepEqual(refreshed, ['a'], '续签仍只尝试一次')
  })

  // ===== 所有账号都过期：必须报凭据错误，不能变成排队错误 =====
  await withSwitches({ DSH_ACCOUNT_FAILOVER: true, DSH_ACCOUNT_RESIGN_ONCE: false }, async () => {
    const pool = makePool('fixture', ['a', 'b', 'c'])
    const sent = []
    const adapter = withQueueAccountRotation('fixture', {
      accountPool: pool,
      resolveCredential: async () => credential('a'),
      refresh: async () => { throw new LlmError('401', 'AUTH') },
    }, options => ({ async *stream() {
      const value = await options.resolveCredential('model')
      sent.push(value.access_token)
      throw authError(value.access_token)
    } }), clock())
    await assert.rejects(
      collect(adapter.stream({ model: 'model' })),
      error => error.code === 'AUTH',
      '没有可用备用号时必须原样抛出凭据错误，不能被改写成 QUEUE',
    )
    assert.deepEqual(sent, ['token-a', 'token-b', 'token-c'], '每个号只试一次，不能空转')
  })

  // ===== 已投递输出后不得换号重放 =====
  await withSwitches({ DSH_ACCOUNT_FAILOVER: true, DSH_ACCOUNT_RESIGN_ONCE: true }, async () => {
    const pool = makePool('fixture', ['a', 'b'])
    const sent = []
    const adapter = withQueueAccountRotation('fixture', {
      accountPool: pool,
      resolveCredential: async () => credential('a'),
      refresh: async () => {},
    }, options => ({ async *stream() {
      const value = await options.resolveCredential('model')
      sent.push(value.access_token)
      yield { text: 'partial' }
      throw authError(value.access_token)
    } }), clock())
    const chunks = []
    await assert.rejects(async () => {
      for await (const chunk of adapter.stream({ model: 'model' })) chunks.push(chunk)
    }, error => error.code === 'AUTH')
    assert.deepEqual(chunks, [{ text: 'partial' }], '已投递的分片不能重放')
    assert.deepEqual(sent, ['token-a'], '投递后不得换号重试')
  })

  // ===== 与凭据无关的错误不得触发换号 =====
  await withSwitches({ DSH_ACCOUNT_FAILOVER: true, DSH_ACCOUNT_RESIGN_ONCE: true }, async () => {
    for (const code of ['RATE_LIMIT', 'QUOTA_EXCEEDED', 'SERVER', 'INVALID_REQUEST', 'PERMISSION_DENIED']) {
      const pool = makePool('fixture', ['a', 'b'])
      const sent = []
      const adapter = withQueueAccountRotation('fixture', {
        accountPool: pool,
        resolveCredential: async () => credential('a'),
        refresh: async () => {},
      }, options => ({ async *stream() {
        const value = await options.resolveCredential('model')
        sent.push(value.access_token)
        throw new LlmError('fixture', code)
      } }), clock())
      await assert.rejects(collect(adapter.stream({ model: 'model' })), error => error.code === code)
      assert.deepEqual(sent, ['token-a'], `${code} 不是凭据失效，不得换号（限流/额度另有专门通道处理）`)
    }
  })

  // ===== 只有一个号且过期：错误保持 AUTH 语义 =====
  await withSwitches({ DSH_ACCOUNT_FAILOVER: true, DSH_ACCOUNT_RESIGN_ONCE: false }, async () => {
    const pool = makePool('fixture', ['a'])
    const adapter = withQueueAccountRotation('fixture', {
      accountPool: pool,
      resolveCredential: async () => credential('a'),
    }, options => ({ async *stream() {
      await options.resolveCredential('model')
      throw authError('a')
    } }), clock())
    await assert.rejects(collect(adapter.stream({ model: 'model' })), error => error.code === 'AUTH')
  })

  console.log('ok  account failover: 过期自动换号、首次过期仅续签一次、断网不判死、投递后不重放、关闭时语义不变')
}

/**
 * `account.failover` RPC 的端到端契约（走真实打包后的 RPC 分派表）。
 *
 * 单测偏好模块只能证明「读写函数对」，证明不了「用户点开关真的能改到它」：
 * 方法名拼错、参数校验写反、写入不落盘，都只有从这里才能发现。
 */
export async function verifyAccountFailoverRpc({ call }) {
  // 省略字段 = 只读，且必须与磁盘现值一致。
  const read = await call('account.failover', {})
  assert.equal(typeof read.value.failover, 'boolean', '读取必须回显 failover 布尔值')
  assert.equal(typeof read.value.resignOnce, 'boolean', '读取必须回显 resignOnce 布尔值')

  // 写其中一个字段，另一个必须保持不动。
  const written = await call('account.failover', { failover: !read.value.failover })
  assert.equal(written.value.failover, !read.value.failover, '写入必须回显新的 failover')
  assert.equal(written.value.resignOnce, read.value.resignOnce, '只写一个字段不能改动另一个')

  // 回读确认真的落盘了，而不是只回显请求值。
  const again = await call('account.failover', {})
  assert.equal(again.value.failover, written.value.failover, '写入必须持久化')
  assert.equal(again.value.resignOnce, written.value.resignOnce)

  // 非法值必须拒绝，且不能静默回落成某个合法值。
  // ⚠️ 这里的 `call` 回的是 RPC 信封 `{ ok, error }`，不会抛错 —— 断言要读 `error`。
  for (const payload of [{ failover: 'yes' }, { resignOnce: 1 }, { failover: null }, { failover: true, resignOnce: 'off' }]) {
    const rejected = await call('account.failover', payload)
    assert.equal(rejected.ok, false, `非法值 ${JSON.stringify(payload)} 必须被拒绝`)
    assert.equal(rejected.error?.code, 'bad-request', `非法值 ${JSON.stringify(payload)} 必须是 bad-request`)
  }
  // 非法写入不得改动磁盘现值。
  const afterRejects = await call('account.failover', {})
  assert.equal(afterRejects.value.failover, written.value.failover, '被拒绝的写入不能改动磁盘')
  assert.equal(afterRejects.value.resignOnce, written.value.resignOnce, '被拒绝的写入不能改动磁盘')

  // 恢复原值，避免影响同进程后续用例。
  await call('account.failover', { failover: read.value.failover, resignOnce: read.value.resignOnce })
  console.log('ok  account.failover RPC: 省略即只读、单字段写入不串味、真的落盘、非法值拒绝')
}
