import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dsbot, dsbotHome } from '../adapters/dsbot.mjs'
import { findPatchItem, getIn, loadYaml, patchItems } from '../adapters/dsh.mjs'
import { restoreFile } from '../helpers.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-dsbot-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const context = (home, extra = {}) => ({
  home,
  env: {},
  platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:8787', key: 'gw-key' },
  model: 'relay/glm-4.6',
  ...extra,
})
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}
const scalarOf = node => (node && node.kind === 'scalar' ? node.value.replace(/^['"]|['"]$/g, '') : null)
const at = (doc, id, keys) => scalarOf(getIn(findPatchItem(doc, id)?.node ?? null, keys))

test('connect wires the app profile at DS_BOT_HOME; disconnect restores it', () => {
  const { root, home, done } = scratch()
  try {
    const dir = path.join(root, 'data')
    const file = path.join(dir, 'profiles', 'ds-bot', 'cordis.patch.yml')
    const original = '- id: the-user\n  config:\n    nested:\n      a: 1\n'
    write(file, original)
    const entries = dsbot.apply(context(home, { env: { DS_BOT_HOME: dir } }))
    const doc = loadYaml(file)
    assert.deepEqual(patchItems(doc).map(item => item.id), ['the-user', 'llm-pi-ai', 'agent-default-model'])
    assert.equal(at(doc, 'llm-pi-ai', ['config', 'providers', 'magpie', 'apiKeyEnv']), 'MAGPIE_GATEWAY_KEY')
    assert.equal(at(doc, 'llm-pi-ai', ['config', 'providers', 'magpie', 'baseURL']), 'http://127.0.0.1:8787/v1')
    assert.equal(at(doc, 'agent-default-model', ['config', 'provider']), 'magpie')
    assert.equal(at(doc, 'agent-default-model', ['config', 'model']), 'relay/glm-4.6')
    assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), 'MAGPIE_GATEWAY_KEY=gw-key\n')
    assert.equal(fs.existsSync(path.join(dir, 'profiles', 'web')), false)
    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.readFileSync(file, 'utf8'), original)
    assert.equal(fs.existsSync(path.join(dir, '.env')), false)
  } finally { done() }
})

test('locations.json names the data folder; an unreadable one leaves it unknown', () => {
  const { root, home, done } = scratch()
  try {
    const shell = path.join(root, 'shell')
    const data = path.join(root, 'elsewhere')
    write(path.join(shell, 'locations.json'), JSON.stringify({ dataDir: data }))
    const ctx = context(home, { env: { DS_BOT_SHELL_DATA: shell } })
    assert.deepEqual(dsbotHome(ctx), { dir: data, known: true })
    assert.equal(dsbot.path(ctx), path.join(data, 'profiles', 'ds-bot', 'cordis.patch.yml'))
    assert.equal(dsbot.detect(ctx), false)

    write(path.join(shell, 'locations.json'), '{ not json')
    assert.deepEqual(dsbotHome(ctx), { dir: '', known: false })
    assert.throws(() => dsbot.apply(ctx), error => error.code === 'ADAPTER_PATH_UNAVAILABLE')
    assert.equal(fs.existsSync(path.join(shell, '.env')), false)
  } finally { done() }
})

test('without locations.json the home is ~/.ds-bot, and the legacy folder is used only while DS Bot has none', () => {
  const { root, home, done } = scratch()
  try {
    const config = path.join(root, 'config')
    const ctx = context(home, { platform: 'linux', env: { XDG_CONFIG_HOME: config } })
    assert.deepEqual(dsbotHome(ctx), { dir: path.join(home, '.ds-bot'), known: true })
    fs.mkdirSync(path.join(config, 'DeepSeek Bot'), { recursive: true })
    assert.deepEqual(dsbotHome(ctx), { dir: path.join(home, '.ds-bot'), known: true })
    fs.mkdirSync(path.join(config, 'DS Bot'), { recursive: true })
    write(path.join(config, 'DS Bot', 'locations.json'), JSON.stringify({ dataDir: path.join(root, 'd') }))
    assert.deepEqual(dsbotHome(ctx), { dir: path.join(root, 'd'), known: true })
  } finally { done() }
})

test('detection reads the data folder, its locations.json or the booted profile', () => {
  const { root, home, done } = scratch()
  try {
    const dir = path.join(root, 'data')
    assert.equal(dsbot.detect(context(home, { env: { DS_BOT_HOME: dir } })), false)
    write(path.join(dir, 'profiles', 'ds-bot', 'cordis.patch.yml'), '[]\n')
    assert.equal(dsbot.detect(context(home, { env: { DS_BOT_HOME: dir } })), true)
    const other = path.join(root, 'other')
    fs.mkdirSync(other, { recursive: true })
    write(path.join(other, 'locations.json'), '{}')
    assert.equal(dsbot.detect(context(home, { env: { DS_BOT_HOME: other } })), true)
  } finally { done() }
})
