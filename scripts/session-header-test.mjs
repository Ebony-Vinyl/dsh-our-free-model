/**
 * 验证「把内核会话 id 补成 HTTP `session_id` 头」这条转发规则。
 *
 * ## 为什么单测这一层
 *
 * 真实链路是：DSH 内核盖 `sessionId` → 宿主 pi-ai adaptor 走 header waterfall
 * → 我们的监听补头 → 本机网关读头 → TRAE 适配器按它回查账单。
 *
 * 其中「网关能读这个头」已由 `scripts/gateway-session-header-test.mjs` 覆盖
 * （起真实 HTTP 服务断言 `GenerateOptions.sessionId`）。本文件测的是**上游那一跳**：
 * 我们的监听到底在什么条件下写什么头、在什么条件下必须什么都不写。
 *
 * 这一层是纯函数，不起服务、不需要凭据 —— 而它恰恰是最容易写错的地方：
 * 多写一次就泄露会话 id 给第三方，少写一次用户就还是看到命中率 0。
 */
import assert from 'node:assert/strict'
import { createSessionHeaderAttacher } from '../src/session-header.js'

const GATEWAY_PORT = 8326

/** 造一个只记录写入的假 Headers，避免依赖全局 `Headers` 的可用性。 */
function fakeHeaders() {
  const store = new Map()
  return {
    store,
    set(name, value) { store.set(name, value) },
  }
}

const attach = createSessionHeaderAttacher({ gatewayPort: GATEWAY_PORT })

/** 一个指向本机网关的合法请求上下文。 */
const gatewayRequest = {
  provider: 'q123',
  model: 'trae/deepseek-v4.1-flash',
  baseURL: 'http://127.0.0.1:8326/v1',
  sessionId: 'session-a4680041-f75a-4111-9de5-53d7427ae1ad',
}

const cases = []

cases.push({
  name: 'configured headers win and invalid HTTP values do not disrupt the host',
  run: () => {
    const headers = new Headers({ session_id: 'configured' })
    assert.equal(attach(gatewayRequest, headers), false)
    assert.equal(headers.get('session_id'), 'configured')
    for (const sessionId of ['invalid\r\nline', '两段', 'a,b', 'bad\x00id']) {
      const empty = new Headers()
      assert.equal(attach({ ...gatewayRequest, sessionId }, empty), false)
      assert.equal(empty.has('session_id'), false)
    }
    assert.equal(attach({ ...gatewayRequest, baseURL: 'ftp://127.0.0.1:8326/' }, new Headers()), false)
    assert.equal(attach(gatewayRequest, { set() { throw Error('read only') } }), false)
  },
})

// ── 1. 正常路径：本机网关 + 有会话 id → 写头 ──
cases.push({
  name: 'loopback gateway request gets session_id',
  run: () => {
    const headers = fakeHeaders()
    const wrote = attach(gatewayRequest, headers)
    assert.equal(wrote, true, 'should report a write')
    assert.equal(headers.store.get('session_id'), gatewayRequest.sessionId)
  },
})

// ── 2. `localhost` 与 IPv6 回环同样是本机 ──
for (const baseURL of ['http://localhost:8326/v1', 'http://[::1]:8326/v1']) {
  cases.push({
    name: `${baseURL} counts as the local gateway`,
    run: () => {
      const headers = fakeHeaders()
      attach({ ...gatewayRequest, baseURL }, headers)
      assert.equal(headers.store.get('session_id'), gatewayRequest.sessionId)
    },
  })
}

// ── 3. 网关端口来自环境变量时，判定也要跟着走 ──
cases.push({
  name: 'a non-default gateway port is honoured',
  run: () => {
    const custom = createSessionHeaderAttacher({ gatewayPort: 18326 })
    const headers = fakeHeaders()
    custom({ ...gatewayRequest, baseURL: 'http://127.0.0.1:18326/v1' }, headers)
    assert.equal(headers.store.get('session_id'), gatewayRequest.sessionId, 'must follow the configured port')
  },
})

// ── 4. 端口不对就不是我们的网关：另一个本地推理服务不该收到会话 id ──
cases.push({
  name: 'a different loopback port is left untouched',
  run: () => {
    const headers = fakeHeaders()
    const wrote = attach({ ...gatewayRequest, baseURL: 'http://127.0.0.1:11434/v1' }, headers)
    assert.equal(wrote, false)
    assert.equal(headers.store.has('session_id'), false, 'must not leak to an unrelated local service')
  },
})

// ── 5. 外部端点绝不能收到内部会话 id ──
cases.push({
  name: 'a remote endpoint is left untouched',
  run: () => {
    const headers = fakeHeaders()
    const wrote = attach({ ...gatewayRequest, baseURL: 'https://api.example.com/v1' }, headers)
    assert.equal(wrote, false)
    assert.equal(headers.store.has('session_id'), false, 'internal session id must not leave the machine')
  },
})

// ── 6. 形如回环但实际指向别处的域名（防伪造）──
cases.push({
  name: 'a look-alike host is not treated as loopback',
  run: () => {
    const headers = fakeHeaders()
    const wrote = attach({ ...gatewayRequest, baseURL: 'http://127.0.0.1.evil.test:8326/v1' }, headers)
    assert.equal(wrote, false)
    assert.equal(headers.store.has('session_id'), false)
  },
})

// ── 7. 没有会话 id（辅助调用 / bench 等）→ 不写 ──
cases.push({
  name: 'a request without sessionId writes nothing',
  run: () => {
    const headers = fakeHeaders()
    const wrote = attach({ ...gatewayRequest, sessionId: undefined }, headers)
    assert.equal(wrote, false)
    assert.equal(headers.store.has('session_id'), false)
  },
})

// ── 8. 空值/纯空白按「没给」处理 ──
for (const sessionId of ['', '   ']) {
  cases.push({
    name: `blank sessionId (${JSON.stringify(sessionId)}) writes nothing`,
    run: () => {
      const headers = fakeHeaders()
      assert.equal(attach({ ...gatewayRequest, sessionId }, headers), false)
      assert.equal(headers.store.has('session_id'), false)
    },
  })
}

// ── 9. 超长值要被挡掉：网关侧 >200 会整条丢弃，发了也是白发 ──
cases.push({
  name: 'an over-long sessionId is not forwarded',
  run: () => {
    const headers = fakeHeaders()
    const wrote = attach({ ...gatewayRequest, sessionId: 'x'.repeat(201) }, headers)
    assert.equal(wrote, false)
    assert.equal(headers.store.has('session_id'), false)
  },
})

// ── 10. 边界 200 必须放行（判据是 `<= 200`）──
cases.push({
  name: 'exactly 200 chars is still forwarded',
  run: () => {
    const headers = fakeHeaders()
    const exact = 'y'.repeat(200)
    assert.equal(attach({ ...gatewayRequest, sessionId: exact }, headers), true)
    assert.equal(headers.store.get('session_id'), exact)
  },
})

// ── 11. 值要 trim ──
cases.push({
  name: 'the sessionId is trimmed',
  run: () => {
    const headers = fakeHeaders()
    attach({ ...gatewayRequest, sessionId: '  padded  ' }, headers)
    assert.equal(headers.store.get('session_id'), 'padded')
  },
})

// ── 12. 非字符串（数字、对象）一律忽略，别把奇怪的东西拼进头 ──
for (const sessionId of [42, { id: 'x' }, ['a'], null, true]) {
  cases.push({
    name: `a non-string sessionId (${JSON.stringify(sessionId)}) is ignored`,
    run: () => {
      const headers = fakeHeaders()
      assert.equal(attach({ ...gatewayRequest, sessionId }, headers), false)
      assert.equal(headers.store.has('session_id'), false)
    },
  })
}

// ── 13. `baseURL` 缺失或非法（配置写错）→ 不写，也不能抛 ──
for (const baseURL of [undefined, '', 'not a url', null]) {
  cases.push({
    name: `a malformed baseURL (${JSON.stringify(baseURL)}) is not gateway traffic`,
    run: () => {
      const headers = fakeHeaders()
      assert.equal(attach({ ...gatewayRequest, baseURL }, headers), false)
      assert.equal(headers.store.has('session_id'), false)
    },
  })
}

// ── 14. 入参形状不可信时不能抛：这个函数在请求关键路径上 ──
for (const [request, headers, label] of [
  [undefined, fakeHeaders(), 'undefined request'],
  [null, fakeHeaders(), 'null request'],
  [{}, undefined, 'missing headers'],
  [{}, { set: 'not a function' }, 'headers.set is not callable'],
  [gatewayRequest, undefined, 'no headers object'],
]) {
  cases.push({
    name: `${label} is tolerated without throwing`,
    run: () => {
      assert.doesNotThrow(() => attach(request, headers))
    },
  })
}

// ── 15. 已是字符串也照常写入（防止误把合法键拒掉）──
cases.push({
  name: 'a plain uuid-shaped sessionId is written verbatim',
  run: () => {
    const headers = fakeHeaders()
    const sid = 'session-5659e25a-d6c0-4794-8dcd-d47aed6850a6'
    attach({ ...gatewayRequest, sessionId: sid }, headers)
    assert.equal(headers.store.get('session_id'), sid)
  },
})

let failed = 0
for (const { name, run } of cases) {
  try {
    run()
    console.log(`  ok  ${name}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL ${name}`)
    console.error(`       ${error instanceof Error ? error.message : String(error)}`)
  }
}

if (failed > 0) {
  console.error(`\n${failed}/${cases.length} session-header forwarding checks failed`)
  process.exit(1)
}
console.log(`\nall ${cases.length} session-header forwarding checks passed`)
