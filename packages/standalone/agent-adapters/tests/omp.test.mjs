import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { omp, ompDir } from '../adapters/omp.mjs'
import { getIn, loadYaml, yamlGet } from '../adapters/dsh.mjs'
import { restoreFile } from '../helpers.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-omp-'))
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

test('connect writes the provider and the default role; user fields and providers stay; disconnect restores', () => {
  const { home, done } = scratch()
  try {
    const dir = path.join(home, '.omp', 'agent')
    const modelsFile = path.join(dir, 'models.yml')
    const configFile = path.join(dir, 'config.yml')
    const modelsText = `# mine
providers:
  my-own:
    baseUrl: http://example.invalid/v1
    api: openai-completions
    models:
      - id: mine/one
  magpie:
    baseUrl: http://127.0.0.1:8787/v1
    api: openai-completions
    auth: none
    models:
      - id: relay/old
    modelOverrides:
      relay/old:
        contextWindow: 1000
    headers:
      User-Agent: my-agent/2.0
      X-Mine: 1
`
    const configText = `modelRoles:
  default: my-own/one
  smol: magpie/relay/old
enabledModels:
  - my-own/one
  - magpie/relay/old
advisor:
  enabled: false
`
    write(modelsFile, modelsText)
    write(configFile, configText)
    const entries = omp.apply(context(home))
    assert.deepEqual(entries.map(entry => entry.file).sort(), [configFile, modelsFile].sort())

    const models = loadYaml(modelsFile)
    const provider = getIn(models.root, ['providers', 'magpie'])
    assert.deepEqual(provider.entries.map(entry => entry.key),
      ['baseUrl', 'api', 'apiKey', 'headers', 'models', 'modelOverrides'])
    assert.equal(scalarOf(getIn(models.root, ['providers', 'magpie', 'baseUrl'])), 'http://127.0.0.1:8787/v1')
    assert.equal(scalarOf(getIn(models.root, ['providers', 'magpie', 'apiKey'])), 'gw-key')
    assert.equal(scalarOf(getIn(models.root, ['providers', 'magpie', 'headers', 'User-Agent'])), 'my-agent/2.0')
    assert.equal(scalarOf(getIn(models.root, ['providers', 'magpie', 'headers', 'X-Mine'])), '1')
    const modelsSeq = getIn(models.root, ['providers', 'magpie', 'models'])
    assert.equal(modelsSeq.items.length, 1)
    assert.equal(JSON.stringify(getIn(models.root, ['providers', 'magpie', 'modelOverrides']).entries.length), '1')
    assert.equal(scalarOf(getIn(models.root, ['providers', 'my-own', 'baseUrl'])), 'http://example.invalid/v1')
    assert.match(fs.readFileSync(modelsFile, 'utf8'), /# mine/)

    const config = loadYaml(configFile)
    assert.equal(scalarOf(yamlGet(config, ['modelRoles', 'default'])), 'magpie/relay/glm-4.6')
    assert.equal(scalarOf(yamlGet(config, ['modelRoles', 'smol'])), 'magpie/relay/old')
    assert.equal(scalarOf(yamlGet(config, ['advisor', 'enabled'])), 'false')
    const scope = yamlGet(config, ['enabledModels']).items.map(item => scalarOf(item.node))
    assert.deepEqual(scope, ['my-own/one', 'magpie/**'])

    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.readFileSync(modelsFile, 'utf8'), modelsText)
    assert.equal(fs.readFileSync(configFile, 'utf8'), configText)
  } finally { done() }
})

test('a fresh home gets models.yml and config.yml; disconnect removes them', () => {
  const { home, done } = scratch()
  try {
    const dir = path.join(home, '.omp', 'agent')
    const entries = omp.apply(context(home))
    assert.equal(fs.existsSync(path.join(dir, 'models.yml')), true)
    assert.equal(fs.existsSync(path.join(dir, 'config.yml')), true)
    const models = loadYaml(path.join(dir, 'models.yml'))
    assert.equal(scalarOf(getIn(models.root, ['providers', 'magpie', 'headers', 'User-Agent'])), 'omp')
    const config = loadYaml(path.join(dir, 'config.yml'))
    assert.equal(scalarOf(yamlGet(config, ['modelRoles', 'default'])), 'magpie/relay/glm-4.6')
    assert.equal(yamlGet(config, ['enabledModels']), null)
    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.existsSync(path.join(dir, 'models.yml')), false)
    assert.equal(fs.existsSync(path.join(dir, 'config.yml')), false)
  } finally { done() }
})

test('a glob the user wrote which already takes the model in leaves enabledModels alone', () => {
  const { home, done } = scratch()
  try {
    const dir = path.join(home, '.omp', 'agent')
    const configFile = path.join(dir, 'config.yml')
    write(configFile, 'enabledModels:\n  - magpie/relay/*\n  - my/one\n')
    omp.apply(context(home))
    const config = loadYaml(configFile)
    assert.deepEqual(yamlGet(config, ['enabledModels']).items.map(item => scalarOf(item.node)),
      ['magpie/relay/*', 'my/one'])
  } finally { done() }
})

test('a malformed models file is refused and nothing is written', () => {
  const { home, done } = scratch()
  try {
    const dir = path.join(home, '.omp', 'agent')
    const modelsFile = path.join(dir, 'models.yml')
    const broken = 'providers:\n  magpie:\n   bad: [\n'
    write(modelsFile, broken)
    assert.throws(() => omp.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_UNSUPPORTED'
      || error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(modelsFile, 'utf8'), broken)
    assert.equal(fs.existsSync(path.join(dir, 'config.yml')), false)
  } finally { done() }
})

test('the agent folder follows PI_CONFIG_DIR, the profile and PI_CODING_AGENT_DIR', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(ompDir(context(home)).dir, path.join(home, '.omp', 'agent'))
    assert.equal(ompDir(context(home, { env: { OMP_PROFILE: 'work' } })).dir,
      path.join(home, '.omp', 'profiles', 'work', 'agent'))
    // OMP_PROFILE set, even to "default", hides PI_PROFILE: "default" is no profile
    assert.equal(ompDir(context(home, { env: { OMP_PROFILE: 'default', PI_PROFILE: 'p2' } })).dir,
      path.join(home, '.omp', 'agent'))
    assert.equal(ompDir(context(home, { env: { PI_PROFILE: 'p2' } })).dir,
      path.join(home, '.omp', 'profiles', 'p2', 'agent'))
    assert.equal(ompDir(context(home, { env: { PI_CONFIG_DIR: '.pi' } })).dir, path.join(home, '.pi', 'agent'))
    assert.equal(ompDir(context(home, { env: { PI_CODING_AGENT_DIR: path.join(root, 'moved') } })).dir,
      path.join(root, 'moved'))
    assert.equal(omp.path(context(home)), path.join(home, '.omp', 'agent', 'config.yml'))
    write(path.join(home, '.omp', 'agent', 'config.yaml'), 'modelRoles: {}\n')
    assert.equal(omp.path(context(home)), path.join(home, '.omp', 'agent', 'config.yaml'))
  } finally { done() }
})
