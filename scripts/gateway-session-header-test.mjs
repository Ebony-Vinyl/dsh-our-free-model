/**
 * 验证「HTTP 头里的会话 id 能变成 `GenerateOptions.sessionId`」这条链路。
 *
 * ## 为什么需要这个测试（对应真实缺陷）
 *
 * TRAE 的计费账单只按**客户端注入的** `session_id` 聚合，而 `TraeAdapter` 的
 * 缓存命中回查以 `options.sessionId` 为键。DSH 经 pi-ai 走 OpenAI 兼容协议时，
 * 会话 id 是放在 **HTTP 头**里的（`session_id` / `x-session-affinity` /
 * `x-client-request-id` / `x-session-id`），请求体里没有这个字段。
 *
 * 于是网关只读 `body.session_id` 就永远拿不到键，`fetchDelta` 从不执行，
 * SSE 里的 `cache_read_input_tokens: 0` 原样透出 —— 表现就是「命中率恒为 0」。
 *
 * 本测试起一个真实的 HTTP 服务（`createOpenAiGateway`），用真实 HTTP 请求打进去，
 * 断言 `llm.stream()` 收到的 `GenerateOptions.sessionId` 到底是什么。
 * 不用 mock 替换被测函数 —— 被测的正是「网关入口把 header 转成 body 字段」这一跳。
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { createSessionHeaderAttacher } from '../src/session-header.js'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 源码里的相对导入写的是 `.js` 后缀（TS 的 ESM 约定），实际文件是 `.ts`。
// 与 `scripts/gateway-source-test.mjs` 用同一套解析钩子：把 `.js` 指到同名 `.ts`，
// 再按 `stripTypeScriptTypes` 就地剥类型 —— 这样测的是**真实源码**，不是副本。
const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(sourceRoot) && specifier.startsWith('.') && specifier.endsWith('.js')) {
      const target = new URL(specifier.slice(0, -3) + '.ts', context.parentURL)
      if (existsSync(fileURLToPath(target))) return { url: target.href, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith(sourceRoot) && url.endsWith('.ts')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform', sourceUrl: url }),
      }
    }
    return nextLoad(url, context)
  },
})

const { createOpenAiGateway } = await import('../vendor/channel-pack/src/openai-gateway/server.ts')

const API_KEY = 'session-header-test-key'

/** 记录每次 `llm.stream()` 实际收到的 `GenerateOptions`。 */
const seen = []

/**
 * 一个最小可用的假 LLM：`stream()` 记下选项后产出一个完整的 usage + finish。
 *
 * 刻意不做任何转换：本测试关心的是**选项怎么进来**，不是 SSE 怎么出去。
 */
const fakeLlm = {
  stream(options) {
    seen.push(options)
    return (async function* () {
      yield { type: 'text', text: 'ok' }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  },
  async resolveModelInfo(provider, model) {
    return { provider, id: model, name: model, inputModalities: ['text'], contextWindow: 4096 }
  },
  async listModels() {
    return [{ provider: 'trae', id: 'gpt-test', name: 'gpt-test', inputModalities: ['text'] }]
  },
}

const home = mkdtempSync(join(tmpdir(), 'session-header-test-'))

// Let the OS choose a loopback port instead of competing with a user's gateway.
const probe = createServer()
await new Promise((resolve, reject) => probe.once('error', reject).listen(0, '127.0.0.1', resolve))
const port = probe.address().port
await new Promise(resolve => probe.close(resolve))

const gateway = createOpenAiGateway({
  llm: fakeLlm,
  home,
  env: { DSH_OPENAI_GATEWAY_API_KEY: API_KEY, DSH_OPENAI_GATEWAY_PORT: String(port) },
})

/**
 * 打一次 `/v1/chat/completions`，返回状态码与解析后的 JSON。
 *
 * 每次调用复用同一个已启动的网关 —— `start()` 幂等（`server !== undefined` 直接返回），
 * 但这里显式在 `main()` 里起一次，保持用例纯粹。
 */
let baseUrl = ''

async function postChat(headers, body) {
  const response = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}`, ...headers },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  let parsed
  try {
    parsed = text.length === 0 ? undefined : JSON.parse(text)
  } catch {
    parsed = text
  }
  return { status: response.status, body: parsed }
}

const messages = [{ role: 'user', content: 'hello' }]

/** 每个用例前清空记录，避免上一个用例的残留干扰断言。 */
function reset() {
  seen.length = 0
}

const cases = []

// ── 1. `session_id` 头：pi-ai 的 openai 格式直接用它，最重要的一条 ──
cases.push({
  name: 'session_id header → GenerateOptions.sessionId',
  run: async () => {
    reset()
    const r = await postChat({ session_id: 'hdr-session-1' }, { model: 'trae/gpt-test', messages })
    assert.equal(r.status, 200, `unexpected status ${r.status}: ${JSON.stringify(r.body)}`)
    assert.equal(seen.length, 1)
    assert.equal(seen[0].sessionId, 'hdr-session-1', 'session_id header must reach GenerateOptions.sessionId')
  },
})

// ── 2. 三个亲和头：OpenRouter 风格与 OpenAI SDK 客户端各用其中一个 ──
for (const header of ['x-session-affinity', 'x-client-request-id', 'x-session-id']) {
  cases.push({
    name: `${header} header → GenerateOptions.sessionId`,
    run: async () => {
      reset()
      const r = await postChat({ [header]: `hdr-${header}` }, { model: 'trae/gpt-test', messages })
      assert.equal(r.status, 200, `unexpected status ${r.status}: ${JSON.stringify(r.body)}`)
      assert.equal(seen[0].sessionId, `hdr-${header}`, `${header} must reach GenerateOptions.sessionId`)
    },
  })
}

// ── 3. body 显式优先：客户端自己传了就以 body 为准，头不能覆盖 ──
cases.push({
  name: 'explicit body.session_id wins over header',
  run: async () => {
    reset()
    const r = await postChat(
      { session_id: 'from-header' },
      { model: 'trae/gpt-test', messages, session_id: 'from-body' },
    )
    assert.equal(r.status, 200, `unexpected status ${r.status}: ${JSON.stringify(r.body)}`)
    assert.equal(seen[0].sessionId, 'from-body', 'explicit body value must not be overridden by a header')
  },
})

// ── 4. 都没有 → 不下发。绝不本地生成：随机值查账单恒为空，只会制造无效请求 ──
cases.push({
  name: 'no session anywhere → sessionId omitted',
  run: async () => {
    reset()
    const r = await postChat({}, { model: 'trae/gpt-test', messages })
    assert.equal(r.status, 200, `unexpected status ${r.status}: ${JSON.stringify(r.body)}`)
    assert.equal(seen[0].sessionId, undefined, 'must not invent a session id out of nothing')
  },
})

// ── 5. 空白值按「没给」处理，别把空白字符串当合法键 ──
cases.push({
  name: 'blank header value → sessionId omitted',
  run: async () => {
    reset()
    const r = await postChat({ session_id: '   ' }, { model: 'trae/gpt-test', messages })
    assert.equal(r.status, 200, `unexpected status ${r.status}: ${JSON.stringify(r.body)}`)
    assert.equal(seen[0].sessionId, undefined, 'blank value must be treated as absent')
  },
})

// ── 6. 超长值必须挡掉：`stream()` 里 `id.length > 200` 会整条跳过 billing ──
cases.push({
  name: 'over-long header value → sessionId omitted',
  run: async () => {
    reset()
    const r = await postChat({ session_id: 'x'.repeat(201) }, { model: 'trae/gpt-test', messages })
    assert.equal(r.status, 200, `unexpected status ${r.status}: ${JSON.stringify(r.body)}`)
    assert.equal(seen[0].sessionId, undefined, 'value longer than 200 chars must not be forwarded')
  },
})

// ── 7. 边界值 200 必须放行（判据是 `<= 200`，别写成 `< 200`）──
cases.push({
  name: '200-char header value → forwarded',
  run: async () => {
    reset()
    const exact = 'y'.repeat(200)
    const r = await postChat({ session_id: exact }, { model: 'trae/gpt-test', messages })
    assert.equal(r.status, 200, `unexpected status ${r.status}: ${JSON.stringify(r.body)}`)
    assert.equal(seen[0].sessionId, exact, 'exactly 200 chars is still a legal billing key')
  },
})

// ── 8. 非 trae provider 不能沾这个东西：`session_id` 只对 TRAE 的账单有意义 ──
cases.push({
  name: 'non-trae provider gets no sessionId',
  run: async () => {
    reset()
    const r = await postChat({ session_id: 'hdr-session-8' }, { model: 'minimax/gpt-test', messages })
    assert.equal(r.status, 200, `unexpected status ${r.status}: ${JSON.stringify(r.body)}`)
    assert.equal(seen[0].sessionId, undefined, 'session id is a TRAE-only billing concern')
  },
})

// ── 9. 头里的值要 trim：带空白的合法键不能因为首尾空格被挡 ──
cases.push({
  name: 'header value is trimmed',
  run: async () => {
    reset()
    const r = await postChat({ session_id: '  padded-key  ' }, { model: 'trae/gpt-test', messages })
    assert.equal(r.status, 200, `unexpected status ${r.status}: ${JSON.stringify(r.body)}`)
    assert.equal(seen[0].sessionId, 'padded-key', 'surrounding whitespace must be trimmed')
  },
})

// ── 10. 优先级顺序：`session_id` 先于 `x-session-affinity` ──
cases.push({
  name: 'session_id takes priority over affinity headers',
  run: async () => {
    reset()
    const r = await postChat(
      { session_id: 'primary', 'x-session-affinity': 'secondary', 'x-client-request-id': 'tertiary' },
      { model: 'trae/gpt-test', messages },
    )
    assert.equal(r.status, 200, `unexpected status ${r.status}: ${JSON.stringify(r.body)}`)
    assert.equal(seen[0].sessionId, 'primary', 'session_id is the most specific header')
  },
})

// ── 11. `/v1/responses` 也必须走同一条路（否则 Codex 类客户端命中率仍为 0）──
cases.push({
  name: '/v1/responses also forwards the header session id',
  run: async () => {
    reset()
    const response = await fetch(`${baseUrl}/v1/responses`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${API_KEY}`,
        session_id: 'responses-session',
      },
      body: JSON.stringify({ model: 'trae/gpt-test', input: 'hello', stream: false }),
    })
    assert.equal(response.status, 200, `unexpected status ${response.status}`)
    assert.equal(seen[0].sessionId, 'responses-session', '/v1/responses must forward the header too')
  },
})

cases.push({
  name: 'host session reaches the gateway without conflating request IDs, duplicate headers or different sessions',
  run: async () => {
    reset()
    const attach = createSessionHeaderAttacher({ gatewayPort: port })
    const chat = { model: 'trae/gpt-test', messages }
    for (const sessionId of ['session-1', 'session-2', 'session-1']) {
      const headers = new Headers()
      assert.equal(attach({ baseURL: baseUrl + '/v1', sessionId }, headers), true)
      assert.equal((await postChat(Object.fromEntries(headers), chat)).status, 200)
      assert.equal(seen.at(-1).sessionId, sessionId)
    }
    assert.equal((await postChat({ 'x-client-request-id': 'one-request', 'x-session-id': 'stable' }, chat)).status, 200)
    assert.equal(seen.at(-1).sessionId, 'stable')
    assert.equal((await postChat({ session_id: 'ambiguous, merged' }, chat)).status, 200)
    assert.equal(seen.length, 5)
    assert.equal(seen.at(-1).sessionId, undefined)
  },
})

async function main() {
  await gateway.start()
  const address = gateway.address()
  baseUrl = `http://127.0.0.1:${address.port}`

  let failed = 0
  for (const { name, run } of cases) {
    try {
      await run()
      console.log(`  ok  ${name}`)
    } catch (error) {
      failed += 1
      console.error(`  FAIL ${name}`)
      console.error(`       ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  await gateway.close()
  rmSync(home, { recursive: true, force: true })

  if (failed > 0) {
    console.error(`\n${failed}/${cases.length} session-header checks failed`)
    process.exit(1)
  }
  console.log(`\nall ${cases.length} session-header checks passed`)
}

await main()
