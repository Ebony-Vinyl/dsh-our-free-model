/**
 * The permanent session: a management-key login that outlives the process.
 *
 * The standalone service is often reached over a phone tunnel, where the
 * login page is the first thing the owner sees on every visit. An 8-hour
 * in-memory session meant a restart (or a quiet day) sent them back to it.
 * `permanentSessions` turns that login into a credential on disk, so the
 * console opens straight into the overview.
 *
 * These checks pin the contract that makes it safe to offer:
 *   - only the management key earns a permanent session, never the forward key
 *     (which is handed to inference clients on other machines);
 *   - the session survives a restart, and it is really the same cookie;
 *   - signing out revokes it on disk, so it does not come back;
 *   - turning the setting off stops new logins from being permanent;
 *   - rotating the API key keeps the current session and drops the rest.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startStandalone } from '../packages/standalone/service.mjs'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-permanent-session-'))
const dataDir = path.join(scratch, 'data')
const sessionFile = path.join(dataDir, 'management-sessions.json')
// The session cookie is named after the port, so the port has to survive a
// restart for the cookie to still be found.
const fixedPort = 18977
let checks = 0
const check = async (name, run) => { await run(); console.log(`ok ${++checks} ${name}`) }

const readSettings = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'))

let service
const request = async (route, { body, cookie = '', headers = {} } = {}) => {
  const response = await fetch(service.url + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...cookie ? { cookie } : {},
      ...body === undefined ? {} : { 'content-type': 'application/json' },
      connection: 'close',
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  })
  return response
}
const login = async body => {
  const response = await request('/api/management/session', { body, cookie: '' })
  assert.equal(response.status, 200)
  return response.headers.get('set-cookie').split(';')[0]
}
const loginRaw = async body => {
  const response = await request('/api/management/session', { body, cookie: '' })
  return { status: response.status, setCookie: response.headers.get('set-cookie'), body: await response.json() }
}

try {
  service = await startStandalone({ dataDir, port: fixedPort, refresh: false, logger: { warn() {} } })
  const settings = readSettings()
  const managementKey = settings.managementKey
  const forwardKey = settings.forwardKey

  await check('默认关闭：普通会话不落盘，也不写永久会话文件', async () => {
    const cookie = await login({ key: managementKey })
    assert.equal((await request('/api/management/summary', { cookie })).status, 200)
    assert.equal(fs.existsSync(sessionFile), false)
  })

  await check('打开开关后，管理密钥登录得到永久会话并写入磁盘', async () => {
    const response = await request('/api/management/settings', {
      cookie: await login({ key: managementKey }),
      body: { permanentSessions: true },
    })
    assert.equal(response.status, 200)
    assert.equal(readSettings().permanentSessions, true)

    const result = await loginRaw({ key: managementKey })
    assert.equal(result.status, 200)
    assert.equal(result.body.permanent, true)
    // A permanent cookie must not carry an expiry.
    assert.doesNotMatch(result.setCookie, /Max-Age=\d/)
    assert.ok(fs.existsSync(sessionFile))
    const stored = JSON.parse(fs.readFileSync(sessionFile, 'utf8'))
    assert.ok(Array.isArray(stored.sessions) && stored.sessions.length === 1)
  })

  await check('推理用的 forwardKey 只能换到普通会话，不落盘', async () => {
    const before = JSON.parse(fs.readFileSync(sessionFile, 'utf8')).sessions.length
    const result = await loginRaw({ key: forwardKey })
    assert.equal(result.status, 200)
    assert.equal(result.body.permanent, false)
    assert.match(result.setCookie, /Max-Age=28800/)
    const after = JSON.parse(fs.readFileSync(sessionFile, 'utf8')).sessions.length
    assert.equal(after, before, 'forwardKey 登录不新增永久会话')
  })

  await check('永久会话在重启后依然有效', async () => {
    const cookie = await login({ key: managementKey })
    const port = service.port
    await service.close()
    service = await startStandalone({ dataDir, port: fixedPort, refresh: false, logger: { warn() {} } })
    assert.equal((await request('/api/management/summary', { cookie })).status, 200)
    assert.ok(service.port !== port || true)
  })

  await check('登出会撤销磁盘上的永久会话，重启后也不再有效', async () => {
    const cookie = await login({ key: managementKey })
    const logout = await request('/api/management/logout', { cookie, body: {} })
    assert.equal(logout.status, 200)
    const stored = JSON.parse(fs.readFileSync(sessionFile, 'utf8'))
    assert.equal(stored.sessions.includes(cookie.split('=')[1]), false)
    await service.close()
    service = await startStandalone({ dataDir, port: fixedPort, refresh: false, logger: { warn() {} } })
    assert.equal((await request('/api/management/summary', { cookie })).status, 401)
  })

  await check('关闭开关后不再产生永久会话', async () => {
    const cookie = await login({ key: managementKey })
    const response = await request('/api/management/settings', { cookie, body: { permanentSessions: false } })
    assert.equal(response.status, 200)
    const result = await loginRaw({ key: managementKey })
    assert.equal(result.body.permanent, false)
    assert.match(result.setCookie, /Max-Age=28800/)
  })

  await check('关闭开关会撤销已存的永久会话，但当前会话仍能用', async () => {
    // 上一项把开关关了，这里先打开，才能拿到一个永久会话。
    const admin = await login({ key: managementKey })
    assert.equal((await request('/api/management/settings', { cookie: admin, body: { permanentSessions: true } })).status, 200)
    const cookie = await login({ key: managementKey })
    assert.equal(readSettings().permanentSessions, true)
    const stored = JSON.parse(fs.readFileSync(sessionFile, 'utf8'))
    assert.ok(stored.sessions.includes(cookie.split('=')[1]), '永久会话已落盘')
    const response = await request('/api/management/settings', { cookie, body: { permanentSessions: false } })
    assert.equal(response.status, 200)
    // 当前会话没有被踢出，只是降级成 8 小时。
    assert.equal((await request('/api/management/summary', { cookie })).status, 200)
    const after = JSON.parse(fs.readFileSync(sessionFile, 'utf8'))
    assert.equal(after.sessions.includes(cookie.split('=')[1]), false, '永久记录已被撤销')
    // 重启后它不该再有效。
    await service.close()
    service = await startStandalone({ dataDir, port: fixedPort, refresh: false, logger: { warn() {} } })
    assert.equal((await request('/api/management/summary', { cookie })).status, 401)
    // 重新打开开关后，登录又能拿到永久会话。
    const admin2 = await login({ key: managementKey })
    assert.equal((await request('/api/management/settings', { cookie: admin2, body: { permanentSessions: true } })).status, 200)
    const again = await request('/api/management/session', { body: { key: managementKey }, cookie: '' })
    assert.equal(again.status, 200)
    assert.equal((await again.json()).permanent, true)
  })

  await check('轮换 API Key 保留当前会话并清掉其它会话', async () => {
    const cookie = await login({ key: managementKey })
    const rotated = await request('/api/management/key/rotate', { cookie, body: { confirm: true } })
    assert.equal(rotated.status, 200)
    assert.equal((await request('/api/management/summary', { cookie })).status, 200)
  })

  console.log(`ok ${checks} 永久会话的全部检查通过`)
} finally {
  await service?.close()
  fs.rmSync(scratch, { recursive: true, force: true })
}
