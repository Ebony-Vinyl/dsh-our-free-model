import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig } from '../../../local-hub/agents/formats.mjs'
import { zooCode, zooCodeImportPath } from '../adapters/zoocode.mjs'
import { restoreFile } from '../helpers.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-zoo-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const context = (home, extra = {}) => ({
  home, env: {}, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:8787', key: 'gw-key' },
  model: 'relay/glm-4.6',
  ...extra,
})
const plain = value => JSON.parse(JSON.stringify(value))
const readJsonc = file => plain(parseConfig(fs.readFileSync(file, 'utf8'), 'jsonc'))
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}
const userDir = home => path.join(home, '.config', 'Code', 'User')
const install = home => {
  write(path.join(home, '.vscode', 'extensions', 'zoocodeorganization.zoo-code-3.90.0', 'package.json'),
    '{"name":"zoo-code","version":"3.90.0"}\n')
}

test('connect points the setting at magpie\'s import and writes the profile; disconnect restores', () => {
  const { home, done } = scratch()
  try {
    install(home)
    const dir = userDir(home)
    const settings = '{\n\t// my editor\n\t"editor.fontSize": 14,\n\t"zoo-code.autoImportSettingsPath": "~/zoo-team.json",\n}\n'
    write(path.join(dir, 'settings.json'), settings)
    const file = zooCodeImportPath(dir)

    const entries = zooCode.apply(context(home))
    assert.deepEqual(entries.map(entry => entry.file), [file, path.join(dir, 'settings.json')])
    assert.equal(readJsonc(path.join(dir, 'settings.json'))['zoo-code.autoImportSettingsPath'], file)
    assert.equal(readJsonc(path.join(dir, 'settings.json'))['editor.fontSize'], 14)
    assert.match(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'), /\/\/ my editor/)

    const imported = readJsonc(file)
    assert.equal(imported.providerProfiles.currentApiConfigName, 'magpie')
    const profile = imported.providerProfiles.apiConfigs.magpie
    assert.deepEqual(profile, {
      id: 'magpie',
      apiProvider: 'openai',
      openAiBaseUrl: 'http://127.0.0.1:8787/v1',
      openAiApiKey: 'gw-key',
      openAiModelId: 'relay/glm-4.6',
      openAiStreamingEnabled: true,
      openAiCustomModelInfo: {
        contextWindow: 128000,
        supportsPromptCache: false,
        supportsImages: false,
      },
    })
    assert.equal(imported.globalSettings, undefined)

    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'), settings)
    assert.equal(fs.existsSync(file), false)
  } finally { done() }
})

test('a fresh connect creates the settings file and the import; disconnect takes both away', () => {
  const { home, done } = scratch()
  try {
    install(home)
    const dir = userDir(home)
    const entries = zooCode.apply(context(home))
    assert.deepEqual(entries.map(entry => entry.before.existed), [false, false])
    assert.equal(readJsonc(path.join(dir, 'settings.json'))['zoo-code.autoImportSettingsPath'], zooCodeImportPath(dir))
    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.existsSync(path.join(dir, 'settings.json')), false)
    assert.equal(fs.existsSync(zooCodeImportPath(dir)), false)
  } finally { done() }
})

test('each VS Code profile gets the setting, and each is put back', () => {
  const { home, done } = scratch()
  try {
    install(home)
    const dir = userDir(home)
    write(path.join(dir, 'globalStorage', 'storage.json'), JSON.stringify({
      userDataProfiles: [
        { location: '-5f1c2a', name: 'Work' },
        { location: '3b9e', name: 'Shared', useDefaultFlags: { settings: true } },
      ],
    }))
    const workSettings = '{\n\t// work\n\t"zoo-code.autoImportSettingsPath": "/srv/zoo.json"\n}\n'
    write(path.join(dir, 'profiles', '-5f1c2a', 'settings.json'), workSettings)
    zooCode.apply(context(home))
    assert.equal(readJsonc(path.join(dir, 'profiles', '-5f1c2a', 'settings.json'))['zoo-code.autoImportSettingsPath'],
      zooCodeImportPath(dir))
    assert.equal(fs.existsSync(path.join(dir, 'profiles', '3b9e', 'settings.json')), false)
  } finally { done() }
})

test('a malformed settings.json is refused before the import file is written', () => {
  const { home, done } = scratch()
  try {
    install(home)
    const dir = userDir(home)
    const broken = '{"zoo-code.autoImportSettingsPath": "/x" "editor.fontSize": 14}\n'
    write(path.join(dir, 'settings.json'), broken)
    assert.throws(() => zooCode.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'), broken)
    assert.equal(fs.existsSync(zooCodeImportPath(dir)), false)
  } finally { done() }
})

test('detection needs Zoo Code\'s extension folder, not another Roo fork', () => {
  const { home, done } = scratch()
  try {
    assert.equal(zooCode.detect(context(home)), false)
    write(path.join(home, '.vscode', 'extensions', 'rooveterinaryinc.roo-cline-3.30.0', 'package.json'), '{}')
    assert.equal(zooCode.detect(context(home)), false)
    write(path.join(home, '.vscode', 'extensions', 'zoocodeorganization.zoo-code-3.90.0', 'package.json'), '{}')
    assert.equal(zooCode.detect(context(home)), true)
  } finally { done() }
})
