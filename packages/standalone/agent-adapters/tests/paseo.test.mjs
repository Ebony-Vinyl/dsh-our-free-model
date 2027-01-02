import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { claudeSpelled, paseo, paseoDir, paseoPath } from '../adapters/paseo.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')

const scratch = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-paseo-'))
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

const fixture = {
  version: 1,
  daemon: { listen: '127.0.0.1:6767' },
  agents: {
    providers: {
      claude: { additionalModels: [{ id: 'mine/x', label: 'Mine' }], env: { A: 'b' } },
      codex: { enabled: true },
    },
  },
}

test('connect appends a marked model and keeps the user\'s entries and keys', () => {
  const { home, done } = scratch()
  try {
    const file = paseoPath(context(home))
    write(file, fixture)
    const entries = paseo.apply(context(home))

    const doc = read(file)
    assert.deepEqual(doc.daemon, { listen: '127.0.0.1:6767' })
    assert.deepEqual(doc.agents.providers.claude.env, { A: 'b' })
    assert.equal(doc.agents.providers.codex.enabled, true)
    assert.deepEqual(doc.agents.providers.claude.additionalModels, [
      { id: 'mine/x', label: 'Mine' },
      { id: 'deepseek/pro', label: 'deepseek/pro', description: 'via magpie' },
    ])

    restoreFile(entries[0].before)
    assert.deepEqual(read(file), fixture)
  } finally { done() }
})

test('a second connect replaces magpie\'s entry instead of stacking it', () => {
  const { home, done } = scratch()
  try {
    const file = paseoPath(context(home))
    write(file, fixture)
    paseo.apply(context(home))
    const entries = paseo.apply(context(home))
    const list = read(file).agents.providers.claude.additionalModels
    assert.deepEqual(list.map(entry => entry.id), ['mine/x', 'deepseek/pro'])
    // the second apply snapshotted the one-model file; restore both levels
    restoreFile(entries[0].before)
    const again = read(file).agents.providers.claude.additionalModels
    assert.deepEqual(again.map(entry => entry.id), ['mine/x', 'deepseek/pro'])
  } finally { done() }
})

test('a malformed file or list is refused byte-identical', () => {
  const { home, done } = scratch()
  try {
    const file = paseoPath(context(home))
    const broken = '{ "agents": '
    write(file, broken)
    assert.throws(() => paseo.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(file, 'utf8'), broken)

    const badList = `${JSON.stringify({ agents: { providers: { claude: { additionalModels: {} } } } }, null, 2)}\n`
    write(file, badList)
    assert.throws(() => paseo.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_SCHEMA')
    assert.equal(fs.readFileSync(file, 'utf8'), badList)
  } finally { done() }
})

test('PASEO_HOME moves the folder; detection is the folder', () => {
  const { root, home, done } = scratch()
  try {
    const custom = path.join(root, 'paseo')
    assert.equal(paseoDir(context(home, { env: { PASEO_HOME: custom } })), custom)
    assert.equal(paseoDir(context(home)), path.join(home, '.paseo'))
    assert.equal(paseo.detect(context(home)), false)
    fs.mkdirSync(path.join(home, '.paseo'), { recursive: true })
    assert.equal(paseo.detect(context(home)), true)
  } finally { done() }
})

test('a dotted Claude version is spelled as Claude Code reads it', () => {
  assert.equal(claudeSpelled('anthropic/claude-sonnet-4.5'), 'anthropic/claude-sonnet-4-5')
  assert.equal(claudeSpelled('deepseek/pro'), 'deepseek/pro')
})
