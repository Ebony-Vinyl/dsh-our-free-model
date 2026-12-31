import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import craftAgents, { craftPath } from '../adapters/craft-agents.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')
const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-craft-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, extra = {}) => ({
  home,
  env: { PATH: '' },
  platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: testKey },
  model: 'deepseek/pro',
  ...extra,
})

const disconnect = entries => { for (const entry of [...entries].reverse()) restoreFile(entry.before) }
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

const craftUser = `{
  "workspaces": [{"id": "ws1", "name": "Mine", "rootPath": "/Users/me/craft", "createdAt": 1}],
  "activeWorkspaceId": "ws1",
  "llmConnections": [
    {"slug": "claude-max", "name": "Claude Max", "providerType": "anthropic", "authType": "oauth",
     "models": ["claude-opus-5-5", "claude-sonnet-5"], "defaultModel": "claude-opus-5-5", "createdAt": 1700000000000}
  ],
  "defaultLlmConnection": "claude-max",
  "colorTheme": "nord"
}
`

test('connect adds magpie\'s keyless pi_compat connection and makes it the default; disconnect restores the bytes', () => {
  const home = scratch()
  const file = craftPath(context(home))
  assert.equal(file, path.join(home, '.craft-agent', 'config.json'))
  write(file, craftUser)
  const ctx = context(home)

  const entries = craftAgents.apply(ctx)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].format, 'json')
  assert.deepEqual(entries[0].before, {
    path: file, existed: true, bytes: Buffer.from(craftUser).toString('base64'),
  })

  const value = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(value.defaultLlmConnection, 'magpie')
  assert.equal(value.colorTheme, 'nord')
  assert.deepEqual(value.llmConnections[0], JSON.parse(craftUser).llmConnections[0])
  assert.equal(value.llmConnections.length, 2)
  const ours = value.llmConnections[1]
  assert.equal(ours.slug, 'magpie')
  assert.equal(ours.name, 'magpie')
  assert.equal(ours.providerType, 'pi_compat')
  assert.equal(ours.authType, 'none')
  assert.equal(ours.baseUrl, 'http://127.0.0.1:18900/agent/craft-agents/v1')
  assert.equal(ours.defaultModel, 'deepseek/pro')
  assert.equal(ours.modelSelectionMode, 'userDefined3Tier')
  assert.deepEqual(ours.customEndpoint, { api: 'openai-completions' })
  assert.equal(typeof ours.createdAt, 'number')
  assert.deepEqual(ours.models, [
    { id: 'deepseek/pro', name: 'deepseek/pro', shortName: 'deepseek/pro', description: '', provider: 'pi' },
  ])

  disconnect(entries)
  assert.equal(fs.readFileSync(file, 'utf8'), craftUser)
})

test('a name given magpie\'s connection in Craft stays when the model changes', () => {
  const home = scratch()
  const file = craftPath(context(home))
  write(file, craftUser)
  craftAgents.apply(context(home))

  const value = JSON.parse(fs.readFileSync(file, 'utf8'))
  value.llmConnections[1].name = 'My magpie'
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)

  craftAgents.apply(context(home, { model: 'deepseek/flash' }))
  const next = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(next.llmConnections.length, 2)
  assert.equal(next.llmConnections[1].name, 'My magpie')
  assert.equal(next.llmConnections[1].defaultModel, 'deepseek/flash')
  assert.deepEqual(next.llmConnections[1].models.map(model => model.id), ['deepseek/flash'])
})

test('a config.json that is not there is refused, and none is made', () => {
  const home = scratch()
  const file = craftPath(context(home))
  assert.throws(() => craftAgents.apply(context(home)), { code: 'ADAPTER_CONFIG_MISSING' })
  assert.equal(fs.existsSync(file), false)

  // an empty one is no config Craft loads either
  write(file, '\n')
  assert.throws(() => craftAgents.apply(context(home)), { code: 'ADAPTER_CONFIG_MISSING' })
  assert.equal(fs.readFileSync(file, 'utf8'), '\n')

  write(file, '{"llmConnections":[]}\n')
  assert.throws(() => craftAgents.apply(context(home)), { code: 'ADAPTER_CONFIG_SCHEMA' })
  assert.equal(fs.readFileSync(file, 'utf8'), '{"llmConnections":[]}\n')
})

test('a malformed config.json is refused before anything is written', () => {
  const home = scratch()
  const file = craftPath(context(home))
  const broken = '{"workspaces": [\n'
  write(file, broken)
  assert.throws(() => craftAgents.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.equal(fs.readFileSync(file, 'utf8'), broken)
})

test('$CRAFT_CONFIG_DIR moves the file; the folder or the app is the detection', () => {
  const home = scratch()
  const moved = path.join(home, 'elsewhere')
  assert.equal(craftPath(context(home, { env: { CRAFT_CONFIG_DIR: moved } })), path.join(moved, 'config.json'))
  assert.equal(craftAgents.detect(context(home, { env: { CRAFT_CONFIG_DIR: moved } })), false)

  fs.mkdirSync(path.join(home, '.craft-agent'), { recursive: true })
  assert.equal(craftAgents.detect(context(home)), true)

  const other = scratch()
  const bundle = path.join(other, 'Applications', 'Craft Agents.app')
  fs.mkdirSync(path.join(bundle, 'Contents'), { recursive: true })
  fs.writeFileSync(path.join(bundle, 'Contents', 'Info.plist'),
    '<plist><dict><key>CFBundleIdentifier</key><string>com.lukilabs.craft-agent</string></dict></plist>')
  assert.equal(craftAgents.detect(context(other, { platform: 'darwin' })), true)
  assert.equal(craftAgents.detect(context(scratch(), { platform: 'darwin' })), false)
})

test('the Windows installer\'s folder is the app', () => {
  const home = scratch()
  const local = path.join(home, 'AppData', 'Local')
  fs.mkdirSync(path.join(local, 'Programs', '@craft-agentelectron'), { recursive: true })
  fs.writeFileSync(path.join(local, 'Programs', '@craft-agentelectron', 'Craft Agents.exe'), '')
  assert.equal(craftAgents.detect(context(home, {
    platform: 'win32', env: { PATH: '', LOCALAPPDATA: local },
  })), true)
})
