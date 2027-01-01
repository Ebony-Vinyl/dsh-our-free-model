import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig } from '../../../local-hub/agents/formats.mjs'
import { air, airIDE, airDir, airOpenCode } from '../adapters/air.mjs'
import { restoreFile } from '../helpers.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-air-'))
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
const opencode = (root) => {
  const bin = path.join(root, 'bin', 'opencode')
  write(bin, '#!/bin/sh\n')
  fs.chmodSync(bin, 0o755)
  return bin
}

test('connect adds the Magpie agent and its OpenCode config; disconnect restores both', () => {
  const { root, home, done } = scratch()
  try {
    const bin = opencode(root)
    const dir = airDir(context(home))
    const acp = path.join(dir, 'acp.json')
    const config = path.join(dir, 'magpie-opencode.json')
    const original = '{\n\t"agent_servers": {\n\t\t"Goose": {"command": "goose", "args": ["acp"], "env": {}}\n\t}\n}\n'
    write(acp, original)

    const entries = air.apply(context(home, { env: { PATH: path.dirname(bin) } }))
    assert.deepEqual(entries.map(entry => entry.file), [config, acp])
    assert.equal(entries[0].before.existed, false)
    assert.deepEqual(readJsonc(config), {
      provider: {
        magpie: {
          npm: '@ai-sdk/openai-compatible',
          name: 'magpie',
          options: { baseURL: 'http://127.0.0.1:8787/v1', apiKey: 'gw-key', setCacheKey: true },
          models: { 'relay/glm-4.6': { name: 'relay/glm-4.6', variants: {} } },
        },
      },
      enabled_providers: ['magpie'],
      small_model: 'magpie/relay/glm-4.6',
      model: 'magpie/relay/glm-4.6',
      $schema: 'https://opencode.ai/config.json',
    })
    const servers = readJsonc(acp).agent_servers
    assert.deepEqual(servers.Goose, { command: 'goose', args: ['acp'], env: {} })
    assert.deepEqual(servers.Magpie, {
      command: bin,
      args: ['acp'],
      env: { OPENCODE_CONFIG: config },
    })

    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.readFileSync(acp, 'utf8'), original)
    assert.equal(fs.existsSync(config), false)
  } finally { done() }
})

test('with no OpenCode found the entry names the command and connect still works', () => {
  const { home, done } = scratch()
  try {
    air.apply(context(home))
    const dir = airDir(context(home))
    assert.equal(readJsonc(path.join(dir, 'acp.json')).agent_servers.Magpie.command, 'opencode')
  } finally { done() }
})

test('Air in JetBrains IDEs writes ~/.jetbrains/acp.json and is detected by its entry', () => {
  const { home, done } = scratch()
  try {
    assert.equal(airIDE.detect(context(home)), false)
    const entries = airIDE.apply(context(home))
    const acp = path.join(home, '.jetbrains', 'acp.json')
    const config = path.join(home, '.jetbrains', 'magpie-opencode.json')
    assert.deepEqual(entries.map(entry => entry.file), [config, acp])
    assert.equal(readJsonc(acp).agent_servers.Magpie.env.OPENCODE_CONFIG, config)
    assert.equal(airIDE.detect(context(home)), true)
    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.existsSync(acp), false)
    assert.equal(fs.existsSync(config), false)
  } finally { done() }
})

test('custom keys in provider.magpie and the file\'s other settings survive', () => {
  const { root, home, done } = scratch()
  try {
    opencode(root)
    const dir = airDir(context(home))
    const config = path.join(dir, 'magpie-opencode.json')
    write(config, `{
  // the user's configuration
  "theme": "dark",
  "provider": {
    "mine": {"name": "mine"},
    "magpie": {
      "name": "old",
      "options": {"baseURL": "http://127.0.0.1:1/v1", "timeout": 12345},
      "compat": {"sendSessionAffinityHeaders": true},
      "models": {"removed/m0": {}}
    }
  }
}
`)
    air.apply(context(home, { env: { PATH: path.dirname(path.join(root, 'bin', 'opencode')) } }))
    const value = readJsonc(config)
    assert.equal(value.theme, 'dark')
    assert.deepEqual(value.provider.mine, { name: 'mine' })
    const provider = value.provider.magpie
    assert.equal(provider.options.baseURL, 'http://127.0.0.1:8787/v1')
    assert.equal(provider.options.timeout, 12345)
    assert.deepEqual(provider.compat, { sendSessionAffinityHeaders: true })
    assert.deepEqual(provider.models, { 'relay/glm-4.6': { name: 'relay/glm-4.6', variants: {} } })
    assert.match(fs.readFileSync(config, 'utf8'), /\/\/ the user's configuration/)
  } finally { done() }
})

test('a malformed acp.json is refused and no OpenCode config is written', () => {
  const { home, done } = scratch()
  try {
    const dir = airDir(context(home))
    const broken = '{"agent_servers": {,}}\n'
    write(path.join(dir, 'acp.json'), broken)
    assert.throws(() => air.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(path.join(dir, 'acp.json'), 'utf8'), broken)
    assert.equal(fs.existsSync(path.join(dir, 'magpie-opencode.json')), false)
  } finally { done() }
})

test('the OpenCode Air starts is PATH\'s, else ~/.opencode/bin, else the ACP registry\'s newest', () => {
  const { root, home, done } = scratch()
  try {
    const ctx = context(home)
    assert.equal(airOpenCode(ctx), '')
    const registry = path.join(home, '.local', 'share', 'zed', 'external_agents', 'registry', 'opencode')
    const older = path.join(registry, 'v_1.18.11', 'opencode')
    const newer = path.join(home, '.cache', 'JetBrains', 'IntelliJIdea2026.2', 'acp-agents', 'opencode', '1.19.0', 'opencode')
    write(older, '#!/bin/sh\n')
    write(newer, '#!/bin/sh\n')
    fs.utimesSync(older, new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000))
    assert.equal(airOpenCode(ctx), newer)

    const installed = path.join(home, '.opencode', 'bin', 'opencode')
    write(installed, '#!/bin/sh\n')
    assert.equal(airOpenCode(ctx), installed)

    const bin = opencode(root)
    assert.equal(airOpenCode(context(home, { env: { PATH: path.dirname(bin) } })), path.resolve(bin))
  } finally { done() }
})

test('detection is acp.json or Air\'s config folder', () => {
  const { home, done } = scratch()
  try {
    assert.equal(air.detect(context(home)), false)
    fs.mkdirSync(airDir(context(home)), { recursive: true })
    // an empty folder of Air's own is a sign, as agentDir reads it
    assert.equal(air.detect(context(home)), true)
    write(path.join(airDir(context(home)), 'acp.json'), '{}\n')
    assert.equal(air.detect(context(home)), true)
  } finally { done() }
})

test('the config folder follows the platform', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(airDir(context(home)), path.join(home, '.config', 'JetBrains', 'Air'))
    assert.equal(airDir(context(home, { platform: 'darwin' })),
      path.join(home, 'Library', 'Application Support', 'JetBrains', 'Air'))
    assert.equal(airDir(context(home, { platform: 'win32', env: { APPDATA: path.join(root, 'roaming') } })),
      path.join(root, 'roaming', 'JetBrains', 'Air'))
  } finally { done() }
})
