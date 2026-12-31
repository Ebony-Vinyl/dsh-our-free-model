import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { parseConfig } from '../../../local-hub/agents/formats.mjs'
import liveAgent, { liveAgentDir, liveAgentPath } from '../adapters/liveagent.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')
const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-liveagent-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, extra = {}) => ({
  home,
  env: { PATH: '' },
  platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:18900/', key: testKey },
  model: 'deepseek/pro',
  ...extra,
})

const disconnect = entries => { for (const entry of [...entries].reverse()) restoreFile(entry.before) }
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}
const read = file => JSON.parse(JSON.stringify(parseConfig(fs.readFileSync(file, 'utf8'), 'jsonc')))

const kbrain = `{
  // k-brain configuration — JSONC: comments and trailing commas are allowed.
  "defaultModel": "model1",
  "defaultProvider": "demo",
  "providers": {
    "demo": {"name": "demo", "baseUrl": "", "api": "openai-completions", "apiKey": "", "activeModels": null, "models": [{"id": "model1"}]},
  },
  "theme": "dark",
}
`

test('connect adds magpie\'s provider, keeps the file\'s comments, and points the default at it; disconnect restores the bytes', () => {
  const home = scratch()
  const file = liveAgentPath(context(home))
  assert.equal(file, path.join(home, '.liveagent', 'config.json'))
  write(file, kbrain)

  const entries = liveAgent.apply(context(home))
  assert.equal(entries.length, 1)
  assert.equal(entries[0].format, 'jsonc')
  assert.deepEqual(entries[0].before, {
    path: file, existed: true, bytes: Buffer.from(kbrain).toString('base64'),
  })

  const text = fs.readFileSync(file, 'utf8')
  assert.match(text, /\/\/ k-brain configuration/)
  const value = read(file)
  assert.equal(value.theme, 'dark')
  assert.deepEqual(value.providers.demo, {
    name: 'demo', baseUrl: '', api: 'openai-completions', apiKey: '', activeModels: null, models: [{ id: 'model1' }],
  })
  assert.deepEqual(value.providers.magpie, {
    name: 'magpie',
    type: 'codex',
    baseUrl: 'http://127.0.0.1:18900/v1',
    api: 'openai-completions',
    apiKey: testKey,
    activeModels: null,
    models: [{ id: 'deepseek/pro' }],
    modelOrder: ['deepseek/pro'],
    requestFormat: 'openai-completions',
  })
  assert.equal(value.defaultModel, 'deepseek/pro')
  assert.equal(value.defaultProvider, 'magpie')

  disconnect(entries)
  assert.equal(fs.readFileSync(file, 'utf8'), kbrain)
})

test('a name, a request format, a model turned off and an order given in LiveAgent stay', () => {
  const home = scratch()
  const file = liveAgentPath(context(home))
  write(file, JSON.stringify({
    providers: {
      magpie: {
        name: 'Mine', type: 'codex', baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions',
        apiKey: 'old', activeModels: [], requestFormat: 'openai-responses',
        models: [{ id: 'deepseek/pro', displayName: 'Pro', contextWindow: 1000 }],
        modelOrder: ['deepseek/pro'],
      },
    },
    defaultModel: 'deepseek/pro',
    defaultProvider: 'magpie',
  }, null, 2) + '\n')

  liveAgent.apply(context(home))
  const value = read(file)
  const ours = value.providers.magpie
  assert.equal(ours.name, 'Mine')
  assert.equal(ours.requestFormat, 'openai-responses')
  assert.equal(ours.api, 'openai-responses')
  // the model the user turned off stays off, its own fields stay
  assert.deepEqual(ours.activeModels, [])
  assert.deepEqual(ours.models, [{ id: 'deepseek/pro', displayName: 'Pro', contextWindow: 1000 }])
  assert.deepEqual(ours.modelOrder, ['deepseek/pro'])
  assert.equal(ours.apiKey, testKey)
})

test('a provider of magpie\'s that has no model any more is taken out', () => {
  const home = scratch()
  const file = liveAgentPath(context(home))
  write(file, JSON.stringify({
    providers: {
      'magpie-anthropic': { name: 'magpie · Anthropic', type: 'claude_code', baseUrl: 'http://127.0.0.1:1', api: 'anthropic-messages', apiKey: 'old', activeModels: null, models: [{ id: 'old/model' }] },
    },
    defaultModel: 'old/model',
    defaultProvider: 'magpie-anthropic',
  }, null, 2) + '\n')
  liveAgent.apply(context(home))
  const value = read(file)
  assert.equal(value.providers['magpie-anthropic'], undefined)
  // Go leaves a default pick that names a provider magpie took out: the
  // user picks one in LiveAgent's model picker
  assert.equal(value.defaultModel, 'old/model')
  assert.equal(value.defaultProvider, 'magpie-anthropic')
})

test('a file K-brain would not read as its providers is refused untouched', () => {
  const broken = [
    '{"providers": [\n',
    '{"models": [], "providers": {}}\n',
    '{"name": "x", "api": "openai-completions"}\n',
    '{"providers": []}\n',
  ]
  for (const text of broken) {
    const home = scratch()
    const file = liveAgentPath(context(home))
    write(file, text)
    assert.throws(() => liveAgent.apply(context(home)), error => {
      assert.ok(['ADAPTER_CONFIG_MALFORMED', 'ADAPTER_CONFIG_SCHEMA'].includes(error.code), error.code)
      return true
    })
    assert.equal(fs.readFileSync(file, 'utf8'), text)
  }
})

test('a config.json that is not there is made, and disconnect deletes it', () => {
  const home = scratch()
  const file = liveAgentPath(context(home))
  const entries = liveAgent.apply(context(home))
  assert.equal(entries[0].before.existed, false)
  const value = read(file)
  assert.equal(value.defaultProvider, 'magpie')
  assert.deepEqual(Object.keys(value.providers), ['magpie'])
  disconnect(entries)
  assert.equal(fs.existsSync(file), false)
})

test('its folder is $LIVEAGENT_HOME, $K_BRAIN_HOME, ~/.liveagent/data-dir.json, else ~/.liveagent', () => {
  const home = scratch()
  assert.equal(liveAgentDir(context(home)), path.join(home, '.liveagent'))

  const moved = path.join(home, 'moved')
  assert.equal(liveAgentDir(context(home, { env: { LIVEAGENT_HOME: moved } })), moved)
  assert.equal(liveAgentDir(context(home, { env: { K_BRAIN_HOME: moved, LIVEAGENT_HOME: 'relative' } })), moved)

  write(path.join(home, '.liveagent', 'data-dir.json'), JSON.stringify({ path: moved }))
  assert.equal(liveAgentDir(context(home)), moved)
  write(path.join(home, '.liveagent', 'data-dir.json'), JSON.stringify({ path: 'relative' }))
  assert.equal(liveAgentDir(context(home)), path.join(home, '.liveagent'))
})

test('its data folder or its app is the detection', () => {
  const home = scratch()
  assert.equal(liveAgent.detect(context(home)), false)
  fs.mkdirSync(path.join(home, '.liveagent'), { recursive: true })
  assert.equal(liveAgent.detect(context(home)), true)

  const mac = scratch()
  fs.mkdirSync(path.join(mac, 'Applications', 'LiveAgent.app', 'Contents'), { recursive: true })
  assert.equal(liveAgent.detect(context(mac, { platform: 'darwin' })), true)

  const win = scratch()
  const local = path.join(win, 'AppData', 'Local')
  fs.mkdirSync(path.join(local, 'LiveAgent'), { recursive: true })
  fs.writeFileSync(path.join(local, 'LiveAgent', 'liveagent.exe'), '')
  assert.equal(liveAgent.detect(context(win, { platform: 'win32', env: { PATH: '', LOCALAPPDATA: local } })), true)
})
