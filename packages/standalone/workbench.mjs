import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { launchClientTerminal } from './client-terminal.mjs'
import { restrictPermissions } from '../../src/open-external.js'
import { removeSync } from '../../src/safe-remove.mjs'
import { WORKBENCH_CLIENTS as CLIENTS } from '../../src/plugins.js'
import { MAX_GATEWAY_KEY_MODELS } from '../../src/gateway-keys.js'
import { createAdapterRuntime } from './agent-adapters/runtime.mjs'

const EN = {
  '请选择要使用的模型': 'Select a model to use',
  '客户端只能连接本机网关': 'Clients can only connect to the local gateway',
  '此客户端需要 EXE 或受支持的 npm 启动器': 'This client requires an EXE or a supported npm launcher',
  '无法解析 npm 启动器，请选择对应客户端的可执行文件': "Could not resolve the npm launcher; choose the client's executable file",
  '未知客户端': 'Unknown client',
  '客户端设置无效': 'Invalid client settings',
  '请先关闭此客户端再修改配置': 'Close this client before changing its settings',
  '不支持的客户端设置': 'Unsupported client setting',
  '请选择有效的启动模式': 'Choose a valid launch mode',
  '此管理器使用自身配置启动': 'This manager launches with its own configuration',
  '可执行文件不存在，请填写绝对路径': 'The executable does not exist; enter an absolute path',
  '请选择 EXE 或命令启动器': 'Choose an EXE or command launcher',
  '工作目录不存在，请填写绝对路径': 'The working directory does not exist; enter an absolute path',
  '客户端配置批次无效': 'Invalid client settings batch',
  '客户端模型清单无效': 'Invalid client model list',
  '客户端模型清单过大': 'The client model list is too large',
  '客户端模型清单包含网关不接受的字面': 'The client model list contains an id the gateway cannot scope',
  '请先关闭此客户端再应用方案': 'Close the client before applying a profile',
  '没有可用的客户端模型': 'No models are allowed for this client',
  '无法创建受限模型密钥': 'Could not create a scoped model key',
  '请输入方案名称': 'Enter a profile name',
  '请输入有效的方案名称': 'Enter a valid profile name',
  '方案不存在': 'Profile not found',
  '所选模型不在该客户端已接入的模型清单中': 'The selected model is not in this client model list',
  '工作台正在停止': 'The workbench is stopping',
  '客户端已经启动': 'The client is already running',
  '尚未找到客户端，请先安装或设置可执行文件路径': 'Client not found; install it or set the executable path first',
  '工作目录不存在': 'The working directory does not exist',
  '本地推理服务已暂停': 'The local inference service is paused',
  '所选模型当前不可用，请重新选择': 'The selected model is unavailable; choose another',
  '启动失败，请检查客户端路径与安装状态': 'Launch failed; check the client path and installation',
  '该客户端没有由本工作台启动的进程': 'This client has no process launched by this workbench',
  '无法停止客户端，请检查进程状态': 'Unable to stop the client; check the process state',
  '客户端配置文件无效': 'Invalid client configuration file',
}
const error = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode, en: EN[message] })
const regular = file => { try { return fs.statSync(file).isFile() } catch { return false } }
const directory = file => { try { return fs.statSync(file).isDirectory() } catch { return false } }
const runFile = promisify(execFile)
let packagedCodex = { at: 0, executable: '' }
const CLI_PLAN_OUTPUT_LIMIT = 2 * 1024 * 1024
const CLI_PLAN_TIMEOUT_MS = 240000
const CLI_PLAN_STOP_GRACE_MS = 700
const CLI_PLAN_KILL_GRACE_MS = 3000
const PLAN_DIRECTORY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function sweepPlanProfiles(root) {
  let entries
  try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    if (!entry.isDirectory() || !PLAN_DIRECTORY_RE.test(entry.name)) continue
    try { removeSync(path.join(root, entry.name), { recursive: true, force: true }) } catch {}
  }
}

function trackChildExit(child) {
  let exited = child?.exitCode != null || child?.signalCode != null
  const waiters = new Set()
  const done = () => {
    if (exited) return
    exited = true
    for (const notify of waiters) notify(true)
    waiters.clear()
  }
  if (!exited && typeof child?.once === 'function') {
    child.once('close', done)
    child.once('exit', done)
    child.once('error', done)
  }
  return {
    get exited() { return exited },
    done,
    wait(ms) {
      if (exited) return Promise.resolve(true)
      return new Promise(resolve => {
        let timer
        const notify = value => {
          waiters.delete(notify)
          if (timer) clearTimeout(timer)
          resolve(value)
        }
        waiters.add(notify)
        timer = setTimeout(() => notify(false), ms)
        timer.unref?.()
      })
    },
  }
}

function readPlanOutput(file, profileDir) {
  if (!file) return ''
  try {
    const candidate = path.resolve(file)
    const root = fs.realpathSync(profileDir)
    const entry = fs.lstatSync(candidate)
    if (!entry.isFile() || entry.isSymbolicLink() || entry.size > CLI_PLAN_OUTPUT_LIMIT) return ''
    const resolved = fs.realpathSync(candidate)
    const relative = path.relative(root, resolved)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return ''
    return fs.readFileSync(resolved, 'utf8')
  } catch {
    return ''
  }
}

function cliPlanInvocation(id, prompt, profileDir) {
  if (id === 'codex') {
    return {
      args: ['exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', '--color', 'never',
        '--output-last-message', path.join(profileDir, 'last-message.txt'), '-'],
      stdin: prompt,
      outputFile: path.join(profileDir, 'last-message.txt'),
    }
  }
  if (id === 'claude') {
    return {
      args: ['-p', '--bare', '--no-session-persistence', '--tools', ''],
      stdin: prompt,
    }
  }
  if (id === 'gemini') {
    if (prompt.length <= 28000) return { args: ['-p', prompt], stdin: null }
    return {
      args: ['-p', 'Read the complete planning request from stdin and return only the requested JSON plan.'],
      stdin: prompt,
    }
  }
  return null
}

function packagedCodexExecutable(env) {
  if (Date.now() - packagedCodex.at < 60_000) return packagedCodex.executable
  let executable = ''
  try {
    const powershell = path.win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const locations = JSON.parse(execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      "@(Get-AppxPackage -Name 'OpenAI.Codex'; Get-AppxPackage -Name 'OpenAI.ChatGPT-Desktop') | Select-Object -ExpandProperty InstallLocation | ConvertTo-Json -Compress",
    ], { encoding: 'utf8', windowsHide: true, timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] }))
    const roots = Array.isArray(locations) ? locations : [locations]
    executable = roots.filter(root => typeof root === 'string').flatMap(root =>
      ['app/ChatGPT.exe', 'app/Codex.exe', 'ChatGPT.exe', 'Codex.exe'].map(name => path.join(root, name))).find(regular) ?? ''
  } catch { /* Packaged app detection is optional; explicit paths still work. */ }
  packagedCodex = { at: Date.now(), executable }
  return executable
}

export function privateWrite(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${crypto.randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, value, { mode: 0o600, flag: 'wx' })
    // Apply the final mode to the temporary inode before replacement. If the
    // permission operation fails, the old file remains untouched. chmodSync is
    // the POSIX path (and the seam the tests inject failures through);
    // restrictPermissions is what makes the promise hold on Windows.
    fs.chmodSync(temporary, 0o600)
    restrictPermissions(temporary)
    fs.renameSync(temporary, file)
  } finally {
    try { fs.unlinkSync(temporary) } catch (failure) { if (failure.code !== 'ENOENT') throw failure }
  }
}

function findExecutable(client, env, platform, home) {
  const suffixes = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  const paths = String(env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean)
  // A desktop row must resolve to an application bundle/package. PATH is only
  // searched for CLI rows; otherwise codex.exe can masquerade as Codex Desktop.
  const candidates = client.kind === 'desktop'
    ? []
    : paths.flatMap(root => suffixes.map(suffix => path.join(root.replace(/^"|"$/g, ''), client.command + suffix)))
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local')
    const programs = path.join(local, 'Programs')
    if (client.id === 'codex-desktop') {
      candidates.unshift(path.join(programs, 'Codex', 'Codex.exe'), path.join(local, 'Codex', 'Codex.exe'),
        path.join(programs, 'ChatGPT', 'ChatGPT.exe'), path.join(local, 'OpenAI', 'Codex', 'Codex.exe'))
      if (process.platform === 'win32' && env === process.env) candidates.unshift(packagedCodexExecutable(env))
    }
    if (client.kind === 'cli') candidates.push(path.join(env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'npm', `${client.command}.cmd`))
  } else if (platform === 'darwin' && client.kind === 'desktop') {
    const app = client.id === 'codex-desktop' ? 'Codex' : client.command
    for (const root of ['/Applications', path.join(home, 'Applications')]) {
      for (const binary of [app, client.command]) candidates.unshift(path.join(root, `${app}.app`, 'Contents', 'MacOS', binary))
    }
  }
  return candidates.find(regular) ?? ''
}

/** Every API launch gets its own configuration and never edits native sign-ins. */
export function prepareClientLaunch({ client, profileDir, baseUrl, key, env = process.env }) {
  const launchEnv = { ...env }
  const args = []
  if (client.mode === 'native' || client.nativeOnly) return { executable: client.executable, args, env: launchEnv, cwd: client.cwd }
  if (!client.model) throw error('请选择要使用的模型')
  const base = new URL(baseUrl)
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)) throw error('客户端只能连接本机网关')
  const endpoint = base.origin
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  if (client.id === 'codex' || client.id === 'codex-desktop') {
    for (const name of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID']) delete launchEnv[name]
    launchEnv.CODEX_HOME = profileDir
    launchEnv.CODEX_SQLITE_HOME = path.join(profileDir, 'sqlite')
    const config = [
      `model = ${JSON.stringify(client.model)}`,
      'model_provider = "eac_router"',
      '',
      '[model_providers.eac_router]',
      'name = "EAC router"',
      `base_url = ${JSON.stringify(`${endpoint}/v1`)}`,
      'wire_api = "responses"',
      'requires_openai_auth = false',
      `experimental_bearer_token = ${JSON.stringify(key)}`,
      '',
    ].join('\n')
    privateWrite(path.join(profileDir, 'config.toml'), config)
    privateWrite(path.join(profileDir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: key }) + '\n')
    if (client.id === 'codex-desktop') args.push(`--user-data-dir=${path.join(profileDir, 'app')}`)
  } else if (client.id === 'claude') {
    for (const name of [
      'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_OAUTH_TOKEN',
      'ANTHROPIC_FOUNDRY_BASE_URL', 'ANTHROPIC_FOUNDRY_RESOURCE', 'ANTHROPIC_FOUNDRY_API_KEY',
      'ANTHROPIC_VERTEX_PROJECT_ID', 'CLOUD_ML_REGION', 'AWS_BEDROCK_REGION',
    ]) delete launchEnv[name]
    Object.assign(launchEnv, {
      CLAUDE_CONFIG_DIR: profileDir, ANTHROPIC_BASE_URL: endpoint,
      ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_API_KEY: key, ANTHROPIC_MODEL: client.model,
    })
    privateWrite(path.join(profileDir, 'settings.json'), JSON.stringify({
      env: { ANTHROPIC_BASE_URL: endpoint, ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_MODEL: client.model },
    }, null, 2) + '\n')
    const stateFile = path.join(profileDir, '.claude.json')
    const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {}
    privateWrite(stateFile, JSON.stringify({ ...state, hasCompletedOnboarding: true }) + '\n')
    args.push('--model', client.model)
  } else if (client.id === 'gemini') {
    for (const name of ['GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_GENAI_USE_VERTEXAI', 'GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'GEMINI_MODEL']) delete launchEnv[name]
    Object.assign(launchEnv, {
      GEMINI_CLI_HOME: profileDir, GEMINI_API_KEY: key, GOOGLE_GEMINI_BASE_URL: endpoint, GEMINI_MODEL: client.model,
    })
    const geminiSettingsFile = path.join(profileDir, '.gemini', 'settings.json')
    let existingGeminiSettings = {}
    if (fs.existsSync(geminiSettingsFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(geminiSettingsFile, 'utf8'))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) existingGeminiSettings = parsed
      } catch { /* Regenerate only when the managed file is malformed. */ }
    }
    privateWrite(geminiSettingsFile, JSON.stringify({
      ...existingGeminiSettings,
      security: { ...(existingGeminiSettings.security ?? {}), auth: { ...(existingGeminiSettings.security?.auth ?? {}), selectedType: 'gemini-api-key' } },
      model: { ...(existingGeminiSettings.model ?? {}), name: client.model },
      modelConfigs: {
        ...(existingGeminiSettings.modelConfigs ?? {}),
        customAliases: {
          ...(existingGeminiSettings.modelConfigs?.customAliases ?? {}),
          base: { ...(existingGeminiSettings.modelConfigs?.customAliases?.base ?? {}), modelConfig: { generateContentConfig: { temperature: 0 } } },
          'chat-base': { ...(existingGeminiSettings.modelConfigs?.customAliases?.['chat-base'] ?? {}), modelConfig: { generateContentConfig: { temperature: 1, thinkingConfig: { includeThoughts: true } } } },
        },
      },
    }, null, 2) + '\n')
    args.push('--model', client.model)
  }
  return { executable: client.executable, args, env: launchEnv, cwd: client.cwd }
}

export function resolveClientExecutable(plan, id, { platform = process.platform, nodePath = process.execPath } = {}) {
  if (platform !== 'win32' || /\.exe$/i.test(plan.executable)) return plan
  const packageName = { codex: '@openai/codex', claude: '@anthropic-ai/claude-code', gemini: '@google/gemini-cli' }[id]
  if (!packageName || !/\.(cmd|bat)$/i.test(plan.executable)) throw error('此客户端需要 EXE 或受支持的 npm 启动器')
  const shimDirectory = path.dirname(plan.executable)
  for (const packageRoot of [path.join(shimDirectory, 'node_modules', packageName), path.resolve(shimDirectory, '..', packageName)]) {
    const manifest = path.join(packageRoot, 'package.json')
    if (!regular(manifest)) continue
    let pkg
    try { pkg = JSON.parse(fs.readFileSync(manifest, 'utf8')) } catch { continue }
    const target = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.[id]
    if (typeof target !== 'string' || path.isAbsolute(target)) continue
    const file = path.resolve(packageRoot, target)
    const relative = path.relative(packageRoot, file)
    if (relative.startsWith('..') || path.isAbsolute(relative) || !regular(file)) continue
    const canonical = fs.realpathSync(file)
    const canonicalRoot = fs.realpathSync(packageRoot)
    const resolved = path.relative(canonicalRoot, canonical)
    if (resolved.startsWith('..') || path.isAbsolute(resolved)) continue
    if (/\.exe$/i.test(file)) return { ...plan, executable: file }
    if (/\.(?:js|mjs|cjs)$/i.test(file)) return { ...plan, executable: nodePath, args: [file, ...plan.args] }
  }
  throw error('无法解析 npm 启动器，请选择对应客户端的可执行文件', 409)
}

export function createWorkbench({ dataDir, info, modelRows, key, clientKey = null, home = os.homedir(), env = process.env, platform = process.platform, spawnImpl = spawn, terminalLaunch = launchClientTerminal, killProcess = null }) {
  const file = path.join(dataDir, 'workbench.json')
  const plansRoot = path.join(dataDir, 'plans')
  let settings = {}
  let profiles = Object.create(null)
  if (fs.existsSync(file)) {
    settings = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('客户端配置文件无效')
    if (settings._profiles && typeof settings._profiles === 'object' && !Array.isArray(settings._profiles)) {
      profiles = Object.assign(Object.create(null), settings._profiles)
    }
    delete settings._profiles
  }
  const persist = (nextSettings = settings, nextProfiles = profiles) => privateWrite(file, JSON.stringify({
    ...nextSettings,
    ...(Object.keys(nextProfiles).length > 0 ? { _profiles: nextProfiles } : {}),
  }, null, 2) + '\n')
  sweepPlanProfiles(plansRoot)
  const owned = new Map()
  const launching = new Set()
  const history = new Map()
  const terminalChecks = new Map()
  const launchControllers = new Map()
  const launchTasks = new Set()
  const planTasks = new Set()
  let disposed = false
  let library
  const definition = id => CLIENTS.find(client => client.id === id)
  const adapters = createAdapterRuntime({
    dataDir, home, env, platform,
    gateway: () => ({ baseUrl: String(info().baseUrl ?? ''), key: key() }),
  })
  const adapterDefinition = id => adapters.list().find(row => row.id === id)
  const ADAPTER_PREFIX = 'adapter:'
  const adapterIdOf = id => typeof id === 'string' && id.startsWith(ADAPTER_PREFIX) ? id.slice(ADAPTER_PREFIX.length) : id
  const clientFor = id => {
    if (typeof id === 'string' && id.startsWith(ADAPTER_PREFIX)) {
      const adapter = adapterDefinition(adapterIdOf(id))
      if (!adapter) throw error('未知客户端')
      return {
        id, name: adapter.name, kind: 'adapter', adapter: true,
        installed: adapter.detected, connected: adapter.connected,
        config: adapter.config ?? '',
        model: settings[id]?.model ?? adapter.model ?? '', cwd: '', executable: '',
        mode: 'native', running: false, launching: false,
      }
    }
    const source = definition(id)
    if (!source) {
      const adapter = adapterDefinition(id)
      if (!adapter) throw error('未知客户端')
      return {
        id, name: adapter.name, kind: 'adapter', adapter: true,
        installed: adapter.detected, connected: adapter.connected,
        config: adapter.config ?? '',
        model: settings[id]?.model ?? adapter.model ?? '', cwd: '', executable: '',
        mode: 'native', running: false, launching: false,
      }
    }
    const configured = settings[id] ?? {}
    const executable = configured.executable || findExecutable(source, env, platform, home)
    return {
      ...source, executable, installed: Boolean(executable && regular(executable)),
      cwd: configured.cwd ?? home, model: configured.model ?? '',
      models: Array.isArray(configured.models) ? configured.models : null,
      mode: source.nativeOnly ? 'native' : configured.mode ?? 'gateway',
      running: owned.has(id), launching: launching.has(id), ...history.get(id),
    }
  }
  function clients() {
    const launch = CLIENTS.map(row => clientFor(row.id))
    const attached = adapters.list().map(row => clientFor(ADAPTER_PREFIX + row.id))
    return [...launch, ...attached]
  }
  function validatedPatch(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw error('客户端设置无效')
    const previous = clientFor(patch.id)
    if (previous.adapter) {
      if (Object.keys(patch).some(name => !['id', 'model'].includes(name))) throw error('不支持的客户端设置')
      if (patch.model !== undefined && (typeof patch.model !== 'string' || patch.model.length > 4096 || /[\0\r\n]/.test(patch.model))) throw error('客户端设置无效')
      return { ...settings[patch.id], model: typeof patch.model === 'string' ? patch.model.trim() : previous.model }
    }
    const fields = Object.keys(patch)
    for (const name of fields) {
      if (!['id', 'executable', 'cwd', 'model', 'models', 'mode'].includes(name)) throw error('不支持的客户端设置')
    }
    if ((owned.has(patch.id) || launching.has(patch.id)) && fields.some(name => name !== 'id' && name !== 'model' && name !== 'models')) {
      throw error('请先关闭此客户端再修改配置', 409)
    }
    const next = { ...settings[patch.id] }
    for (const field of ['executable', 'cwd', 'model']) {
      if (patch[field] === undefined) continue
      if (typeof patch[field] !== 'string' || patch[field].length > 4096 || /[\0\r\n]/.test(patch[field])) throw error('客户端设置无效')
      next[field] = patch[field].trim()
    }
    if (patch.models !== undefined) {
      if (patch.models === null) delete next.models
      else {
        if (!Array.isArray(patch.models) || patch.models.length > MAX_GATEWAY_KEY_MODELS) throw error('客户端模型清单过大')
        const models = []
        for (const value of patch.models) {
          if (typeof value !== 'string') throw error('客户端模型清单无效')
          const model = value.trim()
          if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,239}$/.test(model)) throw error('客户端模型清单包含网关不接受的字面')
          if (!models.includes(model)) models.push(model)
        }
        next.models = models
      }
    }
    if (patch.mode !== undefined) {
      if (!['native', 'gateway'].includes(patch.mode)) throw error('请选择有效的启动模式')
      if (previous.nativeOnly && patch.mode !== 'native') throw error('此管理器使用自身配置启动')
      next.mode = patch.mode
    }
    if (next.executable && (!path.isAbsolute(next.executable) || !regular(next.executable))) throw error('可执行文件不存在，请填写绝对路径')
    if (platform === 'win32' && next.executable && !/\.(exe|cmd|bat)$/i.test(next.executable)) throw error('请选择 EXE 或命令启动器')
    if (next.cwd && (!path.isAbsolute(next.cwd) || !directory(next.cwd))) throw error('工作目录不存在，请填写绝对路径')
    return next
  }
  function saveBatch(patches) {
    if (!Array.isArray(patches) || patches.length > clients().length || patches.some(row => !row || typeof row !== 'object')
      || new Set(patches.map(row => row.id)).size !== patches.length) throw error('客户端配置批次无效')
    const updated = { ...settings }
    for (const patch of patches) updated[patch.id] = validatedPatch(patch)
    persist(updated, profiles)
    settings = updated
    return clients()
  }
  function save(patch) {
    saveBatch([patch])
    return clientFor(patch.id)
  }
  const profileName = name => {
    if (typeof name !== 'string') throw error('请输入方案名称')
    const value = name.trim()
    if (!value || value.length > 60 || /[\0\r\n]/.test(value) || ['__proto__', 'prototype', 'constructor'].includes(value)) {
      throw error('请输入有效的方案名称')
    }
    return value
  }
  function profileRows() {
    return Object.fromEntries(Object.entries(profiles).map(([name, row]) => [name, {
      createdAt: Number.isFinite(row?.createdAt) ? row.createdAt : 0,
      clients: Object.fromEntries(Object.entries(row?.clients ?? {}).map(([id, value]) => [id, {
        model: typeof value?.model === 'string' ? value.model : '',
        models: Array.isArray(value?.models) ? value.models.slice() : null,
        mode: value?.mode === 'native' ? 'native' : 'gateway',
      }])),
    }]))
  }
  function saveProfile({ name } = {}) {
    const key = profileName(name)
    const snapshot = {}
    for (const client of clients()) {
      if (client.nativeOnly || client.adapter) continue
      snapshot[client.id] = { model: client.model, models: client.models === null ? null : client.models.slice(), mode: client.mode }
    }
    const nextProfiles = Object.assign(Object.create(null), profiles)
    nextProfiles[key] = { createdAt: Date.now(), clients: snapshot }
    persist(settings, nextProfiles)
    profiles = nextProfiles
    return profileRows()[key]
  }
  function applyProfile({ name } = {}) {
    const key = profileName(name)
    if (!Object.hasOwn(profiles, key)) throw error('方案不存在', 404)
    const updated = { ...settings }
    for (const [id, value] of Object.entries(profiles[key]?.clients ?? {})) {
      const source = definition(id)
      if (!source || source.nativeOnly || !value || typeof value !== 'object') continue
      if (owned.has(id) || launching.has(id)) throw error('请先关闭此客户端再应用方案', 409)
      const patch = { id }
      if (typeof value.model === 'string') patch.model = value.model
      patch.models = Array.isArray(value.models) ? value.models : null
      if (value.mode === 'gateway' || value.mode === 'native') patch.mode = value.mode
      updated[id] = validatedPatch(patch)
    }
    persist(updated, profiles)
    settings = updated
    return clients()
  }
  function removeProfile({ name } = {}) {
    const key = profileName(name)
    if (!Object.hasOwn(profiles, key)) throw error('方案不存在', 404)
    const nextProfiles = Object.assign(Object.create(null), profiles)
    delete nextProfiles[key]
    persist(settings, nextProfiles)
    profiles = nextProfiles
    return profileRows()
  }
  async function launch({ id }) {
    if (disposed) throw error('工作台正在停止', 503)
    if (launching.has(id) || owned.has(id)) throw error('客户端已经启动', 409)
    const client = clientFor(id)
    if (!client.installed) throw error('尚未找到客户端，请先安装或设置可执行文件路径', 409)
    if (!directory(client.cwd)) throw error('工作目录不存在', 409)
    if (client.mode === 'gateway') {
      if (info().enabled === false) throw error('本地推理服务已暂停', 409)
      if (!modelRows().some(row => row.id === client.model)) throw error('所选模型当前不可用，请重新选择', 409)
      if (Array.isArray(client.models)) {
        if (client.models.length === 0) throw error('没有可用的客户端模型', 409)
        if (!client.models.includes(client.model)) throw error('所选模型不在该客户端已接入的模型清单中', 409)
      }
    }
    const launchController = new AbortController()
    const task = { controller: launchController, finished: null, resolveFinished: null }
    task.finished = new Promise(resolve => { task.resolveFinished = resolve })
    launching.add(id)
    launchControllers.set(id, launchController)
    launchTasks.add(task)
    try {
      let launchKey
      if (Array.isArray(client.models)) {
        if (typeof clientKey !== 'function') throw error('无法创建受限模型密钥', 409)
        launchKey = clientKey({ client, clientId: client.id, models: client.models })
        if (typeof launchKey !== 'string' || launchKey === '') throw error('无法创建受限模型密钥', 409)
      } else {
        launchKey = key()
      }
      const plan = prepareClientLaunch({
        client, profileDir: path.join(dataDir, 'clients', id), baseUrl: info().baseUrl, key: launchKey, env,
      })
      if (library && client.mode === 'gateway' && !client.nativeOnly) {
        const resources = library.materialize({ clientId: id, profileDir: path.join(dataDir, 'clients', id) })
        if (resources.codexConfigFragment) {
          const configFile = path.join(dataDir, 'clients', id, 'config.toml')
          privateWrite(configFile, fs.readFileSync(configFile, 'utf8') + '\n' + resources.codexConfigFragment)
        }
      }
      if (client.kind === 'cli') {
        const handle = await terminalLaunch(resolveClientExecutable(plan, id, { platform }), {
          platform, env, profileDir: path.join(dataDir, 'clients', id), signal: launchController.signal,
        })
        if (disposed) { await handle.dispose(); throw error('工作台正在停止', 503) }
        const ownedTerminal = { terminal: handle, pid: handle.pid }
        owned.set(id, ownedTerminal)
        history.set(id, { lastLaunchedAt: Date.now() })
        let checking = false
        const timer = setInterval(() => {
          if (checking) return
          checking = true
          void handle.isRunning().then(running => {
            if (!running && owned.get(id) === ownedTerminal) {
              owned.delete(id)
              clearInterval(timer)
              terminalChecks.delete(id)
            }
          }).catch(() => {}).finally(() => { checking = false })
        }, 1500)
        timer.unref?.()
        terminalChecks.set(id, timer)
        return { ok: true, pid: handle.pid, message: `已启动 ${client.name}` }
      }
      const child = spawnImpl(plan.executable, plan.args, { cwd: plan.cwd, env: plan.env, windowsHide: true, shell: false, stdio: 'ignore' })
      await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject) })
      if (disposed) {
        await terminateSpawnedClient(child)
        throw error('工作台正在停止', 503)
      }
      owned.set(id, child)
      history.set(id, { lastLaunchedAt: Date.now() })
      const release = () => { if (owned.get(id) === child) owned.delete(id) }
      child.once('exit', release)
      child.once('error', release)
      child.unref?.()
      return { ok: true, pid: child.pid, message: `已启动 ${client.name}` }
    } catch (failure) {
      history.set(id, { error: '启动失败，请检查客户端路径与安装状态' })
      throw failure.statusCode ? failure : error('启动失败，请检查客户端路径与安装状态', 500)
    } finally {
      launching.delete(id)
      if (launchControllers.get(id) === launchController) launchControllers.delete(id)
      launchTasks.delete(task)
      task.resolveFinished()
    }
  }
  async function stop({ id }) {
    clientFor(id)
    const child = owned.get(id)
    if (!child) throw error('该客户端没有由本工作台启动的进程', 409)
    if (child.terminal) {
      await child.terminal.stop()
      if (owned.get(id) === child) owned.delete(id)
      clearInterval(terminalChecks.get(id))
      terminalChecks.delete(id)
      return { ok: true }
    }
    if (platform === 'win32' && spawnImpl === spawn) {
      const taskkill = path.win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
      try { await runFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { timeout: 10000, windowsHide: true }) }
      catch { if (owned.get(id) === child) throw error('无法停止客户端，请检查进程状态', 500) }
    } else child.kill()
    return { ok: true }
  }
  async function terminateSpawnedClient(child) {
    if (!child) return true
    const tracker = trackChildExit(child)
    if (tracker.exited) return true
    if (platform === 'win32' && spawnImpl === spawn && Number.isInteger(child.pid)) {
      const taskkill = path.win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
      try { await runFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { timeout: 10000, windowsHide: true }) } catch {}
    }
    if (!tracker.exited) {
      try { child.kill?.() } catch {}
    }
    if (await tracker.wait(2000)) return true
    try { child.kill?.('SIGKILL') } catch {}
    return tracker.wait(500)
  }
  async function terminatePlanChild(child, tracker) {
    if (!child || tracker.exited) return true
    if (child.exitCode != null || child.signalCode != null) {
      tracker.done()
      return true
    }
    const signalTree = signal => {
      if (platform !== 'win32' && Number.isInteger(child.pid) && (spawnImpl === spawn || typeof killProcess === 'function')) {
        try { (killProcess ?? process.kill)(-child.pid, signal); return } catch {}
      }
      try { child.kill?.(signal) } catch {}
    }
    if (platform === 'win32' && spawnImpl === spawn && Number.isInteger(child.pid)) {
      const taskkill = path.win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
      try { await runFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { timeout: 10000, windowsHide: true }) } catch {}
    } else {
      signalTree('SIGTERM')
    }
    if (await tracker.wait(CLI_PLAN_STOP_GRACE_MS)) return true
    signalTree('SIGKILL')
    return tracker.wait(CLI_PLAN_KILL_GRACE_MS)
  }
  async function plan({ id, prompt, model, signal, timeoutMs } = {}) {
    if (disposed) throw error('工作台正在停止', 503)
    if (typeof id !== 'string' || !id) throw error('未知客户端')
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 384 * 1024 || prompt.includes('\0')) throw error('计划请求无效')
    const client = clientFor(id)
    if (client.kind !== 'cli' || !['codex', 'claude', 'gemini'].includes(client.id)) throw error('此客户端不支持 CLI 计划生成', 400)
    if (!client.installed) throw error('尚未找到客户端，请先安装或设置可执行文件路径', 409)
    if (!directory(client.cwd)) throw error('工作目录不存在', 409)
    if (info().enabled === false) throw error('本地推理服务已暂停', 409)
    const rows = modelRows()
    const planModel = typeof model === 'string' && model.trim() ? model.trim() : client.model || rows[0]?.id || ''
    if (!planModel || !rows.some(row => row.id === planModel)) throw error('所选模型当前不可用，请重新选择', 409)
    const budget = Number.isFinite(timeoutMs)
      ? Math.min(CLI_PLAN_TIMEOUT_MS, Math.max(10_000, Math.trunc(timeoutMs)))
      : CLI_PLAN_TIMEOUT_MS
    const apiKey = typeof key === 'function' ? key() : ''
    if (!apiKey) throw error('本地网关密钥不可用', 503)
    if (signal?.aborted) throw error('计划生成已取消', 499)
    const profileDir = path.join(plansRoot, crypto.randomUUID())
    const task = {
      profileDir, child: null, tracker: null, timer: null, cancel: null,
      finished: null, resolveFinished: null,
    }
    task.finished = new Promise(resolve => { task.resolveFinished = resolve })
    planTasks.add(task)
    let onAbort
    try {
      const prepared = prepareClientLaunch({
        client: { ...client, mode: 'gateway', model: planModel },
        profileDir, baseUrl: info().baseUrl, key: apiKey, env,
      })
      const invocation = cliPlanInvocation(client.id, prompt, profileDir)
      if (!invocation) throw error('此客户端不支持 CLI 计划生成', 400)
      const resolved = resolveClientExecutable({ ...prepared, args: [...prepared.args, ...invocation.args] }, client.id, { platform })
      const pending = new Promise((resolve, reject) => {
        let settled = false, stdout = '', stderr = '', cancelPromise = null
        const finish = (fn, value) => {
          if (settled) return
          settled = true
          if (task.timer) clearTimeout(task.timer)
          task.timer = null
          fn(value)
        }
        const cancel = reason => {
          if (cancelPromise) return cancelPromise
          if (settled) return Promise.resolve(true)
          if (task.timer) clearTimeout(task.timer)
          task.timer = null
          cancelPromise = (async () => {
            if (task.tracker) await terminatePlanChild(task.child, task.tracker)
            finish(reject, reason)
            return true
          })()
          return cancelPromise
        }
        task.cancel = cancel
        task.timer = setTimeout(() => { void cancel(error('CLI 生成计划超时', 504)) }, budget)
        task.timer.unref?.()
        let child
        try {
          child = spawnImpl(resolved.executable, resolved.args, {
            cwd: client.cwd, env: resolved.env, windowsHide: true, shell: false, detached: platform !== 'win32',
            stdio: ['pipe', 'pipe', 'pipe'],
          })
        } catch { finish(reject, error('启动失败，请检查客户端路径与安装状态', 500)); return }
        task.child = child
        task.tracker = trackChildExit(child)
        child.stdout?.setEncoding?.('utf8')
        child.stderr?.setEncoding?.('utf8')
        child.stdout?.on('data', chunk => { if (stdout.length < CLI_PLAN_OUTPUT_LIMIT) stdout += String(chunk).slice(0, CLI_PLAN_OUTPUT_LIMIT - stdout.length) })
        child.stderr?.on('data', chunk => { if (stderr.length < 8192) stderr += String(chunk).slice(0, 8192 - stderr.length) })
        child.once?.('error', () => {
          task.tracker.done()
          if (!cancelPromise) finish(reject, error('启动失败，请检查客户端路径与安装状态', 500))
        })
        child.once?.('close', code => {
          task.tracker.done()
          if (settled || cancelPromise) return
          if (code !== 0) return finish(reject, error('CLI 生成计划失败', 502))
          let output = readPlanOutput(invocation.outputFile, profileDir)
          if (!output.trim()) output = stdout
          if (!output.trim()) return finish(reject, error('CLI 未返回计划', 502))
          if (output.length > CLI_PLAN_OUTPUT_LIMIT) output = output.slice(0, CLI_PLAN_OUTPUT_LIMIT)
          finish(resolve, { output, cli: client.name, model: planModel })
        })
        try {
          if (invocation.stdin !== null && invocation.stdin !== undefined) child.stdin?.write?.(invocation.stdin)
          child.stdin?.end?.()
        } catch { /* A CLI that exits before reading stdin is handled by close/error. */ }
      })
      onAbort = () => { void task.cancel?.(error('计划生成已取消', 499)) }
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) onAbort()
      }
      return await pending
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort)
      if (task.timer) clearTimeout(task.timer)
      try {
        const resolved = path.resolve(profileDir)
        const root = path.resolve(plansRoot)
        if (resolved.startsWith(root + path.sep)) removeSync(resolved, { recursive: true, force: true })
      } catch { /* Temporary planning profiles are best-effort cleanup. */ }
      planTasks.delete(task)
      task.resolveFinished()
    }
  }
  function connectAdapter(id) {
    const row = clientFor(ADAPTER_PREFIX + adapterIdOf(id))
    if (!row.adapter) throw error('未知客户端')
    if (!row.model) throw error('请选择要使用的模型')
    return adapters.connect(adapterIdOf(id), { model: row.model })
  }
  function disconnectAdapter(id) {
    const row = clientFor(ADAPTER_PREFIX + adapterIdOf(id))
    if (!row.adapter) throw error('未知客户端')
    return adapters.disconnect(adapterIdOf(id))
  }
  return { clients, save, saveBatch, profiles: profileRows, saveProfile, applyProfile, removeProfile, launch, stop, plan, connectAdapter, disconnectAdapter, setLibrary(value) { library = value }, async dispose() {
    disposed = true
    const launches = [...launchTasks]
    const plans = [...planTasks]
    for (const task of plans) Promise.resolve(task.cancel?.(error('工作台正在停止', 503))).catch(() => {})
    for (const controller of launchControllers.values()) controller.abort()
    launchControllers.clear()
    for (const timer of terminalChecks.values()) clearInterval(timer)
    terminalChecks.clear()
    const terminals = [...owned.values()].filter(child => child.terminal)
    owned.clear()
    await Promise.all([
      ...terminals.map(child => child.terminal.dispose()),
      ...plans.map(task => task.finished),
      ...launches.map(task => task.finished),
    ])
  } }
}
