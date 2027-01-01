import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig } from '../../../local-hub/agents/formats.mjs'
import { copilotJetBrains } from '../adapters/copilot-jetbrains.mjs'
import { restoreFile } from '../helpers.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-copilot-jb-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const context = (home, extra = {}) => ({
  home, env: {}, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:8787', key: 'gw-key' },
  model: 'relay/glm-4.6',
  ...extra,
})
const plain = value => JSON.parse(JSON.stringify(value))
const readJson = file => plain(parseConfig(fs.readFileSync(file, 'utf8'), 'json'))
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

test('connect writes magpie\'s provider, key and model; disconnect restores the bytes', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.config', 'github-copilot', 'byok.json')
    const original = `${JSON.stringify({
      'other-provider-config': { groupName: 'other', apiType: 'chatCompletions' },
      'other-api-key': 'other-key',
      'magpie-models-config': {
        'other/model': { deploymentUrl: 'https://elsewhere/v1/chat/completions', isRegistered: true },
      },
    }, null, 2)}\n`
    write(file, original)
    const entries = copilotJetBrains.apply(context(home))

    assert.equal(entries.length, 1)
    assert.equal(entries[0].file, file)
    assert.equal(entries[0].format, 'json')

    const value = readJson(file)
    assert.deepEqual(value['magpie-provider-config'], { groupName: 'magpie', apiType: 'chatCompletions' })
    assert.equal(value['magpie-api-key'], 'gw-key')
    assert.deepEqual(value['magpie-models-config']['relay/glm-4.6'], {
      deploymentUrl: 'http://127.0.0.1:8787/v1/chat/completions',
      isRegistered: true,
      isCustomModel: true,
      modelCapabilities: {
        name: 'relay/glm-4.6',
        maxInputTokens: 128000,
        maxOutputTokens: 16000,
        toolCalling: true,
        vision: false,
      },
    })
    // the user's own provider and their other model entry stay as they were
    assert.deepEqual(value['other-provider-config'], { groupName: 'other', apiType: 'chatCompletions' })
    assert.equal(value['other-api-key'], 'other-key')
    assert.deepEqual(value['magpie-models-config']['other/model'], {
      deploymentUrl: 'https://elsewhere/v1/chat/completions', isRegistered: true,
    })

    restoreFile(entries[0].before)
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  } finally { done() }
})

test('a model the user hid in Manage Models stays hidden', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.config', 'github-copilot', 'byok.json')
    write(file, `${JSON.stringify({
      'magpie-models-config': { 'relay/glm-4.6': { isRegistered: false, isCustomModel: true } },
    }, null, 2)}\n`)
    copilotJetBrains.apply(context(home))
    assert.equal(readJson(file)['magpie-models-config']['relay/glm-4.6'].isRegistered, false)
  } finally { done() }
})

test('a fresh connect creates byok.json and disconnect deletes it', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.config', 'github-copilot', 'byok.json')
    const entries = copilotJetBrains.apply(context(home))
    assert.equal(entries[0].before.existed, false)
    assert.equal(fs.existsSync(file), true)
    restoreFile(entries[0].before)
    assert.equal(fs.existsSync(file), false)
  } finally { done() }
})

test('a malformed byok.json is refused and left byte-identical', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.config', 'github-copilot', 'byok.json')
    const broken = '{"magpie-api-key": "x",}\n'
    write(file, broken)
    assert.throws(() => copilotJetBrains.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(file, 'utf8'), broken)
  } finally { done() }
})

test('the config paths follow XDG_CONFIG_HOME and the platform', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(copilotJetBrains.path(context(home)), path.join(home, '.config', 'github-copilot', 'byok.json'))
    assert.equal(copilotJetBrains.path(context(home, { platform: 'win32' })),
      path.join(home, 'AppData', 'Local', 'github-copilot', 'byok.json'))
    assert.equal(copilotJetBrains.path(context(home, { env: { XDG_CONFIG_HOME: path.join(root, 'xdg') } })),
      path.join(root, 'xdg', 'github-copilot', 'byok.json'))
    // a relative XDG_CONFIG_HOME is passed over, as the language server does
    assert.equal(copilotJetBrains.path(context(home, { env: { XDG_CONFIG_HOME: 'relative' } })),
      path.join(home, '.config', 'github-copilot', 'byok.json'))
  } finally { done() }
})

test('detection needs the plugin installed or magpie\'s provider written', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(copilotJetBrains.detect(context(home)), false)
    const plugin = path.join(home, '.local', 'share', 'JetBrains', 'IntelliJIdea2026.1', 'github-copilot-intellij')
    fs.mkdirSync(plugin, { recursive: true })
    assert.equal(copilotJetBrains.detect(context(home)), true)

    const win = path.join(root, 'win')
    const winPlugin = path.join(win, 'Google', 'AndroidStudio2026.1', 'plugins', 'github-copilot-intellij')
    fs.mkdirSync(winPlugin, { recursive: true })
    assert.equal(copilotJetBrains.detect(context(home, { platform: 'win32', env: { APPDATA: win } })), true)

    const other = path.join(root, 'other-home')
    assert.equal(copilotJetBrains.detect(context(other)), false)
    write(path.join(other, '.config', 'github-copilot', 'byok.json'), '{"magpie-provider-config": {"groupName": "magpie"}}\n')
    assert.equal(copilotJetBrains.detect(context(other)), true)
  } finally { done() }
})
