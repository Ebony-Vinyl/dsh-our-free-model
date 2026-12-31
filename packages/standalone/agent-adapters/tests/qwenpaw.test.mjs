import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig } from '../../../local-hub/agents/formats.mjs'
import { qwenpaw, qwenpawPath, qwenpawProviderPath, qwenpawSecret, qwenpawWorking } from '../adapters/qwenpaw.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')

const scratch = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-qwenpaw-'))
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

const plain = value => JSON.parse(JSON.stringify(value))
const read = file => plain(parseConfig(fs.readFileSync(file, 'utf8'), 'json'))
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

const agentJson = (home) => ({
  name: 'default',
  active_model: { provider_id: 'own/models', model: 'one' },
  thinking_level: 'low',
  fallback_models: [{ provider_id: 'own', model: 'two' }],
})

test('connect writes magpie\'s provider and the agent\'s active model; disconnect removes the provider', () => {
  const { home, done } = scratch()
  try {
    const agent = qwenpawPath(context(home))
    const provider = qwenpawProviderPath(context(home))
    assert.equal(agent, path.join(home, '.qwenpaw', 'workspaces', 'default', 'agent.json'))
    assert.equal(provider, path.join(home, '.qwenpaw.secret', 'providers', 'custom', 'magpie.json'))
    write(agent, `${JSON.stringify(agentJson(home), null, 2)}\n`)

    const entries = qwenpaw.apply(context(home))
    assert.deepEqual(entries.map(entry => entry.file), [agent, provider])
    assert.equal(entries[1].before.existed, false)

    const value = read(agent)
    assert.deepEqual(value.active_model, { provider_id: 'magpie', model: 'relay/glm-4.6' })
    assert.equal(value.thinking_level, 'low')
    assert.deepEqual(value.fallback_models, [{ provider_id: 'own', model: 'two' }])

    assert.deepEqual(read(provider), {
      enabled: true,
      support_model_discovery: false,
      support_connection_check: false,
      models: [],
      generate_kwargs: {},
      custom_headers: {},
      snapshot_schema_version: 2,
      id: 'magpie',
      name: 'magpie',
      base_url: 'http://127.0.0.1:8787/v1',
      chat_model: 'OpenAIChatModel',
      is_custom: true,
      api_key: testKey,
      extra_models: [{
        id: 'relay/glm-4.6',
        name: 'relay/glm-4.6',
        source: 'user',
        supports_image: false,
        supports_multimodal: false,
        supports_tool_calling: true,
      }],
    })

    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.existsSync(provider), false)
  } finally { done() }
})

test('the user\'s keys in magpie\'s provider and a model\'s own overrides stay', () => {
  const { home, done } = scratch()
  try {
    const agent = qwenpawPath(context(home))
    const provider = qwenpawProviderPath(context(home))
    write(agent, `${JSON.stringify(agentJson(home), null, 2)}\n`)
    const original = `${JSON.stringify({
      id: 'magpie',
      name: 'magpie',
      base_url: 'http://old',
      api_key: 'ENC:old',
      chat_model: 'OpenAIChatModel',
      is_custom: true,
      custom_headers: { 'X-Test': '1' },
      generate_kwargs: { temperature: 0 },
      extra_models: [
        {
          id: 'relay/glm-4.6',
          max_input_length: 200000,
          config_overrides: ['max_output_length'],
          max_output_length: 32000,
        },
        { id: 'old/gone', name: 'Old' },
      ],
    }, null, 2)}\n`
    write(provider, original)

    qwenpaw.apply(context(home))
    const value = read(provider)
    assert.equal(value.base_url, 'http://127.0.0.1:8787/v1')
    assert.equal(value.api_key, testKey)
    assert.deepEqual(value.custom_headers, { 'X-Test': '1' })
    assert.deepEqual(value.generate_kwargs, { temperature: 0 })
    assert.equal(value.extra_models.length, 1)
    const model = value.extra_models[0]
    assert.equal(model.max_input_length, 200000)
    assert.equal(model.max_output_length, 32000)
    assert.deepEqual(model.config_overrides, ['max_output_length'])
    assert.equal(model.base_url, undefined)
  } finally { done() }
})

test('a legacy ~/.copaw is the working folder; .env moves the secret folder', () => {
  const { root, home, done } = scratch()
  try {
    write(path.join(home, '.copaw', 'config.json'), '{}\n')
    assert.equal(qwenpawWorking(context(home)), path.join(home, '.copaw'))
    assert.equal(qwenpawSecret(context(home), path.join(home, '.copaw')), path.join(home, '.copaw.secret'))

    const work = path.join(root, 'work')
    const secret = path.join(root, 'secret')
    write(path.join(work, '.env'), `# mine\nexport QWENPAW_SECRET_DIR="${secret}"\n`)
    assert.equal(qwenpawWorking(context(home, { env: { QWENPAW_WORKING_DIR: work } })), work)
    assert.equal(qwenpawSecret(context(home, { env: { QWENPAW_WORKING_DIR: work } }), work), secret)
    assert.equal(qwenpawSecret(context(home, { env: { QWENPAW_SECRET_DIR: '~/keys' } }), work), path.join(home, 'keys'))
  } finally { done() }
})

test('an agent on another backend, and one QwenPaw has not written yet, are refused', () => {
  const { home, done } = scratch()
  try {
    const agent = qwenpawPath(context(home))
    assert.throws(() => qwenpaw.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_UNSUPPORTED')
    assert.equal(fs.existsSync(qwenpawProviderPath(context(home))), false)

    write(agent, `${JSON.stringify({ ...agentJson(home), backend: 'acp' }, null, 2)}\n`)
    assert.throws(() => qwenpaw.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_UNSUPPORTED')
  } finally { done() }
})

test('a malformed agent.json or provider file is refused byte-identical', () => {
  const { home, done } = scratch()
  try {
    const agent = qwenpawPath(context(home))
    const broken = '{"active_model": \n'
    write(agent, broken)
    assert.throws(() => qwenpaw.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(agent, 'utf8'), broken)

    write(agent, `${JSON.stringify(agentJson(home), null, 2)}\n`)
    const provider = qwenpawProviderPath(context(home))
    write(provider, '[1, 2]\n')
    assert.throws(() => qwenpaw.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(provider, 'utf8'), '[1, 2]\n')
  } finally { done() }
})

test('detection uses the agent file, the working folder or the binary on PATH', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(qwenpaw.detect(context(home)), false)
    write(qwenpawPath(context(home)), '{}\n')
    assert.equal(qwenpaw.detect(context(home)), true)

    const bare = path.join(root, 'bare')
    const bin = path.join(bare, 'bin')
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, 'qwenpaw'), '')
    assert.equal(qwenpaw.detect(context(home, { home: bare, env: { PATH: bin } })), true)
  } finally { done() }
})

test('connecting twice over the same files writes the same bytes', () => {
  const { home, done } = scratch()
  try {
    const agent = qwenpawPath(context(home))
    const provider = qwenpawProviderPath(context(home))
    write(agent, `${JSON.stringify(agentJson(home), null, 2)}\n`)
    qwenpaw.apply(context(home))
    const firstAgent = fs.readFileSync(agent, 'utf8')
    const firstProvider = fs.readFileSync(provider, 'utf8')
    qwenpaw.apply(context(home))
    assert.equal(fs.readFileSync(agent, 'utf8'), firstAgent)
    assert.equal(fs.readFileSync(provider, 'utf8'), firstProvider)
  } finally { done() }
})
