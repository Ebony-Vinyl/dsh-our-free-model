import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openPencilDir, openPencilPath, openpencil } from '../adapters/openpencil.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')

const scratch = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-openpencil-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}

const context = (home, extra = {}) => ({
  home,
  env: {},
  platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:8787/', key: testKey },
  model: 'deepseek/pro',
  ...extra,
})

const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`)
}
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'))

test('connect makes version 1 and magpie\'s entry; restore removes the file', () => {
  const { home, done } = scratch()
  try {
    const file = openPencilPath(context(home))
    const entries = openpencil.apply(context(home))
    assert.equal(entries[0].before.existed, false)
    const doc = read(file)
    assert.deepEqual(Object.keys(doc).sort(), ['builtin_agents', 'version'])
    assert.equal(doc.version, 1)
    assert.deepEqual(doc.builtin_agents, [{
      id: 'magpie',
      preset: 'custom',
      display_name: 'magpie',
      kind: 'openai-compat',
      api_key: testKey,
      model: 'deepseek/pro',
      base_url: 'http://127.0.0.1:8787/v1',
      enabled: true,
    }])
    restoreFile(entries[0].before)
    assert.equal(fs.existsSync(file), false)
  } finally { done() }
})

test('the user\'s entries, settings, name and off switch survive', () => {
  const { home, done } = scratch()
  try {
    const file = openPencilPath(context(home))
    const fixture = {
      version: 1,
      theme: 'dark',
      mcp_port: 3100,
      builtin_agents: [
        { id: 'builtin-1', preset: 'anthropic', display_name: 'Anthropic', kind: 'anthropic', api_key: 'sk-ant', model: 'claude-sonnet-5', models: ['claude-sonnet-5', 'claude-opus-5'], base_url: 'https://api.anthropic.com', enabled: true },
        { id: 'magpie', preset: 'custom', display_name: 'My magpie', kind: 'openai-compat', api_key: 'old', model: 'old', base_url: 'http://127.0.0.1:1/v1', enabled: false },
      ],
      acp_agents: [{ id: 'acp-1', display_name: 'Gemini', enabled: true }],
      recent_files: [{ path: '/Users/me/a.op', modified_at: 1790000000 }],
      chat_model: 'builtin:builtin-1:claude-sonnet-5',
    }
    write(file, fixture)
    const entries = openpencil.apply(context(home))
    const doc = read(file)
    assert.equal(doc.theme, 'dark')
    assert.equal(doc.mcp_port, 3100)
    assert.deepEqual(doc.acp_agents, fixture.acp_agents)
    assert.deepEqual(doc.recent_files, fixture.recent_files)
    assert.equal(doc.chat_model, 'builtin:builtin-1:claude-sonnet-5')
    assert.deepEqual(doc.builtin_agents[0], fixture.builtin_agents[0])
    const mine = doc.builtin_agents[1]
    assert.equal(mine.display_name, 'My magpie')
    assert.equal(mine.enabled, false)
    assert.equal(mine.model, 'deepseek/pro')
    assert.equal(Object.hasOwn(mine, 'models'), false)
    restoreFile(entries[0].before)
    assert.deepEqual(read(file), fixture)
  } finally { done() }
})

test('a file OpenPencil would not read is left byte-identical', () => {
  const { home, done } = scratch()
  try {
    const file = openPencilPath(context(home))
    const cases = [
      ['{"version": 2, "builtin_agents": []}', 'ADAPTER_CONFIG_UNSUPPORTED'],
      ['{"theme": "dark"}', 'ADAPTER_CONFIG_UNSUPPORTED'],
      ['{"version": "1"}', 'ADAPTER_CONFIG_UNSUPPORTED'],
      ['{"version": 1, "builtin_agents": {}}', 'ADAPTER_CONFIG_SCHEMA'],
      ['{"version": 1, ', 'ADAPTER_CONFIG_MALFORMED'],
    ]
    for (const [broken, code] of cases) {
      write(file, broken)
      assert.throws(() => openpencil.apply(context(home)), error => error.code === code)
      assert.equal(fs.readFileSync(file, 'utf8'), broken)
    }
  } finally { done() }
})

test('the settings folder is dirs::config_dir()/openpencil per OS', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(openPencilDir(context(home, { platform: 'darwin' })),
      path.join(home, 'Library', 'Application Support', 'openpencil'))
    const roaming = path.join(root, 'Roaming')
    assert.equal(openPencilDir(context(home, { platform: 'win32', env: { APPDATA: roaming } })),
      path.join(roaming, 'openpencil'))
    assert.equal(openPencilDir(context(home, { env: { XDG_CONFIG_HOME: path.join(root, 'cfg') } })),
      path.join(root, 'cfg', 'openpencil'))
  } finally { done() }
})

test('detection uses its settings folder or ~/.openpencil', () => {
  const { home, done } = scratch()
  try {
    assert.equal(openpencil.detect(context(home)), false)
    fs.mkdirSync(path.join(home, '.openpencil'), { recursive: true })
    assert.equal(openpencil.detect(context(home)), true)
  } finally { done() }
})
