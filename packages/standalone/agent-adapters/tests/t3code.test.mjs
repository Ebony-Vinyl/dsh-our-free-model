import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { t3code, t3Base, t3SettingsPath } from '../adapters/t3code.mjs'
import { restoreFile } from '../helpers.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-t3code-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const context = (home, extra = {}) => ({
  home, env: {}, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: ['test', 'gateway', 'key'].join('-') },
  model: 'relay/glm-4.6',
  ...extra,
})
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'))

test('connect writes the magpie instance, keeps T3 keys, restores bytes', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.t3', 'userdata', 'settings.json')
    const original = `{
  "providers": {"claudeAgent": {"binaryPath": "/opt/claude/bin/claude"}},
  "providerInstances": {
    "codex_work": {"driver": "codex", "displayName": "Codex (work)", "config": {"homePath": "~/.codex-work"}}
  },
  "textGenerationModelSelection": {"instanceId": "codex", "model": "gpt-6-luna"}
}
`
    write(file, original)
    const entries = t3code.apply(context(home))
    assert.equal(entries.length, 1)
    assert.equal(entries[0].file, file)
    assert.deepEqual(entries[0].before, { path: file, existed: true, bytes: Buffer.from(original).toString('base64') })

    const value = readJson(file)
    assert.deepEqual(value.providers, { claudeAgent: { binaryPath: '/opt/claude/bin/claude' } })
    assert.deepEqual(value.textGenerationModelSelection, { instanceId: 'codex', model: 'gpt-6-luna' })
    assert.deepEqual(value.providerInstances.codex_work, {
      driver: 'codex', displayName: 'Codex (work)', config: { homePath: '~/.codex-work' },
    })
    const mine = value.providerInstances.magpie
    assert.equal(mine.driver, 'claudeAgent')
    assert.equal(mine.displayName, 'magpie')
    assert.equal(mine.enabled, true)
    assert.deepEqual(mine.environment, [
      { name: 'ANTHROPIC_BASE_URL', value: 'http://127.0.0.1:18900', sensitive: false },
      { name: 'ANTHROPIC_AUTH_TOKEN', value: ['test', 'gateway', 'key'].join('-'), sensitive: false },
      { name: 'CLAUDE_CODE_AUTO_MODE_SERVER', value: '0', sensitive: false },
      { name: 'ENABLE_TOOL_SEARCH', value: 'true', sensitive: false },
    ])
    assert.deepEqual(mine.config.customModels, [{ slug: 'relay/glm-4.6', name: 'relay/glm-4.6' }])
    assert.equal(mine.config.binaryPath, '/opt/claude/bin/claude')
    assert.equal(mine.config.homePath, undefined)

    restoreFile(entries[0].before)
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  } finally { done() }
})

test('a fresh connect makes settings.json and disconnect deletes it', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.t3', 'userdata', 'settings.json')
    const [entry] = t3code.apply(context(home))
    assert.equal(entry.before.existed, false)
    assert.equal(readJson(file).providerInstances.magpie.displayName, 'magpie')
    restoreFile(entry.before)
    assert.equal(fs.existsSync(file), false)
  } finally { done() }
})

test('the user\'s name, switch, colour, config and environment stay; routing is magpie\'s', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.t3', 'userdata', 'settings.json')
    write(file, JSON.stringify({
      providerInstances: {
        magpie: {
          driver: 'claudeAgent',
          displayName: 'Magpie GW',
          enabled: false,
          accentColor: '#ff8800',
          environment: [
            { name: 'ANTHROPIC_BASE_URL', value: 'http://127.0.0.1:1', sensitive: false },
            { name: 'HTTPS_PROXY', value: 'http://proxy:8080', sensitive: false },
            { name: 'ENABLE_TOOL_SEARCH', value: 'false', sensitive: false },
            { name: 'CLAUDE_CODE_USE_BEDROCK', value: '1', sensitive: false },
          ],
          config: {
            autoCompactWindow: '300000',
            launchArgs: '--verbose',
            customModels: [{ slug: 'gone/old', name: 'old' }],
          },
        },
      },
    }, null, 2))
    t3code.apply(context(home))
    const mine = readJson(file).providerInstances.magpie
    assert.equal(mine.displayName, 'Magpie GW')
    assert.equal(mine.enabled, false)
    assert.equal(mine.accentColor, '#ff8800')
    assert.equal(mine.config.autoCompactWindow, '300000')
    assert.equal(mine.config.launchArgs, '--verbose')
    assert.deepEqual(mine.config.customModels, [{ slug: 'relay/glm-4.6', name: 'relay/glm-4.6' }])
    const names = mine.environment.map(row => row.name)
    assert.deepEqual(names, ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_AUTO_MODE_SERVER', 'HTTPS_PROXY', 'ENABLE_TOOL_SEARCH'])
    assert.equal(names.includes('CLAUDE_CODE_USE_BEDROCK'), false)
    const env = Object.fromEntries(mine.environment.map(row => [row.name, row.value]))
    assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:18900')
    assert.equal(env.HTTPS_PROXY, 'http://proxy:8080')
    assert.equal(env.ENABLE_TOOL_SEARCH, 'false')
  } finally { done() }
})

test('a malformed settings file is refused byte for byte', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.t3', 'userdata', 'settings.json')
    const broken = '{"providerInstances": '
    write(file, broken)
    assert.throws(() => t3code.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(file, 'utf8'), broken)
  } finally { done() }
})

test('an empty settings file is written as a fresh one, as Go does', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.t3', 'userdata', 'settings.json')
    write(file, '')
    const [entry] = t3code.apply(context(home))
    assert.equal(entry.before.existed, true)
    assert.equal(readJson(file).providerInstances.magpie.driver, 'claudeAgent')
    restoreFile(entry.before)
    assert.equal(fs.readFileSync(file, 'utf8'), '')
  } finally { done() }
})

test('a providerInstances that is not a map is refused', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.t3', 'userdata', 'settings.json')
    const original = '{"providerInstances": []}\n'
    write(file, original)
    assert.throws(() => t3code.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  } finally { done() }
})

test('the path follows T3CODE_HOME and detection uses the folder or the app bundle', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(t3Base(context(home)), path.join(home, '.t3'))
    assert.equal(t3SettingsPath(context(home)), path.join(home, '.t3', 'userdata', 'settings.json'))
    assert.equal(t3Base(context(home, { env: { T3CODE_HOME: '~' } })), home)
    assert.equal(t3Base(context(home, { env: { T3CODE_HOME: '~/elsewhere' } })), path.join(home, 'elsewhere'))
    assert.equal(t3Base(context(home, { env: { T3CODE_HOME: path.join(root, 'abs') } })), path.join(root, 'abs'))
    assert.equal(t3Base(context(home, { env: { T3CODE_HOME: 'relative/dir' } })), path.join(home, '.t3'))

    assert.equal(t3code.detect(context(home)), false)
    fs.mkdirSync(path.join(home, '.t3'), { recursive: true })
    assert.equal(t3code.detect(context(home)), true)

    const other = scratch()
    try {
      fs.mkdirSync(path.join(other.home, 'Applications', 'T3 Code.app'), { recursive: true })
      assert.equal(t3code.detect(context(other.home, { platform: 'darwin' })), true)
      assert.equal(t3code.detect(context(other.home, { platform: 'linux' })), false)
    } finally { other.done() }
  } finally { done() }
})
