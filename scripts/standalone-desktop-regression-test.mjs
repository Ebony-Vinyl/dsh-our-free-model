import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStandaloneEac } from '../packages/standalone/eac.mjs'
import { openExternal } from '../packages/standalone/open-external.mjs'

for (const url of ['file:///C:/Windows/notepad.exe', 'javascript:alert(1)', 'https://user:password@example.com/']) {
  assert.equal(await openExternal(url, { exec: async () => assert.fail('不应执行非网页或带凭据的链接') }), false)
}
const address = "https://github.com/Ebony-Vinyl/dsh-our-free-model?quoted='&a=1"
let launch
assert.equal(await openExternal(address, { platform: 'win32', exec: async (...args) => { launch = args } }), true)
assert.match(launch[0], /powershell\.exe$/)
const script = Buffer.from(launch[1][3], 'base64').toString('utf16le')
assert.ok(script.includes('HKCU:\\Volatile Environment'))
assert.match(script, /'USERPROFILE','APPDATA','LOCALAPPDATA'[\s\S]+SetEnvironmentVariable\(\$key, \$desktop\.\$key, 'Process'\)[\s\S]+\$env:HOME = \$desktop\.USERPROFILE/)
assert.equal(script.split('\n').at(-1), `(New-Object -ComObject Shell.Application).ShellExecute('${new URL(address).href.replaceAll("'", "''")}', '', '', 'open', 1)`, 'URL 应作为单个字面量交给桌面默认浏览器')
console.log('ok  系统浏览器只接受 HTTP(S)，特殊字符不进入命令语法')

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-desktop-regression-'))
const confirmedRegistration = () => new Response(null, { status: 302, headers: { 'x-ofm-login-binding': 's256' } })
try {
  const order = []
  let registeredLink
  const eac = createStandaloneEac({
    dataDir: directory,
    credentialOf: () => ({ mode: 'worker', base: 'https://gateway.invalid/eac/v1' }),
    fetch: async (url, { headers, redirect }) => {
      assert.match(url, /^https:\/\/gateway\.invalid\/eac\/auth\/github\/start\?link=/)
      assert.equal(redirect, 'manual')
      assert.match(headers['x-ofm-login-challenge'], /^[A-Za-z0-9_-]{43}$/)
      registeredLink = new URL(url).searchParams.get('link')
      order.push('registered')
      return confirmedRegistration()
    },
    // The browser gets the http first hop (issue #965: it does not hold the
    // gateway's private CA); the registration hop above stays https.
    openExternal: async url => { order.push('opened'); assert.match(url, /^http:\/\/gateway\.invalid\/eac\/auth\/github\/start\?link=/); return true },
  })
  const started = await eac.start()
  assert.equal(started.opened, true, '独立端应在注册会话后自动打开系统浏览器')
  assert.deepEqual(order, ['registered', 'opened'])
  assert.match(started.link, /^s256_[A-Za-z0-9_-]{32}$/)
  assert.equal(registeredLink, 's256.' + started.link.slice(5))
  assert.equal(new URL(started.url).searchParams.get('link'), registeredLink)
  assert.deepEqual(await eac.open(started.link), started)
  eac.cancel(started.link)
  assert.equal((await eac.open(started.link)).error, 'expired')
  assert.equal((await eac.open('https://example.org')).error, 'expired')
  assert.deepEqual(order, ['registered', 'opened', 'opened'])
  eac.dispose()
  const github = 'https://github.com/login/oauth/authorize?client_id=fixture&state=signed-fixture'
  let location = github
  const launches = []
  const direct = createStandaloneEac({
    dataDir: directory,
    credentialOf: () => ({ mode: 'worker', base: 'https://gateway.invalid/eac/v1' }),
    fetch: async () => new Response(null, { status: 302, headers: { location, 'x-ofm-login-binding': 's256' } }),
    openExternal: async url => { launches.push(url); return true },
  })
  const login = await direct.start()
  assert.equal(login.url, github)
  await direct.open(login.link)
  for (location of [github.replace('github.com', 'github.com.invalid'), github.replace('https:', 'http:'), github.replace('authorize', 'other')]) {
    assert.equal((await direct.start()).error, 'malformed')
  }
  assert.deepEqual(launches, [github, github])
  direct.dispose()
  console.log('ok  EAC 注册完成后才打开浏览器，返回实际打开状态')

  const fallback = createStandaloneEac({
    dataDir: directory,
    credentialOf: () => ({ mode: 'worker', base: 'https://gateway.invalid/v1' }),
    fetch: async () => confirmedRegistration(),
    openExternal: async () => { throw new Error('no default browser') },
  })
  const manual = await fallback.start()
  assert.equal(manual.opened, false)
  assert.ok(manual.url && manual.link, '打开失败仍保留可手动打开的授权会话')
  fallback.dispose()
  console.log('ok  浏览器打开失败可手动继续授权')
} finally { fs.rmSync(directory, { recursive: true, force: true }) }
