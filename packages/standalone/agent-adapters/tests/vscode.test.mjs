import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { vscode, vscodeInsiders, vscodium, vscodeDirs } from '../adapters/vscode.mjs'
import { restoreFile } from '../helpers.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-vscode-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const context = (home, extra = {}) => ({
  home, env: {}, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:8787', key: 'gw-key' },
  model: 'relay/glm-4.6',
  ...extra,
})
const plain = value => JSON.parse(JSON.stringify(value))
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}
// Both files are JSONC: comments outside strings and trailing commas dropped.
const jsonc = text => {
  let out = ''
  for (let i = 0; i < text.length;) {
    const ch = text[i]
    if (ch === '"') {
      const start = i++
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1
      out += text.slice(start, ++i)
      continue
    }
    if (ch === '/' && text[i + 1] === '/') { i = text.indexOf('\n', i); if (i < 0) i = text.length; continue }
    if (ch === '/' && text[i + 1] === '*') { i = text.indexOf('*/', i + 2) + 2; continue }
    if (ch === ',') {
      let j = i + 1
      while (j < text.length && /\s/.test(text[j])) j++
      if (text[j] === ']' || text[j] === '}') { i++; continue }
    }
    out += ch
    i++
  }
  return JSON.parse(out)
}
const readGroups = file => jsonc(fs.readFileSync(file, 'utf8'))
const readSettings = file => jsonc(fs.readFileSync(file, 'utf8'))
const groupOf = (file, name = 'magpie') => readGroups(file).find(group => group.name === name)
const userDir = home => path.join(home, '.config', 'Code', 'User')

test('connect writes the group and the default model; disconnect restores both files', () => {
  const { home, done } = scratch()
  try {
    const dir = userDir(home)
    const settings = '{\n\t// my editor\n\t"editor.fontSize": 14,\n\t"chat.defaultModel": "gpt-5",\n}\n'
    const groups = '// models I added\n[\n\t{\n\t\t"name": "Ollama",\n\t\t"vendor": "ollama", // local\n\t\t"url": "http://localhost:11434"\n\t}\n]\n'
    write(path.join(dir, 'settings.json'), settings)
    write(path.join(dir, 'chatLanguageModels.json'), groups)

    const entries = vscode.apply(context(home))
    assert.deepEqual(entries.map(entry => entry.file), [
      path.join(dir, 'chatLanguageModels.json'),
      path.join(dir, 'settings.json'),
    ])
    assert.equal(entries[1].before.existed, true)
    assert.equal(readSettings(path.join(dir, 'settings.json'))['chat.defaultModel'], 'relay/glm-4.6')
    assert.match(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'), /\/\/ my editor/)
    assert.equal(readSettings(path.join(dir, 'settings.json'))['editor.fontSize'], 14)

    const list = readGroups(path.join(dir, 'chatLanguageModels.json'))
    assert.equal(list.length, 2)
    assert.deepEqual(list[0], { name: 'Ollama', vendor: 'ollama', url: 'http://localhost:11434' })
    const text = fs.readFileSync(path.join(dir, 'chatLanguageModels.json'), 'utf8')
    assert.match(text, /\/\/ models I added/)
    assert.match(text, /\/\/ local/)
    assert.deepEqual(list[1], {
      name: 'magpie',
      vendor: 'customendpoint',
      apiType: 'chat-completions',
      models: [{
        id: 'relay/glm-4.6',
        name: 'relay/glm-4.6',
        url: 'http://127.0.0.1:8787/v1/chat/completions',
        toolCalling: true,
        vision: false,
        contextWindow: 128000,
        maxOutputTokens: 8192,
        requestHeaders: { Authorization: 'Bearer gw-key' },
      }],
    })

    for (const entry of entries) restoreFile(entry.before)
    assert.equal(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'), settings)
    assert.equal(fs.readFileSync(path.join(dir, 'chatLanguageModels.json'), 'utf8'), groups)
  } finally { done() }
})

test('a fresh connect creates both files and disconnect takes them away', () => {
  const { home, done } = scratch()
  try {
    const dir = userDir(home)
    const entries = vscode.apply(context(home))
    assert.deepEqual(entries.map(entry => entry.before.existed), [false, false])
    assert.equal(readSettings(path.join(dir, 'settings.json'))['chat.defaultModel'], 'relay/glm-4.6')
    assert.equal(readGroups(path.join(dir, 'chatLanguageModels.json')).length, 1)
    for (const entry of entries) restoreFile(entry.before)
    assert.equal(fs.existsSync(path.join(dir, 'settings.json')), false)
    assert.equal(fs.existsSync(path.join(dir, 'chatLanguageModels.json')), false)
  } finally { done() }
})

test('every profile gets the group and the model; one using the default\'s files does not', () => {
  const { home, done } = scratch()
  try {
    const dir = userDir(home)
    write(path.join(dir, 'globalStorage', 'storage.json'), JSON.stringify({
      userDataProfiles: [
        { location: '-5f1c2a', name: 'Work' },
        { location: '3b9e', name: 'Shared', useDefaultFlags: { settings: true, languageModels: true } },
        { location: 'gone', name: 'Removed' },
      ],
    }))
    const workSettings = '{\n\t// work\n\t"chat.defaultModel": "gpt-4.1"\n}\n'
    const workGroups = '[\n\t{"name": "Ollama", "vendor": "ollama"}\n]\n'
    write(path.join(dir, 'profiles', '-5f1c2a', 'settings.json'), workSettings)
    write(path.join(dir, 'profiles', '-5f1c2a', 'chatLanguageModels.json'), workGroups)
    write(path.join(dir, 'profiles', '3b9e', 'keybindings.json'), '[]\n')

    const entries = vscode.apply(context(home))
    assert.equal(entries.length, 4)
    const work = path.join(dir, 'profiles', '-5f1c2a')
    assert.equal(readSettings(path.join(work, 'settings.json'))['chat.defaultModel'], 'relay/glm-4.6')
    assert.equal(readGroups(path.join(work, 'chatLanguageModels.json')).length, 2)
    assert.equal(fs.existsSync(path.join(dir, 'profiles', '3b9e', 'settings.json')), false)
    assert.equal(fs.existsSync(path.join(dir, 'profiles', '3b9e', 'chatLanguageModels.json')), false)
    assert.equal(fs.existsSync(path.join(dir, 'profiles', 'gone')), false)

    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.readFileSync(path.join(work, 'settings.json'), 'utf8'), workSettings)
    assert.equal(fs.readFileSync(path.join(work, 'chatLanguageModels.json'), 'utf8'), workGroups)
  } finally { done() }
})

test('a malformed settings.json or chatLanguageModels.json is left byte-identical', () => {
  for (const file of ['settings.json', 'chatLanguageModels.json']) {
    const { home, done } = scratch()
    try {
      const dir = userDir(home)
      const settings = '{"chat.defaultModel":"auto"}\n'
      const groups = '[{"name":"mine","vendor":"ollama"}]\n'
      write(path.join(dir, 'settings.json'), settings)
      write(path.join(dir, 'chatLanguageModels.json'), groups)
      const bad = file === 'settings.json'
        ? '{"chat.defaultModel":"auto" "editor.fontSize":14}\n'
        : '[{"name":"mine","vendor":"ollama"} {"name":"other"}]\n'
      write(path.join(dir, file), bad)
      assert.throws(() => vscode.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
      assert.equal(fs.readFileSync(path.join(dir, file), 'utf8'), bad)
      // and the other file was not written either
      assert.equal(fs.readFileSync(path.join(dir, file === 'settings.json' ? 'chatLanguageModels.json' : 'settings.json'), 'utf8'),
        file === 'settings.json' ? groups : settings)
    } finally { done() }
  }
})

test('VS Code Insiders writes only its own folder and its own group', () => {
  const { home, done } = scratch()
  try {
    const stable = path.join(home, '.config', 'Code', 'User')
    const insiders = path.join(home, '.config', 'Code - Insiders', 'User')
    write(path.join(stable, 'settings.json'), '{"chat.defaultModel":"gpt-5"}\n')
    vscodeInsiders.apply(context(home))
    assert.equal(readSettings(path.join(stable, 'settings.json'))['chat.defaultModel'], 'gpt-5')
    assert.equal(fs.existsSync(path.join(stable, 'chatLanguageModels.json')), false)
    assert.equal(readSettings(path.join(insiders, 'settings.json'))['chat.defaultModel'], 'relay/glm-4.6')
  } finally { done() }
})

test('VSCodium with Copilot Chat 0.48.1 uses its OpenAI Compatible provider', () => {
  const { home, done } = scratch()
  try {
    const exts = path.join(home, '.vscode-oss', 'extensions')
    const folder = 'github.copilot-chat-0.48.1'
    write(path.join(exts, folder, 'package.json'), JSON.stringify({
      name: 'copilot-chat', version: '0.48.1',
      contributes: { languageModelChatProviders: [
        { vendor: 'copilot', displayName: 'Copilot' },
        { vendor: 'customoai', when: "productQualityType != 'stable'", displayName: 'OpenAI Compatible' },
      ] },
    }))
    write(path.join(exts, 'extensions.json'), JSON.stringify([{
      identifier: { id: 'github.copilot-chat' },
      version: '0.48.1',
      relativeLocation: folder,
    }]))
    // our group for the other provider is replaced
    write(path.join(home, '.config', 'VSCodium', 'User', 'chatLanguageModels.json'), JSON.stringify([
      { name: 'magpie', vendor: 'customendpoint', models: [] },
    ]) + '\n')

    vscodium.apply(context(home))
    const dir = path.join(home, '.config', 'VSCodium', 'User')
    const list = readGroups(path.join(dir, 'chatLanguageModels.json'))
    assert.equal(list.length, 1)
    const group = list[0]
    assert.equal(group.vendor, 'customoai')
    assert.equal(group.apiType, undefined)
    const model = group.models[0]
    assert.equal(model.contextWindow, undefined)
    assert.equal(model.maxInputTokens, 128000 - 8192)
    assert.equal(model.maxOutputTokens, 8192)
    assert.deepEqual(model.requestHeaders, { 'x-api-key': 'gw-key' })
  } finally { done() }
})

test('VSCodium with no Copilot Chat keeps the Custom Endpoint group', () => {
  const { home, done } = scratch()
  try {
    vscodium.apply(context(home))
    const group = groupOf(path.join(home, '.config', 'VSCodium', 'User', 'chatLanguageModels.json'))
    assert.equal(group.vendor, 'customendpoint')
    assert.deepEqual(group.models[0].requestHeaders, { Authorization: 'Bearer gw-key' })
  } finally { done() }
})

test('a key VS Code keeps in the group (a model\'s reasoningEffort) survives', () => {
  const { home, done } = scratch()
  try {
    const dir = userDir(home)
    write(path.join(dir, 'chatLanguageModels.json'), JSON.stringify([{
      name: 'magpie', vendor: 'customendpoint', apiType: 'chat-completions',
      models: [{ id: 'relay/glm-4.6', name: 'relay/glm-4.6' }],
      settings: { 'relay/glm-4.6': { reasoningEffort: 'high' } },
    }], null, 2) + '\n')
    vscode.apply(context(home))
    const group = groupOf(path.join(dir, 'chatLanguageModels.json'))
    assert.deepEqual(group.settings, { 'relay/glm-4.6': { reasoningEffort: 'high' } })
    assert.equal(group.models.length, 1)
  } finally { done() }
})

test('paths follow the platform and detection uses the folder or the launcher', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(vscode.path(context(home)), path.join(home, '.config', 'Code', 'User', 'settings.json'))
    assert.equal(vscode.path(context(home, { platform: 'darwin' })),
      path.join(home, 'Library', 'Application Support', 'Code', 'User', 'settings.json'))
    const roaming = path.join(root, 'roaming')
    assert.equal(vscode.path(context(home, { platform: 'win32', env: { APPDATA: roaming } })),
      path.join(roaming, 'Code', 'User', 'settings.json'))
    assert.equal(vscodium.path(context(home)), path.join(home, '.config', 'VSCodium', 'User', 'settings.json'))

    assert.equal(vscode.detect(context(home)), false)
    // a launcher whose product.json names another editor is that fork's
    const install = path.join(root, 'Cursor.app', 'Contents', 'Resources', 'app')
    write(path.join(install, 'product.json'), '{"applicationName":"cursor","nameShort":"Cursor"}')
    write(path.join(install, 'bin', 'code'), '#!/bin/sh\n')
    assert.equal(vscode.detect(context(home, { env: { PATH: path.join(install, 'bin') } })), false)
    write(path.join(install, 'product.json'), '{"applicationName":"code","nameShort":"Visual Studio Code"}')
    assert.equal(vscode.detect(context(home, { env: { PATH: path.join(install, 'bin') } })), true)
    fs.mkdirSync(path.join(home, '.config', 'Code', 'User'), { recursive: true })
    assert.equal(vscode.detect(context(home)), true)
  } finally { done() }
})

test('a portable build keeps its files in its data folder', () => {
  const { root, home, done } = scratch()
  try {
    const install = path.join(root, 'VSCode-win32-x64')
    write(path.join(install, 'resources', 'app', 'product.json'), '{"applicationName":"code","nameShort":"Visual Studio Code"}')
    write(path.join(install, 'bin', 'code.cmd'), '@echo off\r\n')
    fs.mkdirSync(path.join(install, 'data'), { recursive: true })
    const ctx = context(home, { platform: 'win32', env: { PATH: path.join(install, 'bin'), PATHEXT: '.CMD' } })
    assert.deepEqual(vscodeDirs('vscode', ctx), {
      user: path.join(install, 'data', 'user-data', 'User'),
      extensions: path.join(install, 'data', 'extensions'),
    })
    // an installer's build has a target and no data folder: the installed place
    write(path.join(install, 'resources', 'app', 'product.json'), '{"applicationName":"code","target":["win32-x64"]}')
    assert.equal(vscodeDirs('vscode', ctx).user, path.join(home, 'AppData', 'Roaming', 'Code', 'User'))
  } finally { done() }
})
