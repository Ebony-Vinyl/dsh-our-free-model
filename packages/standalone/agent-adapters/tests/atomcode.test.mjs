import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig } from '../../../local-hub/agents/formats.mjs'
import { atomcode, atomcodeDir, atomcodeConfigPath } from '../adapters/atomcode.mjs'
import { restoreFile } from '../helpers.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-atomcode-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const KEY = ['test', 'gateway', 'key'].join('-')
const context = (home, extra = {}) => ({
  home, env: {}, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: KEY },
  model: 'relay/glm-4.6',
  ...extra,
})
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}
const toml = file => JSON.parse(JSON.stringify(parseConfig(fs.readFileSync(file, 'utf8'), 'toml')))

test('connect writes the account, one model table and both defaults; restore deletes the file', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.atomcode', 'config.toml')
    const [entry] = atomcode.apply(context(home))
    assert.equal(entry.file, file)
    assert.equal(entry.before.existed, false)
    const text = fs.readFileSync(file, 'utf8')
    const value = toml(file)
    assert.equal(value.default_provider, 'magpie/relay/glm-4.6')
    assert.equal(value.default_model, 'magpie/relay/glm-4.6')
    assert.deepEqual(value.provider_accounts.magpie, {
      provider: 'openai-compatible',
      base_url: 'http://127.0.0.1:18900/v1',
      api_key: KEY,
    })
    assert.deepEqual(value.models['magpie/relay/glm-4.6'], {
      account: 'magpie',
      model: 'relay/glm-4.6',
      context_window: 128000,
      supports_vision: false,
    })
    // a bare key and Go's quoted one name the same table
    assert.match(text, /\[provider_accounts\.(?:")?magpie(?:")?\]/)
    assert.match(text, /\[models\."magpie\/relay\/glm-4\.6"\]/)

    restoreFile(entry.before)
    assert.equal(fs.existsSync(file), false)
  } finally { done() }
})

test('magpie tables are replaced whole, the user\'s stay, and a saved effort is kept', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.atomcode', 'config.toml')
    const original = `default_provider = "AtomGit-qwen"
default_model = "AtomGit-qwen"

[provider_accounts.AtomGit]
provider = "openai"
base_url = "https://llm-api.atomgit.com/v1"

[models."AtomGit-qwen"]
account = "AtomGit"
model = "qwen3"
context_window = 262144

[provider_accounts."magpie"]
provider = "stale"
extra = "x"

[models."magpie/relay/glm-4.6"]
account = "magpie"
model = "relay/glm-4.6"
context_window = 1
reasoning_effort = "high"

[models."magpie/gone"]
account = "magpie"
model = "gone"
`
    write(file, original)
    const [entry] = atomcode.apply(context(home))
    const value = toml(file)
    assert.equal(value.default_provider, 'magpie/relay/glm-4.6')
    assert.equal(value.default_model, 'magpie/relay/glm-4.6')
    assert.deepEqual(value.provider_accounts.magpie, {
      provider: 'openai-compatible',
      base_url: 'http://127.0.0.1:18900/v1',
      api_key: KEY,
    })
    assert.deepEqual(value.provider_accounts.AtomGit, { provider: 'openai', base_url: 'https://llm-api.atomgit.com/v1' })
    assert.deepEqual(value.models['AtomGit-qwen'], { account: 'AtomGit', model: 'qwen3', context_window: 262144 })
    assert.deepEqual(value.models['magpie/relay/glm-4.6'], {
      account: 'magpie',
      model: 'relay/glm-4.6',
      context_window: 128000,
      supports_vision: false,
      reasoning_effort: 'high',
    })
    assert.equal(value.models['magpie/gone'], undefined)
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /\[models\."magpie\/gone"\]/)

    restoreFile(entry.before)
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  } finally { done() }
})

test('a malformed config is refused byte for byte', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.atomcode', 'config.toml')
    const broken = 'default_model = \n'
    write(file, broken)
    assert.throws(() => atomcode.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(file, 'utf8'), broken)
  } finally { done() }
})

test('the config path follows ATOMCODE_HOME, and detection uses the file, the folder or the binary', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(atomcodeDir(context(home)), path.join(home, '.atomcode'))
    assert.equal(atomcodeConfigPath(context(home)), path.join(home, '.atomcode', 'config.toml'))
    const custom = path.join(root, 'atom')
    assert.equal(atomcodeDir(context(home, { env: { ATOMCODE_HOME: custom } })), custom)
    assert.equal(atomcodeDir(context(home, { env: { ATOMCODE_HOME: 'relative' } })), path.join(home, '.atomcode'))

    assert.equal(atomcode.detect(context(home)), false)
    const bin = path.join(root, 'bin')
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, 'atomcode'), '')
    assert.equal(atomcode.detect(context(home, { env: { PATH: bin } })), true)
    fs.mkdirSync(path.join(home, '.atomcode'), { recursive: true })
    assert.equal(atomcode.detect(context(home)), true)
  } finally { done() }
})
