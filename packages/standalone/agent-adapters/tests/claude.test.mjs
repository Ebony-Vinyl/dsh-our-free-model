import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig } from '../../../local-hub/agents/formats.mjs'
import { claude, claudeSpelled } from '../adapters/claude.mjs'
import { restoreFile } from '../helpers.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-claude-'))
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

test('connect writes the gateway, the key and every tier; disconnect restores the bytes', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.claude', 'settings.json')
    const original = `{
  // my own settings stay
  "theme": "dark",
  "env": {"MY_OWN": "1", "ANTHROPIC_MODEL": "claude-opus-4-6",
          "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME": "an old label"}
}
`
    write(file, original)
    const entries = claude.apply(context(home))
    assert.equal(entries.length, 1)
    assert.equal(entries[0].file, file)
    assert.equal(entries[0].format, 'jsonc')
    assert.deepEqual(entries[0].before, { path: file, existed: true, bytes: Buffer.from(original).toString('base64') })

    const value = readJsonc(file)
    assert.equal(value.model, 'sonnet')
    assert.equal(value.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8787')
    assert.equal(value.env.ANTHROPIC_AUTH_TOKEN, 'gw-key')
    assert.equal(value.env.ANTHROPIC_SMALL_FAST_MODEL, 'relay/glm-4.6')
    assert.equal(value.env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'relay/glm-4.6')
    assert.equal(value.env.ANTHROPIC_DEFAULT_SONNET_MODEL, 'relay/glm-4.6')
    assert.equal(value.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'relay/glm-4.6')
    assert.equal('ANTHROPIC_DEFAULT_FABLE_MODEL' in value.env, false)
    assert.equal('ANTHROPIC_MODEL' in value.env, false)
    assert.equal('CLAUDE_CODE_SUBAGENT_MODEL' in value.env, false)
    // a label written for another model goes with it
    assert.equal('ANTHROPIC_DEFAULT_SONNET_MODEL_NAME' in value.env, false)
    assert.equal(value.env.MY_OWN, '1')
    assert.equal(value.theme, 'dark')
    assert.match(fs.readFileSync(file, 'utf8'), /\/\/ my own settings stay/)

    restoreFile(entries[0].before)
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  } finally { done() }
})

test('a fresh connect creates settings.json; disconnect deletes it', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.claude', 'settings.json')
    const entries = claude.apply(context(home))
    assert.equal(entries.length, 1)
    assert.equal(entries[0].before.existed, false)
    assert.equal(fs.existsSync(file), true)
    restoreFile(entries[0].before)
    assert.equal(fs.existsSync(file), false)
    // Claude Code's own state file is left alone: a byte restore of it would
    // put back what it wrote while connected
    assert.equal(fs.existsSync(path.join(home, '.claude.json')), false)
  } finally { done() }
})

test('a malformed settings file is refused before any file is written', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.claude', 'settings.json')
    const broken = '{"theme": "dark",\n'
    write(file, broken)
    assert.throws(() => claude.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(file, 'utf8'), broken)
    assert.equal(fs.existsSync(path.join(home, '.claude.json')), false)
  } finally { done() }
})

test("the user's own endpoint and token are replaced while connected and put back by the snapshot", () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.claude', 'settings.json')
    const original = JSON.stringify({
      model: 'claude-sonnet-4-6',
      env: {
        ANTHROPIC_BASE_URL: 'https://relay.example',
        ANTHROPIC_AUTH_TOKEN: 'their-token',
        CLAUDE_CODE_SUBAGENT_MODEL: 'claude-haiku-4-5',
      },
    }, null, 2) + '\n'
    write(file, original)
    const entries = claude.apply(context(home))
    const value = readJsonc(file)
    assert.equal(value.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8787')
    assert.equal(value.env.ANTHROPIC_AUTH_TOKEN, 'gw-key')
    assert.equal('CLAUDE_CODE_SUBAGENT_MODEL' in value.env, false)
    restoreFile(entries[0].before)
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  } finally { done() }
})

test('the config path follows an absolute CLAUDE_CONFIG_DIR', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(claude.path(context(home)), path.join(home, '.claude', 'settings.json'))
    const custom = path.join(root, 'custom')
    assert.equal(claude.path(context(home, { env: { CLAUDE_CONFIG_DIR: custom } })),
      path.join(custom, 'settings.json'))
    // a relative one is ignored, as appdir.Getenv does
    assert.equal(claude.path(context(home, { env: { CLAUDE_CONFIG_DIR: 'relative' } })),
      path.join(home, '.claude', 'settings.json'))
    const entries = claude.apply(context(home, { env: { CLAUDE_CONFIG_DIR: custom } }))
    assert.equal(entries.length, 1)
    assert.equal(entries[0].file, path.join(custom, 'settings.json'))
    assert.equal(readJsonc(path.join(custom, 'settings.json')).model, 'sonnet')
  } finally { done() }
})

test('detection uses the settings file, the folder without its sign-in, or the binary on PATH', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(claude.detect(context(home)), false)
    const bin = path.join(root, 'bin')
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, 'claude'), '')
    assert.equal(claude.detect(context(home, { env: { PATH: bin } })), true)
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
    assert.equal(claude.detect(context(home)), true)
    fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true })
    // a folder holding only the sign-in a CLI left is no sign of it
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
    fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{}')
    assert.equal(claude.detect(context(home)), false)
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{}\n')
    assert.equal(claude.detect(context(home)), true)
  } finally { done() }
})

test('the model is written as OFM names it: no respelling without the served list', () => {
  // Go's ClaudeSpelled needs the served ids; a dashed id OFM does not serve
  // would fail every request, so the id is left as it is
  assert.equal(claudeSpelled('relay/claude-opus-4.6-us'), 'relay/claude-opus-4.6-us')
  assert.equal(claudeSpelled('claude-sonnet-5-5[1m]'), 'claude-sonnet-5-5[1m]')
  assert.equal(claudeSpelled('deepseek/pro'), 'deepseek/pro')
})
