import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig } from '../../../local-hub/agents/formats.mjs'
import { astrbot, astrbotDir, astrbotPath, astrbotRoot } from '../adapters/astrbot.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')
const BOM = Buffer.from([0xef, 0xbb, 0xbf])

const scratch = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-astrbot-'))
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

const base = {
  provider_sources: [
    {
      id: 'openai',
      provider: 'openai',
      type: 'openai_chat_completion',
      provider_type: 'chat_completion',
      enable: true,
      key: ['sk-mine'],
      api_base: 'https://api.openai.com/v1',
    },
  ],
  provider: [
    { id: 'openai/gpt-5', enable: true, provider_source_id: 'openai', model: 'gpt-5', modalities: ['text'] },
  ],
  agent_runner: { config: { model: { provider_id: 'openai/gpt-5' } } },
  dashboard: { username: 'me' },
}

test('connect appends magpie\'s source and model, keeps the BOM, and disconnect restores the bytes', () => {
  const { home, done } = scratch()
  try {
    const file = astrbotPath(context(home))
    assert.equal(file, path.join(home, '.astrbot', 'data', 'cmd_config.json'))
    const original = Buffer.concat([BOM, Buffer.from(`${JSON.stringify(base, null, 2)}\n`)])
    write(file, original)

    const entries = astrbot.apply(context(home))
    assert.deepEqual(entries.map(entry => entry.file), [file])
    assert.deepEqual(entries[0].before.bytes, original.toString('base64'))

    const raw = fs.readFileSync(file)
    assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf])
    const value = read(file)
    assert.deepEqual(value.provider_sources.map(source => source.id), ['openai', 'magpie'])
    const source = value.provider_sources[1]
    assert.equal(source.provider, 'openai')
    assert.equal(source.type, 'openai_chat_completion')
    assert.equal(source.provider_type, 'chat_completion')
    assert.equal(source.enable, true)
    assert.deepEqual(source.key, [testKey])
    assert.equal(source.api_base, 'http://127.0.0.1:8787/v1')
    assert.equal(source.timeout, 120)
    assert.equal(source.proxy, '')
    assert.deepEqual(source.custom_headers, {})

    assert.deepEqual(value.provider.map(item => item.id), ['openai/gpt-5', 'magpie/relay/glm-4.6'])
    assert.deepEqual(value.provider[1], {
      id: 'magpie/relay/glm-4.6',
      enable: true,
      provider_source_id: 'magpie',
      model: 'relay/glm-4.6',
      modalities: ['text', 'tool_use'],
      custom_extra_body: {},
      max_context_tokens: 0,
    })
    assert.equal(value.agent_runner.config.model.provider_id, 'magpie/relay/glm-4.6')
    assert.deepEqual(value.dashboard, { username: 'me' })

    restoreFile(entries[0].before)
    assert.deepEqual(fs.readFileSync(file), original)
  } finally { done() }
})

test('a file from before agent_runner names the pick in provider_settings', () => {
  const { home, done } = scratch()
  try {
    const file = astrbotPath(context(home))
    write(file, `${JSON.stringify({
      provider_sources: [],
      provider: [],
      provider_settings: { default_provider_id: 'openai/gpt-5' },
    }, null, 2)}\n`)
    astrbot.apply(context(home))
    const value = read(file)
    assert.equal(value.provider_settings.default_provider_id, 'magpie/relay/glm-4.6')
    assert.equal(Object.hasOwn(value, 'agent_runner'), false)
  } finally { done() }
})

test('what the user changed in magpie\'s own entries stays', () => {
  const { home, done } = scratch()
  try {
    const file = astrbotPath(context(home))
    const mine = {
      ...base,
      provider_sources: [
        ...base.provider_sources,
        {
          id: 'magpie',
          provider: 'openai',
          type: 'openai_chat_completion',
          provider_type: 'chat_completion',
          enable: false,
          key: ['old-key'],
          api_base: 'http://old',
          timeout: 30,
          proxy: 'http://proxy.test',
          custom_headers: { 'X-Test': '1' },
        },
      ],
      provider: [
        ...base.provider,
        {
          id: 'magpie/relay/glm-4.6',
          enable: false,
          provider_source_id: 'magpie',
          model: 'relay/glm-4.6',
          modalities: ['text'],
          custom_extra_body: { temperature: 0 },
          max_context_tokens: 4096,
        },
      ],
    }
    write(file, `${JSON.stringify(mine, null, 2)}\n`)
    astrbot.apply(context(home))
    const value = read(file)
    const source = value.provider_sources.find(item => item.id === 'magpie')
    assert.equal(source.enable, false)
    assert.equal(source.timeout, 30)
    assert.equal(source.proxy, 'http://proxy.test')
    assert.deepEqual(source.custom_headers, { 'X-Test': '1' })
    assert.deepEqual(source.key, [testKey])
    assert.equal(source.api_base, 'http://127.0.0.1:8787/v1')
    const model = value.provider.find(item => item.id === 'magpie/relay/glm-4.6')
    assert.equal(model.enable, false)
    assert.deepEqual(model.custom_extra_body, { temperature: 0 })
    // the window is magpie's to say (astrbotModelOwned), so it is 0 again:
    // AstrBot then looks it up itself
    assert.equal(model.max_context_tokens, 0)
    assert.deepEqual(value.provider_sources.map(item => item.id), ['openai', 'magpie'])
  } finally { done() }
})

test('a file AstrBot has not written yet, and one from before 4.10, are refused', () => {
  const { home, done } = scratch()
  try {
    const file = astrbotPath(context(home))
    assert.throws(() => astrbot.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_UNSUPPORTED')
    assert.equal(fs.existsSync(file), false)

    const old = `${JSON.stringify({ provider_settings: { default_provider_id: 'openai/gpt-5' } }, null, 2)}\n`
    write(file, old)
    assert.throws(() => astrbot.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_UNSUPPORTED')
    assert.equal(fs.readFileSync(file, 'utf8'), old)
  } finally { done() }
})

test('a malformed file is refused byte-identical', () => {
  const { home, done } = scratch()
  try {
    const file = astrbotPath(context(home))
    const broken = '{"provider_sources": [\n'
    write(file, broken)
    assert.throws(() => astrbot.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(file, 'utf8'), broken)
  } finally { done() }
})

test('connecting twice over the same file writes the same bytes', () => {
  const { home, done } = scratch()
  try {
    const file = astrbotPath(context(home))
    write(file, Buffer.concat([BOM, Buffer.from(`${JSON.stringify(base, null, 2)}\n`)]))
    astrbot.apply(context(home))
    const first = fs.readFileSync(file)
    astrbot.apply(context(home))
    assert.deepEqual(fs.readFileSync(file), first)
  } finally { done() }
})

test('the root follows ASTRBOT_ROOT and the folders `astrbot init` leaves', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(astrbotRoot(context(home)), path.join(home, '.astrbot'))
    assert.equal(astrbotPath(context(home, { env: { ASTRBOT_ROOT: path.join(root, 'bot') } })),
      path.join(root, 'bot', 'data', 'cmd_config.json'))
    assert.equal(astrbotRoot(context(home, { env: { ASTRBOT_ROOT: 'relative' } })), path.join(home, '.astrbot'))

    const other = path.join(root, 'second')
    write(path.join(other, '.astrbot'), '')
    assert.equal(astrbotRoot(context(other)), other)

    const clone = path.join(root, 'clone')
    write(path.join(clone, 'astrbot', 'data', 'cmd_config.json'), '{}\n')
    assert.equal(astrbotRoot(context(clone)), path.join(clone, 'astrbot'))

    const titled = path.join(root, 'titled')
    write(path.join(titled, 'AstrBot', '.astrbot'), '')
    // the folder is found case-insensitively where the filesystem is (a
    // Windows run answers the lower-case spelling, as Go does)
    assert.equal(path.basename(astrbotRoot(context(titled))).toLowerCase(), 'astrbot')
    assert.equal(astrbotDir(context(titled)), path.join(astrbotRoot(context(titled)), 'data'))
  } finally { done() }
})

test('an `astrbot init` marker in the home makes the home the root', () => {
  const { home, done } = scratch()
  try {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(path.join(home, '.astrbot'), '')
    assert.equal(astrbotRoot(context(home)), home)
    assert.equal(astrbotDir(context(home)), path.join(home, 'data'))
  } finally { done() }
})

test('detection uses the file, the data folder or the binary on PATH', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(astrbot.detect(context(home)), false)
    write(astrbotPath(context(home)), '{}\n')
    assert.equal(astrbot.detect(context(home)), true)

    const bare = path.join(root, 'bare')
    const bin = path.join(bare, 'bin')
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, 'astrbot'), '')
    assert.equal(astrbot.detect(context(home, { home: bare, env: { PATH: bin } })), true)
  } finally { done() }
})
