import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pencil, pencilDir, pencilPath } from '../adapters/pencil.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')

const scratch = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-pencil-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}

const context = (home, extra = {}) => ({
  home,
  env: {},
  platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:8787/', key: testKey },
  model: 'relay/glm-4.6',
  ...extra,
})

const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`)
}
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'))

const fixture = {
  providers: {
    XXXXX: {
      name: 'XXX',
      baseUrl: 'https://relay.example/v1',
      api: 'openai-responses',
      apiKey: 'user-key',
      models: [{
        id: 'gpt-6-astra',
        name: 'gpt-6-astra',
        reasoning: true,
        input: ['text', 'image'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1000000,
        maxTokens: 1000000,
        compat: {},
      }],
    },
  },
  somethingOfPencils: { kept: true },
}

test('connect writes magpie\'s provider, keeps the user\'s provider and Pencil\'s key', () => {
  const { home, done } = scratch()
  try {
    const file = pencilPath(context(home))
    assert.equal(file, path.join(pencilDir(context(home)), 'models.json'))
    write(file, fixture)
    const entries = pencil.apply(context(home))
    assert.equal(entries[0].before.existed, true)

    const doc = read(file)
    assert.deepEqual(doc.providers.XXXXX, fixture.providers.XXXXX)
    assert.deepEqual(doc.somethingOfPencils, { kept: true })
    const provider = doc.providers.magpie
    assert.equal(provider.name, 'magpie')
    assert.equal(provider.baseUrl, 'http://127.0.0.1:8787/v1')
    assert.equal(provider.api, 'openai-completions')
    assert.equal(provider.apiKey, testKey)
    assert.deepEqual(provider.models, [{
      id: 'relay/glm-4.6',
      name: 'relay/glm-4.6',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 16384,
      compat: {},
    }])

    restoreFile(entries[0].before)
    assert.deepEqual(read(file), fixture)
  } finally { done() }
})

test('a reconnect replaces only magpie\'s provider', () => {
  const { home, done } = scratch()
  try {
    const file = pencilPath(context(home))
    write(file, { providers: { magpie: { name: 'old', models: [] }, other: { name: 'Other' } }, keep: 1 })
    const entries = pencil.apply(context(home))
    const doc = read(file)
    assert.equal(doc.providers.magpie.name, 'magpie')
    assert.equal(doc.providers.other.name, 'Other')
    assert.equal(doc.keep, 1)
    restoreFile(entries[0].before)
    assert.deepEqual(read(file), { providers: { magpie: { name: 'old', models: [] }, other: { name: 'Other' } }, keep: 1 })
  } finally { done() }
})

test('a malformed models.json is refused byte-identical', () => {
  const { home, done } = scratch()
  try {
    const file = pencilPath(context(home))
    for (const broken of ['{ "providers": ', '[]']) {
      write(file, broken)
      assert.throws(() => pencil.apply(context(home)), error => ['ADAPTER_CONFIG_MALFORMED'].includes(error.code))
      assert.equal(fs.readFileSync(file, 'utf8'), broken)
    }
  } finally { done() }
})

test('providers that is not an object is refused', () => {
  const { home, done } = scratch()
  try {
    const file = pencilPath(context(home))
    const broken = '{"providers": []}\n'
    write(file, broken)
    assert.throws(() => pencil.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_SCHEMA')
    assert.equal(fs.readFileSync(file, 'utf8'), broken)
  } finally { done() }
})

test('detection is ~/.pencil', () => {
  const { home, done } = scratch()
  try {
    assert.equal(pencil.detect(context(home)), false)
    fs.mkdirSync(pencilDir(context(home)), { recursive: true })
    assert.equal(pencil.detect(context(home)), true)
  } finally { done() }
})
