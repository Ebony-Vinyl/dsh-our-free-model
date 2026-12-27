/**
 * 反馈服务的离线端到端检查。
 *
 * 不碰真实 GitHub：起一个本地桩替换 GitHub 的四个端点，验证
 * 设备码 → 轮询 → 令牌 → 提交 的完整链路，以及每条拒绝路径。
 */
import http from 'node:http'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'

let failures = 0
const check = async (name, fn) => {
  try { await fn(); console.log(`  ok  ${name}`) }
  catch (error) { failures += 1; console.error(`FAIL  ${name} — ${error.message}`) }
}

// ── GitHub 桩 ───────────────────────────────────────────────────────────────
let pollState = 'pending'
let pollCalls = 0
const gh = http.createServer((req, res) => {
  const send = (code, payload) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)) }
  if (req.url === '/login/device/code') {
    return send(200, { device_code: 'DEVICE', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 })
  }
  if (req.url === '/login/oauth/access_token') {
    pollCalls += 1
    if (pollState === 'pending') return send(200, { error: 'authorization_pending' })
    if (pollState === 'denied') return send(200, { error: 'access_denied' })
    if (pollState === 'slow') return send(200, { error: 'slow_down' })
    return send(200, { access_token: 'gh-token', token_type: 'bearer', scope: 'read:user' })
  }
  if (req.url === '/user') return send(200, { id: 4242, login: 'octocat', avatar_url: 'https://x/a.png' })
  send(404, {})
})

const ghPort = await new Promise(resolve => gh.listen(0, '127.0.0.1', () => resolve(gh.address().port)))

// ── 反馈服务（把 GitHub 端点指到桩上）──────────────────────────────────────
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-feedback-'))
const serverSource = fs.readFileSync(new URL('../server/feedback/server.mjs', import.meta.url), 'utf8')
  .replace("'https://github.com/login/device/code'", `'http://127.0.0.1:${ghPort}/login/device/code'`)
  .replace("'https://github.com/login/oauth/access_token'", `'http://127.0.0.1:${ghPort}/login/oauth/access_token'`)
  .replace("'https://api.github.com/user'", `'http://127.0.0.1:${ghPort}/user'`)
const serverFile = path.join(dataDir, 'server.mjs')
fs.writeFileSync(serverFile, serverSource)

const port = 4500 + Math.floor(Math.random() * 400)
const child = (await import('node:child_process')).spawn(process.execPath, [serverFile], {
  env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', FEEDBACK_DATA_DIR: dataDir, GITHUB_CLIENT_ID: 'test-client' },
  stdio: 'ignore',
})
const base = `http://127.0.0.1:${port}`

async function waitReady() {
  for (let attempt = 0; attempt < 60; attempt++) {
    try { const response = await fetch(`${base}/api/health`); if (response.ok) return } catch { /* not up yet */ }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('feedback server did not start')
}

const post = async (route, body, headers = {}) => {
  const response = await fetch(`${base}${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body ?? {}),
  })
  return { status: response.status, body: await response.json().catch(() => null) }
}

try {
  await waitReady()

  await check('健康检查报告已配置', async () => {
    const response = await fetch(`${base}/api/health`)
    assert.deepEqual(await response.json(), { ok: true, configured: true })
  })

  let session
  await check('发起登录返回用户码与验证地址', async () => {
    const result = await post('/api/auth/start')
    assert.equal(result.status, 200)
    assert.equal(result.body.userCode, 'ABCD-1234')
    assert.equal(result.body.verifyUrl, 'https://github.com/login/device')
    session = result.body.session
    assert.equal(typeof session, 'string')
  })

  await check('授权未完成时返回 pending', async () => {
    pollState = 'pending'
    const result = await post('/api/auth/poll', { session })
    assert.equal(result.body.status, 'pending')
  })

  await check('未知会话返回 expired', async () => {
    const result = await post('/api/auth/poll', { session: 'nope' })
    assert.equal(result.body.status, 'expired')
  })

  await check('用户拒绝时返回 denied', async () => {
    const fresh = (await post('/api/auth/start')).body.session
    pollState = 'denied'
    const result = await post('/api/auth/poll', { session: fresh })
    assert.equal(result.body.status, 'denied')
    assert.equal(result.body.error, 'access_denied')
  })

  await check('slow_down 仍按 pending 处理', async () => {
    const fresh = (await post('/api/auth/start')).body.session
    pollState = 'slow'
    const result = await post('/api/auth/poll', { session: fresh })
    assert.equal(result.body.status, 'pending')
  })

  let token
  await check('授权完成后发放令牌并带出 login', async () => {
    const fresh = (await post('/api/auth/start')).body.session
    pollState = 'granted'
    const result = await post('/api/auth/poll', { session: fresh })
    assert.equal(result.body.status, 'ok')
    assert.equal(result.body.login, 'octocat')
    assert.equal(typeof result.body.token, 'string')
    token = result.body.token
  })

  await check('重复轮询同一会话已失效（一次性）', async () => {
    const fresh = (await post('/api/auth/start')).body.session
    pollState = 'granted'
    await post('/api/auth/poll', { session: fresh })
    const again = await post('/api/auth/poll', { session: fresh })
    assert.equal(again.body.status, 'expired')
  })

  await check('无令牌提交被拒绝', async () => {
    const result = await post('/api/feedback', { kind: 'bug', title: 't', detail: 'd' })
    assert.equal(result.status, 401)
  })

  await check('伪造令牌提交被拒绝', async () => {
    const result = await post('/api/feedback', { kind: 'bug', title: 't', detail: 'd' }, { authorization: 'Bearer forged' })
    assert.equal(result.status, 401)
  })

  await check('未知类型被拒绝', async () => {
    const result = await post('/api/feedback', { kind: 'other', title: 't', detail: 'd' }, { authorization: `Bearer ${token}` })
    assert.equal(result.status, 400)
    assert.equal(result.body.error, 'kind')
  })

  await check('空标题被拒绝', async () => {
    const result = await post('/api/feedback', { kind: 'bug', title: '   ', detail: 'd' }, { authorization: `Bearer ${token}` })
    assert.equal(result.status, 400)
    assert.equal(result.body.error, 'title')
  })

  await check('超长描述被拒绝', async () => {
    const result = await post('/api/feedback', { kind: 'bug', title: 't', detail: 'x'.repeat(8001) }, { authorization: `Bearer ${token}` })
    assert.equal(result.status, 400)
    assert.equal(result.body.error, 'detail')
  })

  let submitted
  await check('合法提交落盘并返回单号', async () => {
    const result = await post('/api/feedback', {
      kind: 'wish', title: '希望支持自定义主题', detail: '想换配色。',
      version: '2.8.2', platform: 'Win32', page: 'feedback',
    }, { authorization: `Bearer ${token}` })
    assert.equal(result.status, 200)
    assert.equal(typeof result.body.id, 'string')
    submitted = result.body.id
  })

  await check('落盘内容包含身份、类型与正文，且不含令牌', async () => {
    const day = new Date().toISOString().slice(0, 10)
    const dir = path.join(dataDir, day)
    const file = fs.readdirSync(dir).find(name => name.includes(submitted))
    assert.ok(file, 'feedback file missing')
    const raw = fs.readFileSync(path.join(dir, file), 'utf8')
    const record = JSON.parse(raw)
    assert.equal(record.kind, 'wish')
    assert.equal(record.title, '希望支持自定义主题')
    assert.equal(record.github.login, 'octocat')
    assert.equal(record.github.id, '4242')
    assert.equal(record.version, '2.8.2')
    assert.ok(!raw.includes(token), 'access token must never be stored with the feedback')
    assert.ok(!raw.includes('gh-token'), 'github token must never be stored with the feedback')
  })

  await check('未知路由返回 404', async () => {
    const response = await fetch(`${base}/api/nope`)
    assert.equal(response.status, 404)
  })

  for (const [name, module] of [
    ['插件', await import('../src/feed.js')],
    ['独立版', await import('../packages/standalone/feedback.mjs')],
  ]) {
    await check(name + '切换收集器后拒绝旧令牌，重新登录后经反代落盘', async () => {
      let requests = 0
      const proxy = http.createServer((req, res) => {
        requests++
        if (!req.url.startsWith('/feedback/')) return res.writeHead(404).end()
        const upstream = http.request(base + req.url.slice('/feedback'.length), {
          method: req.method, headers: req.headers,
        }, response => {
          res.writeHead(response.statusCode, response.headers)
          response.pipe(res)
        })
        upstream.on('error', () => res.writeHead(502).end())
        req.pipe(upstream)
      })
      await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
      try {
        pollState = 'granted'
        const config = { feedbackUrl: base }
        const client = module.createFeedback({ settings: () => config, persist: patch => Object.assign(config, patch) })
        const login = async () => assert.equal((await client.poll(await client.start())).status, 'ok')
        await login()
        config.feedbackUrl = 'http://127.0.0.1:' + proxy.address().port + '/feedback/'
        const payload = { kind: 'wish', title: name, detail: 'offline migration test' }
        await assert.rejects(client.submit(payload), { statusCode: 401 })
        assert.equal(requests, 0)
        await login()
        const { id } = await client.submit(payload)
        assert.equal(requests, 3)
        const files = fs.readdirSync(dataDir, { recursive: true }).filter(file => path.basename(file) === id + '.json')
        assert.equal(files.length, 1)
        const file = path.join(dataDir, files[0])
        assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).title, name)
        const stat = fs.lstatSync(file)
        assert.ok(stat.isFile())
        if (process.platform !== 'win32') assert.equal(stat.mode & 0o777, 0o600)
      } finally { proxy.close() }
    })
  }

  await check('未配置客户端时登录明确报错', async () => {
    const bare = path.join(dataDir, 'bare.mjs')
    fs.writeFileSync(bare, serverSource)
    // Reserve a free port instead of deriving one from the test server. The
    // derived port could collide with another listener (or exceed 65535) and
    // the child would never start, which surfaced as a bare `fetch failed`.
    const reservation = net.createServer()
    await new Promise((resolve, reject) => reservation.once('error', reject).listen(0, '127.0.0.1', resolve))
    const barePort = reservation.address().port
    await new Promise(resolve => reservation.close(resolve))
    const proc = (await import('node:child_process')).spawn(process.execPath, [bare], {
      env: { ...process.env, PORT: String(barePort), HOST: '127.0.0.1', FEEDBACK_DATA_DIR: dataDir, GITHUB_CLIENT_ID: '' },
      stdio: 'ignore',
    })
    try {
      let ready = false
      for (let attempt = 0; attempt < 60; attempt++) {
        try {
          if ((await fetch(`http://127.0.0.1:${barePort}/api/health`)).ok) { ready = true; break }
        } catch { /* wait */ }
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      assert.ok(ready, `bare server did not start on 127.0.0.1:${barePort}`)
      const response = await fetch(`http://127.0.0.1:${barePort}/api/auth/start`, { method: 'POST' })
      assert.equal(response.status, 503)
      assert.equal((await response.json()).error, 'unconfigured')
    } finally { proc.kill() }
  })

  await check('伪造 CF-Connecting-IP 与左侧 X-Forwarded-For 不能绕过 /api/auth/start 限流', async () => {
    const spoofPort = port + 600
    const proc = (await import('node:child_process')).spawn(process.execPath, [serverFile], {
      env: { ...process.env, PORT: String(spoofPort), HOST: '127.0.0.1', FEEDBACK_DATA_DIR: dataDir, GITHUB_CLIENT_ID: 'test-client' },
      stdio: 'ignore',
    })
    try {
      for (let attempt = 0; attempt < 60; attempt++) {
        try { if ((await fetch(`http://127.0.0.1:${spoofPort}/api/health`)).ok) break } catch { /* wait */ }
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      const statuses = []
      for (let i = 1; i <= 11; i += 1) {
        const response = await fetch(`http://127.0.0.1:${spoofPort}/api/auth/start`, {
          method: 'POST',
          headers: {
            'cf-connecting-ip': `10.8.0.${i}`,
            'x-forwarded-for': `10.9.0.${i}, 203.0.113.55`,
          },
        })
        statuses.push(response.status)
      }
      assert.equal(statuses.slice(0, 10).every(s => s === 200), true, `expected first 10 starts to succeed, got ${JSON.stringify(statuses)}`)
      assert.equal(statuses[10], 429, `expected 11th start to be rate-limited, got ${statuses[10]}`)
    } finally { proc.kill() }
  })

  await check('TRUST_PROXY_HOPS=0 时回环请求携带 X-Forwarded-For 仍按对端限流', async () => {
    const zeroPort = port + 700
    const proc = (await import('node:child_process')).spawn(process.execPath, [serverFile], {
      env: { ...process.env, PORT: String(zeroPort), HOST: '127.0.0.1', FEEDBACK_DATA_DIR: dataDir, GITHUB_CLIENT_ID: 'test-client', TRUST_PROXY_HOPS: '0' },
      stdio: 'ignore',
    })
    try {
      for (let attempt = 0; attempt < 60; attempt++) {
        try { if ((await fetch(`http://127.0.0.1:${zeroPort}/api/health`)).ok) break } catch { /* wait */ }
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      const statuses = []
      for (let i = 1; i <= 11; i += 1) {
        const response = await fetch(`http://127.0.0.1:${zeroPort}/api/auth/start`, {
          method: 'POST',
          headers: { 'x-forwarded-for': `198.51.100.${i}` },
        })
        statuses.push(response.status)
      }
      assert.equal(statuses.slice(0, 10).every(s => s === 200), true)
      assert.equal(statuses[10], 429)
    } finally { proc.kill() }
  })
} finally {
  child.kill()
  gh.close()
  fs.rmSync(dataDir, { recursive: true, force: true })
}

console.log(failures === 0 ? 'feedback server: all checks passed' : `feedback server: ${failures} failure(s)`)
process.exitCode = failures === 0 ? 0 : 1
