import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dsh } from '../adapters/dsh.mjs'
import { findPatchItem, getIn, loadYaml, patchItems, yamlGet } from '../adapters/dsh.mjs'
import { restoreFile } from '../helpers.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-dsh-'))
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
const restoreAll = entries => {
  for (const entry of [...entries].reverse()) restoreFile(entry.before)
}
const scalarOf = node => (node && node.kind === 'scalar' ? node.value.replace(/^['"]|['"]$/g, '') : null)
const itemOf = (doc, id) => findPatchItem(doc, id)?.node ?? null
const at = (doc, id, keys) => scalarOf(getIn(itemOf(doc, id), keys))

const PROFILE = `# a comment of the user's
- id: user-thing
  config:
    keep: me
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      mine:
        displayName: Mine
        api: openai-completions
        baseURL: http://example.invalid/v1
        models:
          - id: mine/one
            name: One
      magpie:
        displayName: Old magpie
        api: openai-completions
        baseURL: http://127.0.0.1:8787/v1
        streamIdleTimeoutMs: 1234
        models:
          - id: relay/glm-4.6
            name: relay/glm-4.6
            compat:
              forceAdaptiveThinking: true
- id: agent-default-model
  config:
    provider: magpie
    model: "relay/old"
`

test('connect writes the route and the start; disconnect restores the bytes', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.dsh', 'profiles', 'web', 'cordis.patch.yml')
    write(file, PROFILE)
    const settingsFile = path.join(home, '.dsh', 'settings.yaml')
    const settingsText = 'theme: dark\nagent-default-model:\n  provider: deepseek-official\n  model: deepseek-flash\n'
    write(settingsFile, settingsText)
    const entries = dsh.apply(context(home))
    const byFile = new Map(entries.map(entry => [entry.file, entry]))
    assert.equal(byFile.get(file).before.existed, true)
    assert.equal(Buffer.from(byFile.get(file).before.bytes, 'base64').toString(), PROFILE)

    const doc = loadYaml(file)
    const providers = getIn(itemOf(doc, 'llm-pi-ai'), ['config', 'providers'])
    assert.deepEqual(providers.entries.map(entry => entry.key), ['mine', 'magpie'])
    const provider = getIn(itemOf(doc, 'llm-pi-ai'), ['config', 'providers', 'magpie'])
    const field = key => at(doc, 'llm-pi-ai', ['config', 'providers', 'magpie', key])
    assert.equal(field('displayName'), 'Magpie')
    assert.equal(field('apiKeyEnv'), 'MAGPIE_GATEWAY_KEY')
    assert.equal(field('api'), 'openai-completions')
    assert.equal(field('baseURL'), 'http://127.0.0.1:8787/v1')
    assert.equal(field('streamIdleTimeoutMs'), '1234')
    assert.deepEqual(provider.entries.map(entry => entry.key),
      ['displayName', 'apiKeyEnv', 'api', 'baseURL', 'models', 'streamIdleTimeoutMs'])
    const models = getIn(itemOf(doc, 'llm-pi-ai'), ['config', 'providers', 'magpie', 'models'])
    assert.equal(models.items.length, 1)
    const items = fs.readFileSync(file, 'utf8')
    assert.match(items, /- id: user-thing/)
    assert.match(items, /# a comment of the user's/)
    assert.match(items, /mine\/one/)
    assert.match(items, /forceAdaptiveThinking: true/)
    assert.doesNotMatch(items, /relay\/old/)

    const startDoc = loadYaml(file)
    assert.deepEqual(patchItems(startDoc).map(entry => entry.id),
      ['user-thing', 'llm-pi-ai', 'agent-default-model'])
    const start = startDoc.root.items.at(-1)
    assert.equal(startDoc.lines[start.start], '- id: agent-default-model # magpie')
    assert.equal(at(startDoc, 'agent-default-model', ['config', 'provider']), 'magpie')
    assert.equal(at(startDoc, 'agent-default-model', ['config', 'model']), 'relay/glm-4.6')
    const settings = loadYaml(settingsFile)
    assert.equal(yamlGet(settings, ['agent-default-model']), null)
    assert.equal(scalarOf(yamlGet(settings, ['theme'])), 'dark')
    assert.equal(scalarOf(yamlGet(settings, ['llm-pi-ai', 'providers', 'magpie', 'apiKeyEnv'])), 'MAGPIE_GATEWAY_KEY')

    assert.equal(fs.readFileSync(path.join(home, '.dsh', '.env'), 'utf8'), 'MAGPIE_GATEWAY_KEY=gw-key\n')
    const creds = loadYaml(path.join(home, '.dsh', '.credentials.yaml'))
    assert.equal(scalarOf(yamlGet(creds, ['version'])), '1')
    assert.equal(scalarOf(yamlGet(creds, ['refs', 'MAGPIE_GATEWAY_KEY'])), 'gw-key')

    restoreAll(entries)
    assert.equal(fs.readFileSync(file, 'utf8'), PROFILE)
    assert.equal(fs.readFileSync(settingsFile, 'utf8'), settingsText)
    assert.equal(fs.existsSync(path.join(home, '.dsh', '.env')), false)
    assert.equal(fs.existsSync(path.join(home, '.dsh', '.credentials.yaml')), false)
  } finally { done() }
})

test('a home with no profile gets the web profile, settings.yaml and the key; disconnect removes them', () => {
  const { home, done } = scratch()
  try {
    const entries = dsh.apply(context(home))
    const file = path.join(home, '.dsh', 'profiles', 'web', 'cordis.patch.yml')
    assert.equal(fs.existsSync(file), true)
    const doc = loadYaml(file)
    assert.equal(doc.root.kind, 'seq')
    assert.equal(doc.root.items.length, 2)
    assert.equal(at(doc, 'agent-default-model', ['config', 'model']), 'relay/glm-4.6')
    assert.equal(at(doc, 'llm-pi-ai', ['config', 'providers', 'magpie', 'baseURL']),
      'http://127.0.0.1:8787/v1')
    const settings = loadYaml(path.join(home, '.dsh', 'settings.yaml'))
    assert.equal(scalarOf(yamlGet(settings, ['llm-pi-ai', 'providers', 'magpie', 'baseURL'])),
      'http://127.0.0.1:8787/v1')
    assert.equal(scalarOf(yamlGet(settings, ['llm-pi-ai', 'providers', 'magpie', 'apiKeyEnv'])),
      'MAGPIE_GATEWAY_KEY')
    restoreAll(entries)
    assert.equal(fs.existsSync(file), false)
    assert.equal(fs.existsSync(path.join(home, '.dsh', 'settings.yaml')), false)
    assert.equal(fs.existsSync(path.join(home, '.dsh', '.env')), false)
    assert.equal(fs.existsSync(path.join(home, '.dsh', '.credentials.yaml')), false)
  } finally { done() }
})

test('a malformed patch list is refused and nothing is written', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.dsh', 'profiles', 'web', 'cordis.patch.yml')
    const broken = '- id: llm-pi-ai\n  config:\n   providers:\n     magpie: {\n'
    write(file, broken)
    assert.throws(() => dsh.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_UNSUPPORTED'
      || error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(file, 'utf8'), broken)
    assert.equal(fs.existsSync(path.join(home, '.dsh', '.env')), false)
    assert.equal(fs.existsSync(path.join(home, '.dsh', 'settings.yaml')), false)
  } finally { done() }
})

test('a user key under another name and a user route survive a second connect', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.dsh', 'profiles', 'web', 'cordis.patch.yml')
    write(file, PROFILE)
    dsh.apply(context(home))
    const once = fs.readFileSync(file, 'utf8')
    dsh.apply(context(home, { model: 'relay/other' }))
    const twice = fs.readFileSync(file, 'utf8')
    const doc = loadYaml(file)
    assert.equal(doc.root.items.length, 3)
    assert.equal(at(doc, 'agent-default-model', ['config', 'model']), 'relay/other')
    assert.match(twice, /mine\/one/)
    assert.match(twice, /displayName: Mine/)
    assert.equal(twice.match(/streamIdleTimeoutMs/g).length, 1)
    assert.notEqual(once, twice)
  } finally { done() }
})

test('a pre-0.1.5 home (config.yaml, no profiles) is refused, not guessed', () => {
  const { home, done } = scratch()
  try {
    const legacy = path.join(home, '.dsh', 'config.yaml')
    write(legacy, '- id: agent-loop\n  config:\n    agents:\n      - id: main\n')
    assert.throws(() => dsh.apply(context(home)), error => error.code === 'ADAPTER_UNSUPPORTED')
    assert.equal(fs.readFileSync(legacy, 'utf8'), '- id: agent-loop\n  config:\n    agents:\n      - id: main\n')
    assert.equal(fs.existsSync(path.join(home, '.dsh', 'profiles')), false)
  } finally { done() }
})

test('the home patch layer is mirrored only where it already carries magpie\'s entries', () => {
  const { home, done } = scratch()
  try {
    const profile = path.join(home, '.dsh', 'profiles', 'web', 'cordis.patch.yml')
    const device = path.join(home, '.dsh', 'cordis.patch.yml')
    write(profile, PROFILE)
    const homeText = `- id: llm-pi-ai
  config:
    providers:
      magpie:
        baseURL: http://old/v1
- id: other
  config:
    keep: me
`
    write(device, homeText)
    const entries = dsh.apply(context(home))
    const doc = loadYaml(device)
    assert.equal(at(doc, 'llm-pi-ai', ['config', 'providers', 'magpie', 'baseURL']), 'http://127.0.0.1:8787/v1')
    assert.equal(at(doc, 'llm-pi-ai', ['config', 'providers', 'magpie', 'apiKeyEnv']), 'MAGPIE_GATEWAY_KEY')
    assert.match(fs.readFileSync(device, 'utf8'), /keep: me/)
    assert.equal(findPatchItem(doc, 'agent-default-model'), null)
    restoreAll(entries)
    assert.equal(fs.readFileSync(device, 'utf8'), homeText)
  } finally { done() }
})

test('the path and the detection follow DSH_HOME and the profiles', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(dsh.path(context(home)), path.join(home, '.dsh', 'profiles', 'web', 'cordis.patch.yml'))
    assert.equal(dsh.detect(context(home)), false)
    const custom = path.join(root, 'custom')
    write(path.join(custom, 'profiles', 'desktop', 'cordis.patch.yml'), '[]\n')
    assert.equal(dsh.path(context(home, { env: { DSH_HOME: custom } })),
      path.join(custom, 'profiles', 'desktop', 'cordis.patch.yml'))
    assert.equal(dsh.detect(context(home, { env: { DSH_HOME: custom } })), true)
    write(path.join(home, '.dsh', 'config.yaml'), '')
    assert.equal(dsh.detect(context(home)), true)
  } finally { done() }
})
