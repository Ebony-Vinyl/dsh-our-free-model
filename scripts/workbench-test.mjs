import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import { createWorkbench, prepareClientLaunch, resolveClientExecutable, privateWrite } from '../packages/standalone/workbench.mjs'
import { createWorkbenchLibrary } from '../packages/standalone/library.mjs'
import { createProviderManagement } from '../packages/standalone/providers.mjs'
import { createRuntimeStores } from '../src/core/runtime.js'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-workbench-'))
let checks = 0
const check = async (name, action) => { await action(); checks++; console.log(`ok ${name}`) }
const plan = id => ({
  client: { id, executable: process.execPath, cwd: scratch, mode: 'gateway', model: 'deepseek/model' },
  profileDir: path.join(scratch, id), baseUrl: 'http://127.0.0.1:18900', key: 'private-local-key',
  env: { PATH: process.env.PATH, CODEX_SQLITE_HOME: 'native-session-database', OPENAI_API_KEY: 'inherited-secret', ANTHROPIC_API_KEY: 'old-claude-key',
    CLAUDE_CODE_OAUTH_TOKEN: 'old-oauth', GOOGLE_API_KEY: 'old-google-key', GOOGLE_GENAI_USE_VERTEXAI: 'true' },
})
let stores
try {
  await check('Codex pure API has explicit token and isolated home without native sign-in', () => {
    const prepared = prepareClientLaunch(plan('codex'))
    const config = fs.readFileSync(path.join(prepared.env.CODEX_HOME, 'config.toml'), 'utf8')
    assert.match(config, /requires_openai_auth = false/)
    assert.match(config, /wire_api = "responses"/)
    assert.match(config, /experimental_bearer_token = "private-local-key"/)
    assert.equal(prepared.env.OPENAI_API_KEY, undefined)
    assert.equal(prepared.env.CODEX_SQLITE_HOME, path.join(prepared.env.CODEX_HOME, 'sqlite'))
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(prepared.env.CODEX_HOME, 'auth.json'))), { OPENAI_API_KEY: 'private-local-key' })
    assert.equal(fs.existsSync(path.join(scratch, '.codex')), false)
  })
  await check('Claude launches on gateway with inherited official auth removed', () => {
    const prepared = prepareClientLaunch(plan('claude'))
    assert.equal(prepared.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:18900')
    assert.equal(prepared.env.CLAUDE_CODE_OAUTH_TOKEN, undefined)
    assert.equal(prepared.env.ANTHROPIC_API_KEY, 'private-local-key')
    assert.deepEqual(prepared.args, ['--model', 'deepseek/model'])
    assert.ok(prepared.env.CLAUDE_CONFIG_DIR.startsWith(scratch + path.sep))
  })
  await check('Gemini is configured for API-key mode in its isolated home', () => {
    const prepared = prepareClientLaunch(plan('gemini'))
    assert.equal(prepared.env.GOOGLE_API_KEY, undefined)
    assert.equal(prepared.env.GOOGLE_GENAI_USE_VERTEXAI, undefined)
    assert.equal(prepared.env.GEMINI_API_KEY, 'private-local-key')
    assert.equal(JSON.parse(fs.readFileSync(path.join(prepared.env.GEMINI_CLI_HOME, '.gemini/settings.json'))).security.auth.selectedType, 'gemini-api-key')
  })
  await check('gateway preparation preserves Gemini settings and clears Claude provider selectors', () => {
    const options = plan('gemini')
    const settingsFile = path.join(options.profileDir, '.gemini/settings.json')
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true })
    fs.writeFileSync(settingsFile, JSON.stringify({ ui: { theme: 'custom' }, mcpServers: { local: { command: 'tool' } } }))
    const prepared = prepareClientLaunch({ ...options, env: {
      ...options.env, CLAUDE_CODE_USE_FOUNDRY: '1', ANTHROPIC_FOUNDRY_RESOURCE: 'native-resource',
    } })
    const settings = JSON.parse(fs.readFileSync(settingsFile))
    assert.equal(settings.ui.theme, 'custom')
    assert.ok(settings.mcpServers.local)
    const claude = prepareClientLaunch({ ...plan('claude'), env: {
      ...options.env, CLAUDE_CODE_USE_FOUNDRY: '1', ANTHROPIC_FOUNDRY_RESOURCE: 'native-resource',
    } })
    assert.equal(claude.env.CLAUDE_CODE_USE_FOUNDRY, undefined)
    assert.equal(claude.env.ANTHROPIC_FOUNDRY_RESOURCE, undefined)
  })
  await check('native launch preserves its configuration and creates no profile', () => {
    const options = plan('codex-desktop')
    options.client.mode = 'native'
    const prepared = prepareClientLaunch(options)
    assert.equal(prepared.env.OPENAI_API_KEY, 'inherited-secret')
    assert.equal(fs.existsSync(options.profileDir), false)
  })
  await check('config generation rejects remote gateway and missing models', () => {
    assert.throws(() => prepareClientLaunch({ ...plan('codex'), baseUrl: 'https://example.com' }))
    const options = plan('codex')
    options.client.model = ''
    assert.throws(() => prepareClientLaunch(options), /模型/)
  })
  await check('a CLI executable on PATH is not reported as Codex Desktop', () => {
    const cliOnly = path.join(scratch, 'codex.exe')
    fs.writeFileSync(cliOnly, '')
    const isolated = createWorkbench({
      dataDir: path.join(scratch, 'path-detection'), home: scratch, platform: 'win32',
      env: { PATH: scratch, SystemRoot: process.env.SystemRoot ?? 'C:\\Windows' },
      info: () => ({ baseUrl: 'http://127.0.0.1:18900', enabled: true }), key: () => 'secret',
      modelRows: () => [],
    })
    assert.equal(isolated.clients().find(row => row.id === 'codex').installed, true)
    assert.equal(isolated.clients().find(row => row.id === 'codex-desktop').installed, false)
  })
  await check('npm CLI wrappers resolve package bin metadata without executing a command shell', () => {
    const shimDir = path.join(scratch, 'npm')
    const packageDir = path.join(shimDir, 'node_modules/@google/gemini-cli')
    fs.mkdirSync(path.join(packageDir, 'bundle'), { recursive: true })
    fs.writeFileSync(path.join(shimDir, 'gemini.cmd'), '@echo off')
    fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ bin: { gemini: 'bundle/gemini.js' } }))
    fs.writeFileSync(path.join(packageDir, 'bundle/gemini.js'), '// fixture only')
    const source = { executable: path.join(shimDir, 'gemini.cmd'), args: ['--model', 'literal/%PATH%&model'], env: {}, cwd: scratch }
    const resolved = resolveClientExecutable(source, 'gemini', { platform: 'win32', nodePath: process.execPath })
    assert.equal(resolved.executable, process.execPath)
    assert.deepEqual(resolved.args, [path.join(packageDir, 'bundle/gemini.js'), '--model', 'literal/%PATH%&model'])
    fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ bin: { gemini: '../../../../outside.js' } }))
    assert.throws(() => resolveClientExecutable(source, 'gemini', { platform: 'win32' }), /无法解析/)
  })
  await check('private-write permission failures leave the old destination untouched', () => {
    const destination = path.join(scratch, 'atomic-private.json')
    privateWrite(destination, 'old')
    const chmod = fs.chmodSync
    fs.chmodSync = (file, mode) => {
      if (String(file).startsWith(destination + '.') && String(file).endsWith('.tmp')) throw new Error('permission failure')
      return chmod(file, mode)
    }
    try { assert.throws(() => privateWrite(destination, 'new'), /permission failure/) }
    finally { fs.chmodSync = chmod }
    assert.equal(fs.readFileSync(destination, 'utf8'), 'old')
  })
  const children = []
  const launches = []
  const workbench = createWorkbench({
    dataDir: path.join(scratch, 'state'), home: scratch,
    info: () => ({ baseUrl: 'http://127.0.0.1:18900', enabled: true }), key: () => 'secret',
    modelRows: () => [{ id: 'deepseek/model' }],
    spawnImpl(executable, args, options) {
      const child = new EventEmitter()
      child.pid = 1234
      child.kill = () => { child.emit('exit', 0); return true }
      child.unref = () => {}
      children.push(child)
      launches.push({ executable, args, options })
      queueMicrotask(() => child.emit('spawn'))
      return child
    },
  })
  await check('invalid paths, modes, IDs and arbitrary fields are rejected without writing state', () => {
    for (const patch of [
      { id: 'unknown' }, { id: 'codex', executable: 'relative.exe' },
      { id: 'codex', cwd: 'relative' }, { id: 'codex', model: 'x\nbad' },
      { id: 'codex', args: ['execute-anything'] }, { id: 'codex', mode: 'bad' },
    ]) assert.throws(() => workbench.save(patch))
    assert.equal(fs.existsSync(path.join(scratch, 'state/workbench.json')), false)
  })
  await check('saved client configuration survives recreation', () => {
    workbench.save({ id: 'codex-desktop', executable: process.execPath, cwd: scratch, model: 'deepseek/model' })
    const reloaded = createWorkbench({ dataDir: path.join(scratch, 'state'), info: () => ({}), key: () => '', modelRows: () => [], home: scratch })
    assert.equal(reloaded.clients().find(row => row.id === 'codex-desktop').model, 'deepseek/model')
    assert.equal(reloaded.clients().find(row => row.id === 'codex-desktop').installed, true)
  })
  await check('per-client model list and profiles persist', () => {
    workbench.save({ id: 'codex', executable: process.execPath, cwd: scratch, model: 'deepseek/model', models: ['deepseek/model', 'combo:fast'] })
    const row = workbench.clients().find(item => item.id === 'codex')
    assert.deepEqual(row.models, ['deepseek/model', 'combo:fast'])
    assert.throws(() => workbench.save({ id: 'codex', models: ['bad\nmodel'] }))
    workbench.saveProfile({ name: 'work' })
    workbench.save({ id: 'codex', model: '', models: null })
    assert.equal(workbench.clients().find(item => item.id === 'codex').model, '')
    assert.equal(workbench.clients().find(item => item.id === 'codex').models, null)
    workbench.applyProfile({ name: 'work' })
    assert.equal(workbench.clients().find(item => item.id === 'codex').model, 'deepseek/model')
    assert.deepEqual(workbench.clients().find(item => item.id === 'codex').models, ['deepseek/model', 'combo:fast'])
    const reloaded = createWorkbench({ dataDir: path.join(scratch, 'state'), info: () => ({}), key: () => '', modelRows: () => [], home: scratch })
    assert.equal(reloaded.profiles().work !== undefined, true)
    assert.equal(reloaded.clients().find(item => item.id === 'codex').model, 'deepseek/model')
    assert.throws(() => workbench.applyProfile({ name: 'missing' }), /方案不存在/)
    assert.deepEqual(Object.keys(workbench.removeProfile({ name: 'work' })), [])
  })
  await check('workbench persistence is transactional and profile names cannot pollute prototypes', () => {
    assert.throws(() => workbench.saveProfile({ name: '__proto__' }), /方案名称/)
    assert.throws(() => workbench.saveProfile({ name: 'constructor' }), /方案名称/)
    const file = path.join(scratch, 'state/workbench.json')
    const before = fs.readFileSync(file, 'utf8')
    const previous = workbench.clients().find(item => item.id === 'codex').model
    const chmod = fs.chmodSync
    fs.chmodSync = (target, mode) => {
      if (String(target).startsWith(file + '.') && String(target).endsWith('.tmp')) throw new Error('permission failure')
      return chmod(target, mode)
    }
    try { assert.throws(() => workbench.save({ id: 'codex', model: 'must-not-commit' }), /permission failure/) }
    finally { fs.chmodSync = chmod }
    assert.equal(fs.readFileSync(file, 'utf8'), before)
    assert.equal(workbench.clients().find(item => item.id === 'codex').model, previous)
  })
  await check('restricted clients fail closed when a scoped key is unavailable', async () => {
    let spawned = 0
    const isolated = createWorkbench({
      dataDir: path.join(scratch, 'scope-state'), home: scratch,
      info: () => ({ baseUrl: 'http://127.0.0.1:18900', enabled: true }), key: () => 'global-key',
      clientKey: () => '', modelRows: () => [{ id: 'deepseek/model' }],
      spawnImpl() { spawned += 1; throw new Error('must not spawn') },
    })
    isolated.save({ id: 'codex', executable: process.execPath, cwd: scratch, mode: 'gateway', model: 'deepseek/model', models: ['deepseek/model'] })
    await assert.rejects(() => isolated.launch({ id: 'codex' }), /无法创建受限模型密钥/)
    isolated.save({ id: 'codex', models: [] })
    await assert.rejects(() => isolated.launch({ id: 'codex' }), /没有可用的客户端模型/)
    assert.equal(spawned, 0)
    await isolated.dispose()
  })
  await check('launch owns one process and passes private config without shell interpolation', async () => {
    assert.equal((await workbench.launch({ id: 'codex-desktop' })).ok, true)
    assert.equal(launches[0].options.shell, false)
    assert.equal(launches[0].options.env.CODEX_HOME, path.join(scratch, 'state/clients/codex-desktop'))
    assert.ok(launches[0].args[0].startsWith('--user-data-dir='))
    assert.equal(workbench.clients().find(row => row.id === 'codex-desktop').running, true)
    await assert.rejects(() => workbench.launch({ id: 'codex-desktop' }), /已经启动/)
    workbench.saveProfile({ name: 'running-profile' })
    assert.throws(() => workbench.applyProfile({ name: 'running-profile' }), /先关闭/)
    workbench.removeProfile({ name: 'running-profile' })
    workbench.save({ id: 'codex-desktop', model: 'other' })
    assert.equal(workbench.clients().find(row => row.id === 'codex-desktop').model, 'other')
    assert.throws(() => workbench.save({ id: 'codex-desktop', cwd: scratch }), /先关闭/)
    assert.equal((await workbench.stop({ id: 'codex-desktop' })).ok, true)
    assert.equal(workbench.clients().find(row => row.id === 'codex-desktop').running, false)
    await assert.rejects(() => workbench.stop({ id: 'codex' }), /没有/)
  })
  await check('unavailable model cannot start an installed client', async () => {
    workbench.save({ id: 'codex-desktop', model: 'gone' })
    await assert.rejects(() => workbench.launch({ id: 'codex-desktop' }), /模型当前不可用/)
    assert.equal(launches.length, 1)
  })
  await check('CLI plan runs headlessly in an isolated gateway profile and cleans temporary profiles', async () => {
    const spawned = []
    let lastChild
    const planWorkbench = createWorkbench({
      dataDir: path.join(scratch, 'plan-state'), home: scratch,
      info: () => ({ baseUrl: 'http://127.0.0.1:18900', enabled: true }), key: () => 'private-local-key',
      modelRows: () => [{ id: 'deepseek/model' }, { id: 'deepseek/other' }],
      spawnImpl(executable, args, options) {
        spawned.push({ executable, args, options })
        const child = new EventEmitter()
        child.pid = 4321
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter()
        child.stdout.setEncoding = () => {}; child.stderr.setEncoding = () => {}
        child.stdin = { chunks: [], write(value) { this.chunks.push(String(value)) }, end() {} }
        child.kill = () => { child.killed = true; return true }
        lastChild = child
        queueMicrotask(() => {
          const lastMessage = args.indexOf('--output-last-message')
          if (lastMessage >= 0) {
            fs.mkdirSync(path.dirname(args[lastMessage + 1]), { recursive: true })
            fs.writeFileSync(args[lastMessage + 1], '{"ok":true}')
          } else child.stdout.emit('data', '{"ok":true}')
          child.emit('close', 0)
        })
        return child
      },
    })
    for (const id of ['codex', 'claude', 'gemini']) planWorkbench.save({ id, executable: process.execPath, cwd: scratch, model: 'deepseek/model' })

    const codex = await planWorkbench.plan({ id: 'codex', prompt: 'Plan a release', model: 'deepseek/other' })
    assert.deepEqual(codex, { output: '{"ok":true}', cli: 'Codex CLI', model: 'deepseek/other' })
    const codexSpawn = spawned.at(-1)
    assert.equal(codexSpawn.args[0], 'exec')
    assert.ok(codexSpawn.args.includes('--ephemeral') && codexSpawn.args.includes('--sandbox') && codexSpawn.args.includes('read-only'))
    assert.ok(codexSpawn.args.includes('--output-last-message'))
    assert.equal(codexSpawn.options.shell, false)
    const codexProfile = codexSpawn.options.env.CODEX_HOME
    assert.ok(codexProfile.startsWith(path.join(scratch, 'plan-state', 'plans') + path.sep))
    assert.equal(fs.existsSync(codexProfile), false)

    const claude = await planWorkbench.plan({ id: 'claude', prompt: 'Plan a release' })
    assert.equal(claude.model, 'deepseek/model')
    const claudeSpawn = spawned.at(-1)
    assert.ok(claudeSpawn.args.includes('--bare') && claudeSpawn.args.includes('--no-session-persistence'))
    assert.equal(claudeSpawn.args[claudeSpawn.args.indexOf('--tools') + 1], '')
    assert.equal(claudeSpawn.options.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:18900')
    assert.equal(fs.existsSync(claudeSpawn.options.env.CLAUDE_CONFIG_DIR), false)

    const longPrompt = 'x'.repeat(30_000)
    await planWorkbench.plan({ id: 'gemini', prompt: longPrompt, model: 'deepseek/model' })
    const geminiSpawn = spawned.at(-1)
    assert.ok(geminiSpawn.args.includes('-p'))
    assert.equal(lastChild.stdin.chunks.join(''), longPrompt)
    assert.equal(fs.existsSync(geminiSpawn.options.env.GEMINI_CLI_HOME), false)

    await assert.rejects(() => planWorkbench.plan({ id: 'codex', prompt: 'Plan', model: 'missing/model' }), /模型当前不可用/)

    const controller = new AbortController()
    let abortedChild
    const abortWorkbench = createWorkbench({
      dataDir: path.join(scratch, 'plan-abort'), home: scratch,
      info: () => ({ baseUrl: 'http://127.0.0.1:18900', enabled: true }), key: () => 'private-local-key',
      modelRows: () => [{ id: 'deepseek/model' }],
      spawnImpl() {
        const child = new EventEmitter()
        abortedChild = child
        child.kill = () => {
          child.killed = true
          if (!child.closed) {
            child.closed = true
            queueMicrotask(() => child.emit('close', null, 'SIGTERM'))
          }
          return true
        }
        queueMicrotask(() => controller.abort())
        return child
      },
    })
    abortWorkbench.save({ id: 'codex', executable: process.execPath, cwd: scratch, model: 'deepseek/model' })
    await assert.rejects(() => abortWorkbench.plan({ id: 'codex', prompt: 'Plan', model: 'deepseek/model', signal: controller.signal }), /已取消/)
    assert.equal(abortedChild.killed, true)
    assert.deepEqual(fs.readdirSync(path.join(scratch, 'plan-abort', 'plans')), [])
  })
  await check('dispose waits for active plans, terminates children and sweeps stale profiles', async () => {
    const dataDir = path.join(scratch, 'plan-dispose')
    const plansRoot = path.join(dataDir, 'plans')
    const stale = path.join(plansRoot, '00000000-0000-4000-8000-000000000000')
    fs.mkdirSync(stale, { recursive: true })
    fs.writeFileSync(path.join(stale, 'auth.json'), 'stale')
    const sentinel = path.join(plansRoot, 'keep.txt')
    fs.writeFileSync(sentinel, 'keep')
    let child
    let profileDir = ''
    const planWorkbench = createWorkbench({
      dataDir, home: scratch,
      info: () => ({ baseUrl: 'http://127.0.0.1:18900', enabled: true }), key: () => 'private-local-key',
      modelRows: () => [{ id: 'deepseek/model' }],
      spawnImpl(executable, args, options) {
        profileDir = options.env.CODEX_HOME
        child = new EventEmitter()
        child.pid = 2468
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter()
        child.stdout.setEncoding = () => {}; child.stderr.setEncoding = () => {}
        child.stdin = { write() {}, end() {} }
        child.kill = () => {
          child.killed = true
          if (!child.closed) {
            child.closed = true
            setTimeout(() => child.emit('close', null, 'SIGTERM'), 25)
          }
          return true
        }
        return child
      },
    })
    assert.equal(fs.existsSync(stale), false)
    assert.equal(fs.existsSync(sentinel), true)
    planWorkbench.save({ id: 'codex', executable: process.execPath, cwd: scratch, model: 'deepseek/model' })
    const pending = planWorkbench.plan({ id: 'codex', prompt: 'Plan during shutdown', model: 'deepseek/model' })
    const rejected = assert.rejects(pending, /工作台正在停止/)
    assert.ok(profileDir && fs.existsSync(profileDir))
    await planWorkbench.dispose()
    await rejected
    assert.equal(child.closed, true)
    assert.equal(fs.existsSync(profileDir), false)
    assert.deepEqual(fs.readdirSync(plansRoot), ['keep.txt'])
  })
  await check('oversized plan output files fall back to bounded stdout', async () => {
    let outputFile
    const planWorkbench = createWorkbench({
      dataDir: path.join(scratch, 'plan-output-boundary'), home: scratch,
      info: () => ({ baseUrl: 'http://127.0.0.1:18900', enabled: true }), key: () => 'private-local-key',
      modelRows: () => [{ id: 'deepseek/model' }],
      spawnImpl(executable, args) {
        const child = new EventEmitter()
        child.pid = 3579
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter()
        child.stdout.setEncoding = () => {}; child.stderr.setEncoding = () => {}
        child.stdin = { write() {}, end() {} }
        child.kill = () => true
        outputFile = args[args.indexOf('--output-last-message') + 1]
        queueMicrotask(() => {
          fs.writeFileSync(outputFile, 'x'.repeat(2 * 1024 * 1024 + 1))
          child.stdout.emit('data', '{"fallback":true}')
          child.emit('close', 0)
        })
        return child
      },
    })
    planWorkbench.save({ id: 'codex', executable: process.execPath, cwd: scratch, model: 'deepseek/model' })
    const result = await planWorkbench.plan({ id: 'codex', prompt: 'Plan output boundary', model: 'deepseek/model' })
    assert.equal(result.output, '{"fallback":true}')
    assert.equal(fs.existsSync(path.dirname(outputFile)), false)
  })
  if (process.platform === 'win32') {
    await check('Windows plan disposal terminates the spawned process tree and removes its profile', async () => {
      const shimDir = path.join(scratch, 'windows-tree-shim')
      const packageRoot = path.join(shimDir, 'node_modules/@openai/codex')
      const pidFile = path.join(scratch, 'windows-tree-pids.json')
      fs.mkdirSync(packageRoot, { recursive: true })
      fs.writeFileSync(path.join(shimDir, 'codex.cmd'), '@echo off\r\n')
      fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ bin: { codex: 'cli.cjs' } }))
      fs.writeFileSync(path.join(packageRoot, 'cli.cjs'), `
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true })
fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ pid: process.pid, childPid: grandchild.pid }))
setInterval(() => {}, 30000)
`)
      const dataDir = path.join(scratch, 'windows-tree-state')
      const plansRoot = path.join(dataDir, 'plans')
      const planWorkbench = createWorkbench({
        dataDir, home: scratch,
        info: () => ({ baseUrl: 'http://127.0.0.1:18900', enabled: true }), key: () => 'private-local-key',
        modelRows: () => [{ id: 'deepseek/model' }],
      })
      planWorkbench.save({ id: 'codex', executable: path.join(shimDir, 'codex.cmd'), cwd: scratch, model: 'deepseek/model' })
      let pids = []
      const waitFor = async (predicate, timeoutMs = 5000) => {
        const deadline = Date.now() + timeoutMs
        while (Date.now() < deadline) {
          if (predicate()) return true
          await new Promise(resolve => setTimeout(resolve, 25))
        }
        return predicate()
      }
      const alive = pid => {
        try { process.kill(pid, 0); return true } catch { return false }
      }
      try {
        const pending = planWorkbench.plan({ id: 'codex', prompt: 'Windows tree plan', model: 'deepseek/model' })
        const outcome = pending.then(() => null, failure => failure)
        assert.equal(await waitFor(() => fs.existsSync(pidFile)), true, 'fake CLI did not start')
        pids = Object.values(JSON.parse(fs.readFileSync(pidFile, 'utf8')))
        assert.equal(pids.every(pid => Number.isInteger(pid) && alive(pid)), true)
        await Promise.race([
          planWorkbench.dispose(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('dispose timed out')), 8000)),
        ])
        const failure = await outcome
        assert.match(String(failure?.message), /工作台正在停止/)
        assert.equal(await waitFor(() => pids.every(pid => !alive(pid)), 3000), true, 'process tree survived dispose')
        assert.equal(fs.existsSync(plansRoot) ? fs.readdirSync(plansRoot).length : 0, 0)
      } finally {
        await planWorkbench.dispose().catch(() => {})
        for (const pid of pids) {
          try { execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10000 }) } catch {}
        }
      }
    })
  }
  await check('POSIX plan disposal signals the owned process group', async () => {
    let child
    let spawnOptions
    const signals = []
    const planWorkbench = createWorkbench({
      dataDir: path.join(scratch, 'posix-plan-group'), home: scratch, platform: 'linux',
      info: () => ({ baseUrl: 'http://127.0.0.1:18900', enabled: true }), key: () => 'private-local-key',
      modelRows: () => [{ id: 'deepseek/model' }],
      killProcess(pid, signal) {
        signals.push([pid, signal])
        if (signal === 'SIGTERM') queueMicrotask(() => child.emit('close', null, 'SIGTERM'))
      },
      spawnImpl(_executable, _args, options) {
        spawnOptions = options
        child = new EventEmitter()
        child.pid = 54321
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter()
        child.stdout.setEncoding = () => {}; child.stderr.setEncoding = () => {}
        child.stdin = { write() {}, end() {} }
        child.kill = () => { throw new Error('POSIX plan cleanup must signal the process group') }
        return child
      },
    })
    planWorkbench.save({ id: 'codex', executable: process.execPath, cwd: scratch, model: 'deepseek/model' })
    const pending = planWorkbench.plan({ id: 'codex', prompt: 'POSIX process group', model: 'deepseek/model' })
    const outcome = pending.then(() => null, failure => failure)
    await planWorkbench.dispose()
    const failure = await outcome
    assert.match(String(failure?.message), /工作台正在停止/)
    assert.equal(spawnOptions.detached, true)
    assert.deepEqual(signals, [[-54321, 'SIGTERM']])
  })
  await check('dispose during pending spawn terminates the child and waits for launch settlement', async () => {
    let child
    const clientManager = createWorkbench({
      dataDir: path.join(scratch, 'launch-dispose-race'), home: scratch,
      info: () => ({ baseUrl: 'http://127.0.0.1:18900', enabled: true }), key: () => 'private-local-key',
      modelRows: () => [{ id: 'deepseek/model' }],
      spawnImpl() {
        child = new EventEmitter()
        child.pid = 65432
        child.kill = () => {
          child.killed = true
          queueMicrotask(() => child.emit('exit', 0))
          return true
        }
        return child
      },
    })
    clientManager.save({ id: 'codex-desktop', executable: process.execPath, cwd: scratch, model: 'deepseek/model' })
    const pending = clientManager.launch({ id: 'codex-desktop' })
    const outcome = pending.then(() => null, failure => failure)
    const disposing = clientManager.dispose()
    child.emit('spawn')
    await disposing
    const failure = await outcome
    assert.match(String(failure?.message), /工作台正在停止/)
    assert.equal(child.killed, true)
    assert.equal(clientManager.clients().find(row => row.id === 'codex-desktop').running, false)
    assert.equal(clientManager.clients().find(row => row.id === 'codex-desktop').launching, false)
  })
  await check('library rejects resource planning while a client is launching', () => {
    const client = {
      id: 'codex', installed: true, mode: 'gateway', model: 'deepseek/model', cwd: scratch,
      executable: process.execPath, running: false, launching: true,
    }
    const library = createWorkbenchLibrary({
      dataDir: path.join(scratch, 'library-launching'),
      workbench: { clients: () => [client] },
    })
    assert.throws(
      () => library.planAgentResources({ clientId: 'codex', resources: [{ kind: 'mcp', name: 'ofm-workflows', content: '{}' }] }),
      failure => failure.statusCode === 409,
    )
  })
  await check('interactive ownership tracks the terminal handle and awaits Stop and disposal', async () => {
    let running = true, stops = 0
    const terminalPlans = []
    const clientManager = createWorkbench({
      dataDir: path.join(scratch, 'terminal-state'), home: scratch, env: { PATH: '' },
      info: () => ({ baseUrl: 'http://127.0.0.1:18900', enabled: true }), key: () => 'local-key',
      modelRows: () => [{ id: 'deepseek/model' }],
      terminalLaunch: async (plan, options) => {
        terminalPlans.push({ plan, options })
        running = true
        return {
          pid: 7654, isRunning: async () => running,
          stop: async () => { stops++; running = false },
          dispose: async () => { stops++; running = false },
        }
      },
    })
    clientManager.save({ id: 'codex', executable: process.execPath, cwd: scratch, model: 'deepseek/model' })
    assert.equal((await clientManager.launch({ id: 'codex' })).pid, 7654)
    assert.equal(clientManager.clients().find(row => row.id === 'codex').running, true)
    assert.equal(terminalPlans[0].plan.env.CODEX_HOME, path.join(scratch, 'terminal-state/clients/codex'))
    await clientManager.stop({ id: 'codex' })
    assert.equal(stops, 1)
    assert.equal(clientManager.clients().find(row => row.id === 'codex').running, false)
    await clientManager.launch({ id: 'codex' })
    await clientManager.dispose()
    assert.equal(stops, 2)
    await assert.rejects(() => clientManager.launch({ id: 'codex' }), /工作台正在停止/)
  })
  stores = createRuntimeStores({ dataDir: path.join(scratch, 'providers') })
  let syncs = 0
  const providers = createProviderManagement({
    stores, runtime: { syncAggregateCatalog: () => { syncs++ } },
    persist: patch => { stores.settings.update(patch); stores.settings.flush() },
  })
  await check('full provider directory appears before any connection', () => {
    assert.ok(providers.list().registry.length >= 70)
    assert.deepEqual(providers.list().configured, {})
  })
  await check('provider save keeps secrets private and supports model overrides', () => {
    providers.save({ providerId: 'openai_api', apiKey: 'sk-private-test-1234', models: ['custom/model', 'custom/model'] })
    const view = providers.list()
    assert.equal(view.configured.openai_api.hasKey, true)
    assert.equal(view.configured.openai_api.keyHint, '…1234')
    assert.deepEqual(view.configured.openai_api.models, ['custom/model'])
    assert.equal(JSON.stringify(view).includes('sk-private-test'), false)
    const proxy = 'socks5h://user:fixture-private@127.0.0.1:1080'
    const changed = providers.save({ providerId: 'openai_api', proxy })
    assert.equal(changed.configured.openai_api.proxyHint, 'socks5h://127.0.0.1:1080')
    assert.equal(JSON.stringify(providers.list()).includes('fixture-private'), false)
    providers.save({ providerId: 'openai_api', enabled: false })
    assert.equal(providers.list().configured.openai_api.hasProxy, true)
    for (const invalid of [false, 'socks5:bad', 'http://broken%zz:pass@localhost', 'http://test/' + 'x'.repeat(512)]) {
      assert.throws(() => providers.save({ providerId: 'openai_api', proxy: invalid }), { statusCode: 400 })
    }
    assert.equal(providers.list().configured.openai_api.hasProxy, true)
    providers.save({ providerId: 'openai_api', proxy: '' })
    assert.equal(providers.list().configured.openai_api.hasProxy, false)
    assert.equal(stores.settings.get().aggregate.providers.openai_api.apiKey, 'sk-private-test-1234')
    assert.equal(providers.list().configured.openai_api.enabled, false)
  })
  await check('provider URLs and fields validate and explicit key clear removes credential', () => {
    for (const patch of [
      { providerId: 'unknown' }, { providerId: 'openai_api', apiKey: 'bad\nkey' },
      { providerId: 'openai_api', baseUrl: 'file:///secret' }, { providerId: 'openai_api', baseUrl: 'https://key@host.test' },
      { providerId: 'openai_api', baseUrl: 'https://host.test/?key=secret' }, { providerId: 'openai_api', models: [''] },
      { providerId: 'openai_api', arbitrary: true },
    ]) assert.throws(() => providers.save(patch))
    providers.save({ providerId: 'openai_api', apiKey: '' })
    assert.equal(providers.list().configured.openai_api.hasKey, false)
    providers.remove({ providerId: 'openai_api' })
    assert.deepEqual(providers.list().configured, {})
    assert.ok(syncs >= 4)
  })
} finally {
  stores?.dispose()
  assert.ok(fs.realpathSync(scratch).startsWith(fs.realpathSync(os.tmpdir()) + path.sep))
  fs.rmSync(scratch, { recursive: true, force: true })
}
console.log(`workbench: ${checks} checks passed`)
