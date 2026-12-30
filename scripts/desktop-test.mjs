import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'
import { stageDesktopService, repositoryRoot } from './prepare-desktop.mjs'

const desktopVersion = JSON.parse(fs.readFileSync(new URL('../packages/desktop/package.json', import.meta.url), 'utf8')).version
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm desktop 测试 '))
const serviceRoot = path.join(scratch, 'service')
const dataDir = path.join(scratch, 'data')
const preload = path.join(scratch, 'offline.mjs')
const children = new Set()
let checks = 0
const check = async (name, run) => { await run(); console.log(`ok ${++checks} ${name}`) }
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
fs.writeFileSync(preload, `const original = globalThis.fetch; globalThis.fetch = (input, init) => { const u = new URL(input instanceof Request ? input.url : String(input)); return u.hostname === '127.0.0.1' || u.hostname === 'localhost' ? original(input, init) : Promise.resolve(Response.json({ data: [] })); };`)

function launch({ port = 0, directory = dataDir, endInput = false, entry = path.join(serviceRoot, 'packages/desktop/service-host.mjs'), setup = preload } = {}) {
  const node = path.join(scratch, process.platform === 'win32' ? 'node.exe' : 'node')
  const child = spawn(node, ['--import', pathToFileURL(setup).href,
    entry, '--port', String(port), '--no-refresh', '--data-dir', directory],
  { cwd: scratch, env: { ...process.env, PATH: '', NODE_PATH: '', NODE_OPTIONS: '' }, stdio: ['pipe', 'pipe', 'pipe'] })
  children.add(child)
  const exit = once(child, 'exit')
  let ready, error = ''
  let output = ''
  child.stderr.on('data', chunk => { error += chunk })
  child.stdout.on('data', chunk => {
    output += chunk
    const lines = output.split('\n'); output = lines.pop()
    for (const line of lines) {
      try { const message = JSON.parse(line); if (message.protocol?.startsWith('ofm-desktop-')) ready = message } catch {}
    }
  })
  if (endInput) child.stdin.end()
  return {
    child, exit, stderr: () => error,
    async ready() {
      for (let i = 0; i < 300; i++) {
        if (ready) return ready
        if (child.exitCode !== null) throw new Error(`启动握手前退出：${error.slice(0, 200)}`)
        await delay(100)
      }
      throw new Error('桌面服务握手超时')
    },
    async stop(eof = false) {
      if (child.exitCode === null) {
        if (eof) child.stdin.end(); else child.stdin.end('shutdown\n')
      }
      const timeout = setTimeout(() => { child.kill() }, 30000)
      try { const [code] = await exit; assert.equal(code, 0); children.delete(child) }
      finally { clearTimeout(timeout) }
    },
  }
}

const occupied = net.createServer(socket => socket.end())
try {
  await check('仅选择完整运行资源，临时包在源码仓库之外，不带工具索引及用户数据', () => {
    const orphan = path.join(repositoryRoot, `packages/standalone/web/orphan-fixture-${process.pid}.js`)
    assert.equal(fs.existsSync(orphan), false)
    try {
      fs.writeFileSync(orphan, '// obsolete generated resource\n')
      stageDesktopService(serviceRoot)
      assert.equal(fs.existsSync(path.join(serviceRoot, path.relative(repositoryRoot, orphan))), false,
        '资源清单之外的旧 JS 文件不得进入桌面安装包')
    } finally {
      fs.rmSync(orphan, { force: true })
    }
    fs.copyFileSync(process.execPath, path.join(scratch, process.platform === 'win32' ? 'node.exe' : 'node'))
    assert.equal(JSON.parse(fs.readFileSync(path.join(serviceRoot, 'packages/standalone/package.json'), 'utf8')).version, desktopVersion,
      '桌面包必须复制与安装程序相同版本的独立服务元数据')
    for (const file of ['src/providers/registry.json', 'src/core/runtime.js', 'packages/standalone/web/assets.json',
      'packages/standalone/management.mjs', 'packages/standalone/channels/worker.mjs', 'vendor/channel-pack/qoder-auth-wasm.wasm']) {
      assert.ok(fs.existsSync(path.join(serviceRoot, file)), file)
    }
    assert.ok(!fs.existsSync(path.join(serviceRoot, '.aoci')))
    assert.ok(!fs.existsSync(path.join(serviceRoot, '.pr-screenshots')))
    assert.ok(!fs.existsSync(path.join(serviceRoot, 'node_modules')))
    assert.ok(!fs.existsSync(path.join(serviceRoot, 'settings.json')))
  })
  const expectFailure = async (options, code, cause) => {
    const instance = launch(options)
    const timeout = setTimeout(() => instance.child.kill(), 30_000)
    const [exitCode] = await once(instance.child, 'close').finally(() => clearTimeout(timeout))
    children.delete(instance.child)
    assert.equal(exitCode, 1)
    const failure = await instance.ready()
    assert.deepEqual(failure, { protocol: 'ofm-desktop-error/v1', code, ...(cause && { cause }) })
    assert.ok(!instance.stderr().includes('PRIVATE_SENTINEL'))
    assert.ok(!JSON.stringify(failure).includes(scratch))
    assert.ok(!fs.existsSync(path.join(options.directory, 'service.lock')))
  }
  await check('缺失服务模块也能握手，未知错误码、堆栈及安装路径不出管道', async () => {
    const directory = path.join(scratch, 'PRIVATE_SENTINEL')
    const entry = path.join(directory, 'desktop/service-host.mjs')
    fs.mkdirSync(path.dirname(entry), { recursive: true })
    fs.copyFileSync(path.join(serviceRoot, 'packages/desktop/service-host.mjs'), entry)
    await expectFailure({ entry, directory }, 'MODULE_LOAD_FAILED', 'ERR_MODULE_NOT_FOUND')
    fs.mkdirSync(path.join(directory, 'standalone'))
    fs.writeFileSync(path.join(directory, 'standalone/service.mjs'),
      "throw Object.assign(new Error('PRIVATE_SENTINEL'), { code: 'PRIVATE_SENTINEL' })")
    await expectFailure({ entry, directory }, 'MODULE_LOAD_FAILED')
    fs.writeFileSync(path.join(directory, 'standalone/service.mjs'), `
      export function startStandalone({ onStartupStage }) {
        onStartupStage('PRIVATE_SENTINEL')
        throw Object.assign(new Error('PRIVATE_SENTINEL'), { code: 'PRIVATE_SENTINEL' })
      }
    `)
    await expectFailure({ entry, directory }, 'START_FAILED')
  })
  await check('SERVICE_STORAGE 失败只透传闭集原因，未知错误码和私密文本不出管道', async () => {
    const directory = path.join(scratch, 'storage-stage')
    const entry = path.join(directory, 'desktop/service-host.mjs')
    fs.mkdirSync(path.dirname(entry), { recursive: true })
    fs.copyFileSync(path.join(serviceRoot, 'packages/desktop/service-host.mjs'), entry)
    fs.mkdirSync(path.join(directory, 'standalone'))
    const failWith = code => fs.writeFileSync(path.join(directory, 'standalone/service.mjs'), [
      'export async function startStandalone({ onStartupStage }) {',
      "  onStartupStage('SERVICE_STORAGE')",
      "  throw Object.assign(new Error('PRIVATE_SENTINEL'), { code: " + JSON.stringify(code) + ' })',
      '}',
      '',
    ].join('\n'))
    for (const cause of ['EINVAL', 'EXDEV', 'UNKNOWN', 'SETTINGS_WRITE_FAILED']) {
      failWith(cause)
      await expectFailure({ entry, directory }, 'SERVICE_STORAGE_FAILED', cause)
    }
    for (const code of ['PRIVATE_SENTINEL', 'EACCES_PRIVATE', 'SETTINGS_PRIVATE_FAILED']) {
      failWith(code)
      await expectFailure({ entry, directory }, 'SERVICE_STORAGE_FAILED')
    }
    fs.writeFileSync(path.join(directory, 'standalone/service.mjs'), [
      'export async function startStandalone({ onStartupStage }) {',
      "  onStartupStage('SERVICE_STORAGE')",
      "  throw new Error('PRIVATE_SENTINEL')",
      '}',
      '',
    ].join('\n'))
    await expectFailure({ entry, directory }, 'SERVICE_STORAGE_FAILED')
  })
  await check('服务配置保存失败时保留系统错误码，不再只报阶段码，并释放服务锁', async () => {
    const directory = fs.mkdtempSync(path.join(scratch, 'storage-write-'))
    const blocked = path.join(directory, 'settings.json')
    fs.mkdirSync(blocked)
    let cause
    try { fs.copyFileSync(blocked, path.join(scratch, 'probe-copy')) }
    catch (error) { cause = error.code }
    assert.ok(['EPERM', 'EISDIR', 'EACCES'].includes(cause), 'unexpected copy code ' + cause)
    await expectFailure({ directory }, 'SERVICE_STORAGE_FAILED', cause)
  })
  await check('存储写入失败没有系统错误码时使用固定安全原因，不泄漏原始错误文本', async () => {
    const setup = path.join(scratch, 'storage-no-code.mjs')
    fs.writeFileSync(setup, [
      "import fs from 'node:fs'",
      'const originalFetch = globalThis.fetch',
      'globalThis.fetch = (input, init) => {',
      '  const u = new URL(input instanceof Request ? input.url : String(input))',
      "  return u.hostname === '127.0.0.1' || u.hostname === 'localhost' ? originalFetch(input, init) : Promise.resolve(Response.json({ data: [] }))",
      '}',
      'const renameSync = fs.renameSync',
      'fs.renameSync = (from, to) => {',
      "  if (typeof to === 'string' && to.endsWith('settings.json')) throw new Error('storage write failed without a code')",
      '  return renameSync(from, to)',
      '}',
      '',
    ].join('\n'))
    await expectFailure({ directory: path.join(scratch, 'storage-no-code'), setup }, 'SERVICE_STORAGE_FAILED', 'SETTINGS_WRITE_FAILED')
  })
  await check('真实设置写入失败只把白名单系统码交给独立服务异常对象，未知码收口为固定原因', () => {
    const preloadPath = path.join(scratch, 'storage-rename-code.mjs')
    fs.writeFileSync(preloadPath, [
      "import fs from 'node:fs'",
      'const renameSync = fs.renameSync',
      'fs.renameSync = (from, to) => {',
      "  if (typeof to === 'string' && to.endsWith('settings.json')) {",
      "    const error = new Error('PRIVATE_SENTINEL')",
      "    const code = process.env.OFM_TEST_RENAME_CODE",
      "    if (code !== '__NO_CODE__') error.code = code",
      '    throw error',
      '  }',
      '  return renameSync(from, to)',
      '}',
      '',
    ].join('\n'))
    const probe = path.join(scratch, 'storage-code-probe.mjs')
    fs.writeFileSync(probe, [
      "import path from 'node:path'",
      'import { startStandalone } from ' + JSON.stringify(pathToFileURL(path.join(serviceRoot, 'packages/standalone/service.mjs')).href),
      "const dataDir = path.join(process.env.OFM_TEST_SCRATCH, 'storage-code-' + process.env.OFM_TEST_RENAME_CODE.replace(/[^A-Za-z0-9]/g, '_'))",
      'try {',
      "  await startStandalone({ dataDir, port: 0, refresh: false, nativeCandidate: false, logger: { warn() {} } })",
      "  process.stdout.write(JSON.stringify({ ok: true }))",
      '} catch (error) {',
      "  process.stdout.write(JSON.stringify({ code: error?.code, message: error?.message }))",
      '}',
      '',
    ].join('\n'))
    const run = code => {
      const result = spawnSync(process.execPath, ['--import', pathToFileURL(preloadPath).href, probe], {
        cwd: scratch, encoding: 'utf8', windowsHide: true, timeout: 30000,
        env: { ...process.env, OFM_TEST_RENAME_CODE: code, OFM_TEST_SCRATCH: scratch },
      })
      assert.equal(result.status, 0, result.stderr)
      return JSON.parse(result.stdout)
    }
    for (const code of ['EACCES', 'EPERM', 'EBUSY', 'EEXIST', 'ENOENT', 'ENOTDIR', 'EISDIR', 'ENOSPC', 'EROFS', 'EIO', 'EMFILE', 'ENFILE', 'EINVAL', 'EXDEV', 'UNKNOWN']) {
      const result = run(code)
      assert.equal(result.code, code)
      assert.ok(!result.message.includes('PRIVATE_SENTINEL'))
    }
    for (const code of ['FAKE_PATH/PRIVATE_SENTINEL', 'EACCES/PRIVATE_SENTINEL', 'PRIVATE_SENTINEL', '__NO_CODE__']) {
      const result = run(code)
      assert.equal(result.code, 'SETTINGS_WRITE_FAILED', code)
      assert.ok(!result.message.includes('PRIVATE_SENTINEL'))
    }
    assert.ok(!fs.existsSync(path.join(scratch, 'storage-code-FAKE_PATH_PRIVATE_SENTINEL', 'service.lock')))
  })
  await check('配置保存的 EEXIST 不被 CLI 误报为锁冲突，桌面握手保留 SERVICE_STORAGE_FAILED / EEXIST', async () => {
    const setup = path.join(scratch, 'storage-eexist.mjs')
    fs.writeFileSync(setup, [
      "import fs from 'node:fs'",
      'const originalFetch = globalThis.fetch',
      'globalThis.fetch = (input, init) => {',
      '  const u = new URL(input instanceof Request ? input.url : String(input))',
      "  return u.hostname === '127.0.0.1' || u.hostname === 'localhost' ? originalFetch(input, init) : Promise.resolve(Response.json({ data: [] }))",
      '}',
      'const renameSync = fs.renameSync',
      'fs.renameSync = (from, to) => {',
      "  if (typeof to === 'string' && to.endsWith('settings.json')) throw Object.assign(new Error('fixture settings rename conflict'), { code: 'EEXIST' })",
      '  return renameSync(from, to)',
      '}',
      '',
    ].join('\n'))
    await expectFailure({ directory: path.join(scratch, 'storage-eexist-desktop'), setup }, 'SERVICE_STORAGE_FAILED', 'EEXIST')
    const cliDirectory = path.join(scratch, 'storage-eexist-cli')
    const cli = spawnSync(process.execPath, ['--import', pathToFileURL(setup).href,
      path.join(serviceRoot, 'packages/standalone/cli.mjs'),
      '--data-dir', cliDirectory, '--port', '0', '--no-refresh', '--no-native'], {
      cwd: scratch, encoding: 'utf8', windowsHide: true, timeout: 30000,
      env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' },
    })
    assert.equal(cli.status, 1, cli.stderr)
    assert.ok(cli.stderr.includes('无法打开或保存服务配置'), cli.stderr)
    assert.ok(cli.stderr.includes('EEXIST'), cli.stderr)
    assert.ok(!cli.stderr.includes('数据目录已有服务运行'), cli.stderr)
    assert.ok(!cli.stderr.includes('service.lock'), cli.stderr)
    assert.equal(fs.existsSync(path.join(cliDirectory, 'service.lock')), false)
    const lockedDirectory = fs.mkdtempSync(path.join(scratch, 'storage-lock-conflict-'))
    fs.writeFileSync(path.join(lockedDirectory, 'service.lock'), JSON.stringify({ pid: process.pid, product: 'our-free-model-standalone' }))
    const locked = spawnSync(process.execPath, [path.join(serviceRoot, 'packages/standalone/cli.mjs'),
      '--data-dir', lockedDirectory, '--port', '0', '--no-refresh', '--no-native'], {
      cwd: scratch, encoding: 'utf8', windowsHide: true, timeout: 30000,
      env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' },
    })
    assert.equal(locked.status, 1, locked.stderr)
    assert.ok(locked.stderr.includes('数据目录已有服务运行'), locked.stderr)
    assert.equal(fs.existsSync(path.join(lockedDirectory, 'service.lock')), true)
  })
  await check('主数据目录不可用仍拒绝启动，不误报为服务锁冲突', async () => {
    const directory = path.join(scratch, 'blocked')
    fs.writeFileSync(directory, '')
    // A regular file in place of a directory may also report EPERM on Windows.
    const mkdirCode = file => {
      try { fs.mkdirSync(file, { recursive: true, mode: 0o700 }) }
      catch (error) { return error.code }
      assert.fail('expected a file to block the directory')
    }
    await expectFailure({ directory }, 'DATA_DIRECTORY_CREATE_FAILED', mkdirCode(directory))
  })
  // Use the staged, copied service host, not just the source or a fake API.
  const expectStudioPaused = async (directory, expectedCodes) => {
    const instance = launch({ directory })
    const handshake = await instance.ready()
    assert.equal(handshake.protocol, 'ofm-desktop-ready/v1', [handshake.code, handshake.cause].filter(Boolean).join(': '))
    const url = new URL(handshake.managementUrl)
    const statusUrl = url.origin + '/api/management/local-hub/status'
    assert.equal((await fetch(statusUrl)).status, 401)
    const key = JSON.parse(fs.readFileSync(path.join(directory, 'settings.json'), 'utf8')).forwardKey
    assert.equal((await fetch(statusUrl, { headers: { authorization: 'Bearer ' + key } })).status, 403)
    const session = await fetch(url.origin + '/api/management/session', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ bootstrapToken: url.hash.slice('#login='.length) }) })
    assert.equal(session.status, 200)
    const headers = { cookie: session.headers.get('set-cookie').split(';', 1)[0] }
    const deadline = Date.now() + 30000
    for (;;) {
      const status = await fetch(statusUrl, { headers })
      assert.equal(status.status, 503)
      const { code } = (await status.json()).error
      if (code !== 'LH_STARTING') {
        assert.ok(expectedCodes.includes(code), code)
        break
      }
      assert.ok(Date.now() < deadline, '工坊应从准备中进入暂停状态')
      await delay(100)
    }
    const summary = await fetch(url.origin + '/api/management/summary', { headers })
    assert.equal(summary.status, 200)
    assert.equal((await summary.json()).version, desktopVersion)
    await instance.stop()
    assert.ok(!instance.stderr().includes('PRIVATE_SENTINEL'))
    assert.equal(fs.existsSync(path.join(directory, 'service.lock')), false)
  }
  await check('工坊目录不可用时桌面管理仍可登录，工坊拒绝访问且用户文件保持不变', async () => {
    const directory = fs.mkdtempSync(path.join(scratch, 'studio-blocked-'))
    const file = path.join(directory, 'local-hub')
    fs.writeFileSync(file, 'PRIVATE_SENTINEL')
    await expectStudioPaused(directory, ['LH_STORAGE_UNSAFE', 'LH_STORAGE_FAILED'])
    assert.equal(fs.readFileSync(file, 'utf8'), 'PRIVATE_SENTINEL')
  })
  await check('工坊锁被占用或无法确认归属时保留锁，只暂停工坊，管理页仍可登录', async () => {
    for (const [name, content, code] of [
      ['.manager.guard', '{', 'LH_STORAGE_UNSAFE'],
      ['.manager.lock', '{"pid":', 'LH_STORAGE_UNSAFE'],
      ['.manager.lock', 'null', 'LH_STORAGE_UNSAFE'],
      ['.manager.lock', JSON.stringify({ pid: process.pid, nonce: 'other-owner' }), 'LH_BUSY'],
    ]) {
      const directory = fs.mkdtempSync(path.join(scratch, 'studio-lock-'))
      const studio = path.join(directory, 'local-hub')
      fs.mkdirSync(studio, { mode: 0o700 })
      fs.writeFileSync(path.join(studio, name), content, { mode: 0o600 })
      await expectStudioPaused(directory, [code])
      assert.deepEqual(fs.readdirSync(studio), [name])
      assert.equal(fs.readFileSync(path.join(studio, name), 'utf8'), content)
      if (code === 'LH_BUSY') {
        // The fixture owns this lock. Releasing it must allow Studio to reopen.
        fs.unlinkSync(path.join(studio, name))
        const restarted = launch({ directory })
        const ready = await restarted.ready()
        assert.equal(ready.protocol, 'ofm-desktop-ready/v1')
        const url = new URL(ready.managementUrl)
        const login = await fetch(url.origin + '/api/management/session', { method: 'POST',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ bootstrapToken: url.hash.slice('#login='.length) }) })
        assert.equal(login.status, 200)
        const headers = { cookie: login.headers.get('set-cookie').split(';', 1)[0] }
        const deadline = Date.now() + 60000
        for (;;) {
          const status = await fetch(url.origin + '/api/management/local-hub/capabilities', { headers })
          if (status.status === 200) { await status.json(); break }
          assert.equal(status.status, 503)
          assert.equal((await status.json()).error.code, 'LH_STARTING')
          assert.ok(Date.now() < deadline, '工坊锁释放后应恢复')
          await delay(100)
        }
        assert.equal(JSON.parse(fs.readFileSync(path.join(studio, name), 'utf8')).pid, ready.pid)
        await restarted.stop()
        assert.equal(fs.existsSync(path.join(studio, name)), false)
      }
    }
  })
  if (process.platform === 'win32') {
    await check('Windows 工坊目录带残留显式权限时规范化权限并正常启动，不误报为存储失败', async () => {
      const directory = fs.mkdtempSync(path.join(scratch, 'studio-acl-'))
      const studio = path.join(directory, 'local-hub')
      fs.mkdirSync(studio)
      const sentinel = path.join(studio, 'kept.txt')
      fs.writeFileSync(sentinel, 'keep')
      const icacls = path.join(process.env.SystemRoot, 'System32', 'icacls.exe')
      // A residual explicit ACE left by an installer or an earlier elevated run.
      // This is the exact fixture that used to end in
      // LOCAL_HUB_STORAGE_FAILED / HELPER_STORAGE_UNSAFE (#1326): icacls /grant:r
      // only replaced the grants it named, so the extra ACE survived and then
      // failed the read-back.
      execFileSync(icacls, [studio, '/grant', '*S-1-5-32-544:(OI)(CI)F'], { windowsHide: true })
      const instance = launch({ directory })
      const handshake = await instance.ready()
      assert.equal(handshake.protocol, 'ofm-desktop-ready/v1', [handshake.code, handshake.cause].filter(Boolean).join(': '))
      assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep')
      // Management becomes ready before the background Studio starts.
      const deadline = Date.now() + 30000
      while (!fs.existsSync(path.join(studio, 'state')) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      assert.ok(fs.existsSync(path.join(studio, 'state')))
      // Read the rules by SID: icacls prints localized account names, so a
      // display-name assertion could pass while the ACE survived.
      const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      const aclScript = `$ErrorActionPreference='Stop';$a=[System.IO.Directory]::GetAccessControl($env:OFM_TEST_ACL_DIR);@($a.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])|ForEach-Object{[pscustomobject]@{sid=$_.IdentityReference.Value;type=$_.AccessControlType.ToString();inherited=$_.IsInherited}})|ConvertTo-Json -Depth 5 -Compress`
      const acl = JSON.parse(execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
        Buffer.from(aclScript, 'utf16le').toString('base64')], { env: { ...process.env, OFM_TEST_ACL_DIR: studio }, encoding: 'utf8', windowsHide: true }).replace(/^\uFEFF/, '').trim())
      const named = [...new Set(acl.map(rule => rule.sid))]
      assert.ok(!named.includes('S-1-5-32-544'), `the residual ACE survived: ${JSON.stringify(acl)}`)
      assert.equal(named.length, 2, `expected exactly the current user and SYSTEM: ${JSON.stringify(acl)}`)
      assert.ok(named.includes('S-1-5-18'), `expected SYSTEM among the principals: ${JSON.stringify(acl)}`)
      assert.ok(acl.every(rule => rule.type === 'Allow' && rule.inherited === false),
        `unexpected rules: ${JSON.stringify(acl)}`)
      await instance.stop()
    })
  }
  await check('管理端口监听失败给出阶段和系统码并释放锁', async () => {
    const setup = path.join(scratch, 'port-error.mjs')
    fs.writeFileSync(setup, fs.readFileSync(preload, 'utf8') + `
      import http from 'node:http'
      http.Server.prototype.listen = function () {
        queueMicrotask(() => this.emit('error', Object.assign(new Error('PRIVATE_SENTINEL'), { code: 'EACCES' })))
        return this
      }
    `)
    await expectFailure({ directory: path.join(scratch, 'bind-failure'), setup }, 'PORT_BIND_FAILED', 'EACCES')
  })
  occupied.listen(0, '127.0.0.1'); await once(occupied, 'listening')
  let first, ready
  await check('复制的内置 Node 在空 PATH 和含中文空格的安装路径启动，返回自身 PID 与真实端口', async () => {
    first = launch({ port: occupied.address().port }); ready = await first.ready()
    assert.equal(ready.protocol, 'ofm-desktop-ready/v1')
    assert.equal(ready.pid, first.child.pid)
    assert.notEqual(ready.port, occupied.address().port)
    const url = new URL(ready.managementUrl)
    assert.equal(url.hostname, '127.0.0.1'); assert.equal(Number(url.port), ready.port)
    assert.ok(url.hash.startsWith('#login='))
  })
  await check('一次性登录入口创建会话后可请求管理 API，令牌不写进测试输出', async () => {
    const url = new URL(ready.managementUrl)
    const response = await fetch(`${url.origin}/api/management/session`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bootstrapToken: new URLSearchParams(url.hash.slice(1)).get('login') }) })
    assert.equal(response.status, 200)
    const summary = await fetch(`${url.origin}/api/management/summary`, { headers: { cookie: response.headers.get('set-cookie').split(';')[0] } })
    assert.equal(summary.status, 200)
    assert.equal((await summary.json()).version, desktopVersion)
    const health = await fetch(`${url.origin}/health`)
    assert.equal(health.status, 200)
    assert.equal((await health.json()).version, desktopVersion)
    const duplicate = await fetch(`${url.origin}/api/management/session`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bootstrapToken: new URLSearchParams(url.hash.slice(1)).get('login') }) })
    assert.equal(duplicate.status, 401)
  })
  await check('已有服务的数据锁不被删除，重复启动明确报错并保留原服务', async () => {
    const before = fs.readFileSync(path.join(dataDir, 'service.lock'))
    const second = launch(); const failure = await second.ready()
    assert.equal(failure.code, 'DATA_DIRECTORY_IN_USE')
    assert.equal(failure.cause, 'EEXIST')
    const [code] = await second.exit; assert.equal(code, 1); children.delete(second.child)
    assert.deepEqual(fs.readFileSync(path.join(dataDir, 'service.lock')), before)
    assert.equal((await fetch(`http://127.0.0.1:${ready.port}/health`)).status, 200)
  })
  await check('私有管道关闭服务，清理锁后相同目录可以立即重启', async () => {
    await first.stop(); assert.ok(!fs.existsSync(path.join(dataDir, 'service.lock')))
    const restarted = launch(); assert.equal((await restarted.ready()).protocol, 'ofm-desktop-ready/v1')
    await restarted.stop(); assert.ok(!fs.existsSync(path.join(dataDir, 'service.lock')))
  })
  await check('父进程管道 EOF 和启动前 EOF 均正常退出，不留下锁', async () => {
    const parentClosed = launch(); await parentClosed.ready(); await parentClosed.stop(true)
    const earlyClosed = launch({ endInput: true }); await earlyClosed.stop(true)
    assert.ok(!fs.existsSync(path.join(dataDir, 'service.lock')))
  })
  if (process.platform === 'win32' || process.platform === 'linux') {
    let crashedPid
    const crash = async directory => {
      const instance = launch({ directory })
      assert.equal((await instance.ready()).protocol, 'ofm-desktop-ready/v1')
      const lockFile = path.join(directory, 'service.lock')
      assert.equal(JSON.parse(fs.readFileSync(lockFile)).pid, instance.child.pid)
      instance.child.kill('SIGKILL')
      await instance.exit
      children.delete(instance.child)
      assert.ok(fs.existsSync(lockFile), '强杀应确实遗留锁，不能把正常退出当成恢复测试')
      return instance.child.pid
    }
    await check('强杀服务留下陈旧锁后可直接重启，保留密钥和已有数据', async () => {
      const key = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'))).forwardKey
      const savedData = path.join(dataDir, 'user-sentinel.json')
      fs.writeFileSync(savedData, '{"preserved":true}')
      crashedPid = await crash(dataDir)
      const recovered = launch()
      const recoveredReady = await recovered.ready()
      assert.equal(recoveredReady.protocol, 'ofm-desktop-ready/v1')
      assert.notEqual(recoveredReady.pid, crashedPid)
      assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'service.lock'))).pid, recoveredReady.pid)
      assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'))).forwardKey, key)
      assert.equal(fs.readFileSync(savedData, 'utf8'), '{"preserved":true}')
      assert.equal((await fetch(`http://127.0.0.1:${recoveredReady.port}/health`)).status, 200)
      await recovered.stop()
    })
    await check('四个进程同时恢复同一个陈旧锁，只有一个能启动且其锁不会被误删', async () => {
      const directory = path.join(scratch, 'concurrent-recovery')
      await crash(directory)
      const instances = Array.from({ length: 4 }, () => launch({ directory }))
      const results = await Promise.all(instances.map(instance => instance.ready()))
      const winners = results.flatMap((result, index) => result.protocol === 'ofm-desktop-ready/v1' ? [index] : [])
      assert.equal(winners.length, 1)
      const winner = winners[0]
      for (let index = 0; index < instances.length; index++) {
        if (index === winner) continue
        assert.equal(results[index].code, 'DATA_DIRECTORY_IN_USE')
        const [code] = await instances[index].exit
        assert.equal(code, 1)
        children.delete(instances[index].child)
      }
      assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'service.lock'))).pid, results[winner].pid)
      assert.equal((await fetch(`http://127.0.0.1:${results[winner].port}/health`)).status, 200)
      await instances[winner].stop()
    })
    await check('旧版活进程、无效 PID、损坏内容及未知归属的锁均保留，拒绝后可再次启动', async () => {
      const directory = path.join(scratch, 'unverifiable-lock')
      const lockFile = path.join(directory, 'service.lock')
      fs.mkdirSync(directory)
      for (const owner of [
        { pid: process.pid, product: 'our-free-model-standalone' },
        { pid: 0, product: 'our-free-model-standalone' },
        { pid: -1, product: 'our-free-model-standalone' },
        { pid: String(crashedPid), product: 'our-free-model-standalone' },
        { pid: crashedPid, product: 'another-service' },
        null,
      ]) {
        const original = owner === null ? '{incomplete' : JSON.stringify(owner)
        fs.writeFileSync(lockFile, original)
        const rejected = launch({ directory })
        assert.equal((await rejected.ready()).code, 'DATA_DIRECTORY_IN_USE')
        const [code] = await rejected.exit
        assert.equal(code, 1)
        children.delete(rejected.child)
        assert.equal(fs.readFileSync(lockFile, 'utf8'), original)
      }
      fs.writeFileSync(lockFile, JSON.stringify({ pid: crashedPid, product: 'our-free-model-standalone' }))
      const recovered = launch({ directory })
      assert.equal((await recovered.ready()).protocol, 'ofm-desktop-ready/v1')
      await recovered.stop()
    })
  }
  await check('桌面图标为有效多尺寸 ICO，包含 16 至 256 像素图层', () => {
    const icon = fs.readFileSync(path.join(repositoryRoot, 'packages/desktop/src-tauri/icons/icon.ico'))
    assert.ok(icon.length >= 6, 'ICO 文件过短')
    assert.equal(icon.readUInt16LE(0), 0, 'ICO 保留字段必须为 0')
    assert.equal(icon.readUInt16LE(2), 1, 'ICO 类型必须为图标')
    const count = icon.readUInt16LE(4)
    assert.ok(count > 0, 'ICO 不得为空')
    assert.ok(6 + count * 16 <= icon.length, 'ICO 目录超出文件长度')
    const sizes = []
    for (let index = 0; index < count; index++) {
      const entry = 6 + index * 16
      const width = icon.readUInt8(entry) || 256
      const height = icon.readUInt8(entry + 1) || 256
      const length = icon.readUInt32LE(entry + 8)
      const offset = icon.readUInt32LE(entry + 12)
      assert.equal(width, height, 'ICO 图层必须为正方形')
      assert.ok(length > 0 && offset >= 6 + count * 16 && offset + length <= icon.length,
        `ICO 图层 ${width}x${height} 的数据范围无效`)
      sizes.push(`${width}x${height}`)
    }
    for (const size of ['16x16', '24x24', '32x32', '48x48', '64x64', '128x128', '256x256']) {
      assert.ok(sizes.includes(size), `ICO 缺少 ${size} 图层，实际为 ${sizes.join(', ')}`)
    }
  })
  await check('桌面配置使用明确资源映射，启动不依赖系统 Node；标题栏 API 使用 v2', () => {
    const config = JSON.parse(fs.readFileSync(path.join(repositoryRoot, 'packages/desktop/src-tauri/tauri.conf.json')))
    assert.equal(config.bundle.resources['resources/service/'], 'service/')
    assert.equal(config.bundle.resources['resources/runtime/'], 'runtime/')
    const js = fs.readFileSync(path.join(repositoryRoot, 'packages/desktop/ui/titlebar.js'), 'utf8')
    assert.ok(js.includes('getCurrentWindow'))
    assert.ok(!js.includes('getCurrent()'))
    const css = fs.readFileSync(path.join(repositoryRoot, 'packages/desktop/ui/titlebar.css'), 'utf8')
    assert.ok(!css.startsWith('\uFEFF'), '注入的 CSS 不得带 BOM，否则第一个选择器失效')
    const hooks = fs.readFileSync(path.join(repositoryRoot, 'packages/desktop/src-tauri/install-hooks.nsh'), 'utf8')
    assert.ok(!/taskkill|Delete |FileWrite/.test(hooks))
  })
  await check('桌面宿主与 Rust 壳的启动错误原因闭集严格一致', () => {
    const host = fs.readFileSync(path.join(repositoryRoot, 'packages/desktop/service-host.mjs'), 'utf8')
    const rust = fs.readFileSync(path.join(repositoryRoot, 'packages/desktop/src-tauri/src/service.rs'), 'utf8')
    const hostBlock = host.match(/const causes = new Set\(\[([\s\S]*?)\]\)/)?.[1]
    assert.ok(hostBlock, '未找到 service-host 原因闭集')
    const rustBlock = rust.match(/match cause \{([\s\S]*?)=> \{/)?.[1]
    assert.ok(rustBlock, '未找到 Rust 原因闭集')
    const hostCauses = [...hostBlock.matchAll(/'([^']+)'/g)].map(match => match[1])
    const rustCauses = [...rustBlock.matchAll(/"([^"]+)"/g)].map(match => match[1])
    assert.ok(hostCauses.length > 0 && new Set(hostCauses).size === hostCauses.length, '宿主原因闭集为空或重复')
    assert.ok(rustCauses.length > 0 && new Set(rustCauses).size === rustCauses.length, 'Rust 原因闭集为空或重复')
    assert.deepEqual(new Set(rustCauses), new Set(hostCauses))
    for (const cause of ['EINVAL', 'EXDEV', 'UNKNOWN', 'SETTINGS_WRITE_FAILED']) {
      assert.ok(hostCauses.includes(cause), '原因闭集缺少 ' + cause)
    }
    const guidance = rust.match(/"SERVICE_STORAGE_FAILED"\s*=>\s*"([^"]+)"/)?.[1] ?? ''
    assert.ok(guidance.includes('权限') && guidance.includes('安全软件') && guidance.includes('损坏') && guidance.includes('占用'), guidance)
  })
  console.log(`${checks}/${checks} 桌面回归检查通过`)
} finally {
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue
    const exited = once(child, 'exit').catch(() => {})
    child.kill(); await exited
  }
  if (occupied.listening) await new Promise(resolve => occupied.close(resolve))
  assert.ok(scratch.startsWith(path.resolve(os.tmpdir()) + path.sep))
  fs.rmSync(scratch, { recursive: true, force: true })
}
