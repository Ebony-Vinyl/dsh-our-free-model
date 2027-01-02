import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig } from '../../../local-hub/agents/formats.mjs'
import { claudeDesktop } from '../adapters/claude-desktop.mjs'
import { restoreFile } from '../helpers.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-claude-desktop-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const context = (home, extra = {}) => ({
  home, env: {}, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:8787', key: 'gw-key' },
  model: 'relay/glm-4.6',
  ...extra,
})
const PROFILE = '00000000-0000-4000-8000-6d6167706965'
const plain = value => JSON.parse(JSON.stringify(value))
const readJsonc = file => plain(parseConfig(fs.readFileSync(file, 'utf8'), 'jsonc'))
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

test('connect turns 3p on, applies magpie\'s profile and keeps the user\'s keys', () => {
  const { home, done } = scratch()
  try {
    const claude = path.join(home, '.config', 'Claude')
    const threeP = path.join(home, '.config', 'Claude-3p')
    const config = path.join(claude, 'claude_desktop_config.json')
    const config3p = path.join(threeP, 'claude_desktop_config.json')
    const profile = path.join(threeP, 'configLibrary', `${PROFILE}.json`)
    const meta = path.join(threeP, 'configLibrary', '_meta.json')
    const original = `{
  // my MCP servers stay
  "mcpServers": {"docs": {"command": "npx", "args": ["docs"]}},
  "theme": "system"
}
`
    write(config, original)
    write(meta, JSON.stringify({ appliedId: 'mine', entries: [{ id: 'mine', name: 'Mine' }] }) + '\n')

    const entries = claudeDesktop.apply(context(home))
    assert.deepEqual(entries.map(entry => entry.file).sort(), [config, config3p, profile, meta].sort())

    assert.equal(readJsonc(config).deploymentMode, '3p')
    assert.deepEqual(readJsonc(config).mcpServers, { docs: { command: 'npx', args: ['docs'] } })
    assert.equal(readJsonc(config).theme, 'system')

    const value3p = readJsonc(config3p)
    assert.equal(value3p.deploymentMode, '3p')
    assert.deepEqual(value3p.mcpServers, { docs: { command: 'npx', args: ['docs'] } })

    const value = readJsonc(profile)
    assert.equal(value.inferenceProvider, 'gateway')
    assert.equal(value.inferenceGatewayBaseUrl, 'http://127.0.0.1:8787')
    assert.equal(value.inferenceGatewayApiKey, 'gw-key')
    assert.equal(value.inferenceGatewayAuthScheme, 'bearer')
    assert.equal(value.disableDeploymentModeChooser, true)
    assert.deepEqual(value.coworkEgressAllowedHosts, ['*'])
    assert.deepEqual(value.claudeAiImport, { enabled: true, bannerBehavior: 'detect' })
    assert.equal(value.toolSearchEnabled, true)
    assert.equal(value.modelPrefer1mContext, true)

    const metaValue = readJsonc(meta)
    assert.equal(metaValue.appliedId, PROFILE)
    assert.deepEqual(metaValue.entries, [{ id: 'mine', name: 'Mine' }, { id: PROFILE, name: 'magpie' }])
    assert.match(fs.readFileSync(config, 'utf8'), /\/\/ my MCP servers stay/)

    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.readFileSync(config, 'utf8'), original)
    assert.equal(fs.existsSync(config3p), false)
    assert.equal(fs.existsSync(profile), false)
  } finally { done() }
})

test('a policy the user set in Desktop stays; a second connect does not re-add the entry', () => {
  const { home, done } = scratch()
  try {
    const threeP = path.join(home, '.config', 'Claude-3p')
    const library = path.join(threeP, 'configLibrary')
    const profile = path.join(library, `${PROFILE}.json`)
    const meta = path.join(library, '_meta.json')
    write(profile, JSON.stringify({ toolSearchEnabled: false, mySetting: 1 }) + '\n')
    write(meta, JSON.stringify({ appliedId: PROFILE, entries: [{ id: PROFILE, name: 'magpie' }] }) + '\n')
    claudeDesktop.apply(context(home))
    const value = readJsonc(profile)
    assert.equal(value.toolSearchEnabled, false)
    assert.equal(value.mySetting, 1)
    assert.equal(value.inferenceGatewayApiKey, 'gw-key')
    const entries = readJsonc(meta).entries
    assert.equal(entries.filter(entry => entry.id === PROFILE).length, 1)
    // an MCP server the user has in 3p mode under the same name is theirs
    const claude = path.join(home, '.config', 'Claude')
    const config3p = path.join(threeP, 'claude_desktop_config.json')
    write(path.join(claude, 'claude_desktop_config.json'),
      '{"mcpServers": {"docs": {"command": "npx"}, "other": {"command": "x"}}}\n')
    write(config3p, '{"mcpServers": {"docs": {"command": "mine"}}}\n')
    claudeDesktop.apply(context(home))
    const servers = readJsonc(config3p).mcpServers
    assert.deepEqual(servers.docs, { command: 'mine' })
    assert.deepEqual(servers.other, { command: 'x' })
  } finally { done() }
})

test('a malformed config anywhere refuses the connect with every file untouched', () => {
  const { home, done } = scratch()
  try {
    const threeP = path.join(home, '.config', 'Claude-3p')
    const config3p = path.join(threeP, 'claude_desktop_config.json')
    const meta = path.join(threeP, 'configLibrary', '_meta.json')
    write(config3p, '{"deploymentMode": "3p"\n')
    write(meta, '{"entries": {}}\n')
    const broken = fs.readFileSync(config3p, 'utf8')
    assert.throws(() => claudeDesktop.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(config3p, 'utf8'), broken)
    assert.equal(fs.readFileSync(meta, 'utf8'), '{"entries": {}}\n')
    assert.equal(fs.existsSync(path.join(home, '.config', 'Claude', 'claude_desktop_config.json')), false)
  } finally { done() }
})

test('the paths follow the platform: macOS Application Support, Windows APPDATA/LOCALAPPDATA', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(claudeDesktop.path(context(home)), path.join(home, '.config', 'Claude', 'claude_desktop_config.json'))
    assert.equal(claudeDesktop.path(context(home, { platform: 'darwin' })),
      path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'))
    const local = path.join(root, 'local')
    const roaming = path.join(root, 'roaming')
    assert.equal(claudeDesktop.path(context(home, {
      platform: 'win32', env: { LOCALAPPDATA: local, APPDATA: roaming },
    })), path.join(local, 'Claude', 'claude_desktop_config.json'))
    assert.equal(claudeDesktop.path(context(home, { platform: 'win32' })),
      path.join(home, 'AppData', 'Local', 'Claude', 'claude_desktop_config.json'))
    // an XDG override moves the Linux folders
    assert.equal(claudeDesktop.path(context(home, { env: { XDG_CONFIG_HOME: path.join(root, 'xdg') } })),
      path.join(root, 'xdg', 'Claude', 'claude_desktop_config.json'))
  } finally { done() }
})

test('a packaged Desktop gets both sets of folders written', () => {
  const { root, home, done } = scratch()
  try {
    const local = path.join(root, 'local')
    const roaming = path.join(root, 'roaming')
    const pkg = path.join(local, 'Packages', 'Claude_pzs8sxrjxfjjc', 'LocalCache')
    write(path.join(pkg, 'Roaming', 'Claude', 'Local State'), '{}\n')
    const entries = claudeDesktop.apply(context(home, {
      platform: 'win32', env: { LOCALAPPDATA: local, APPDATA: roaming },
    }))
    const files = entries.map(entry => entry.file)
    assert.equal(files.includes(path.join(local, 'Claude', 'claude_desktop_config.json')), true)
    assert.equal(files.includes(path.join(pkg, 'Local', 'Claude', 'claude_desktop_config.json')), true)
    assert.equal(files.includes(path.join(pkg, 'Local', 'Claude-3p', 'configLibrary', `${PROFILE}.json`)), true)
    assert.equal(readJsonc(path.join(pkg, 'Local', 'Claude', 'claude_desktop_config.json')).deploymentMode, '3p')
  } finally { done() }
})

test('detection is its folders (not on Windows), its program, or a wiring already there', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(claudeDesktop.detect(context(home)), false)
    fs.mkdirSync(path.join(home, '.config', 'Claude'), { recursive: true })
    assert.equal(claudeDesktop.detect(context(home)), true)
    // Windows: a folder alone is an uninstall's leftover
    const local = path.join(root, 'local')
    const roaming = path.join(root, 'roaming')
    fs.mkdirSync(path.join(roaming, 'Claude'), { recursive: true })
    assert.equal(claudeDesktop.detect(context(home, {
      platform: 'win32', env: { LOCALAPPDATA: local, APPDATA: roaming },
    })), false)
    write(path.join(local, 'AnthropicClaude', 'claude.exe'), '')
    assert.equal(claudeDesktop.detect(context(home, {
      platform: 'win32', env: { LOCALAPPDATA: local, APPDATA: roaming },
    })), true)
    // one already on magpie stays listed
    write(path.join(local, 'Claude-3p', 'configLibrary', '_meta.json'),
      JSON.stringify({ entries: [{ id: PROFILE, name: 'magpie' }] }))
    fs.rmSync(path.join(local, 'AnthropicClaude'), { recursive: true, force: true })
    assert.equal(claudeDesktop.detect(context(home, {
      platform: 'win32', env: { LOCALAPPDATA: local, APPDATA: roaming },
    })), true)
  } finally { done() }
})
