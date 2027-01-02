import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig } from '../../../local-hub/agents/formats.mjs'
import { codex } from '../adapters/codex.mjs'
import { restoreFile } from '../helpers.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-codex-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const context = (home, extra = {}) => ({
  home, env: {}, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:8787', key: 'gw-key' },
  model: 'relay/glm-4.6',
  ...extra,
})
const readToml = file => JSON.parse(JSON.stringify(parseConfig(fs.readFileSync(file, 'utf8'), 'toml')))
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

test('connect writes magpie as the provider; disconnect restores the bytes', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.codex', 'config.toml')
    const original = `# my own config stays
approval_policy = "on-request"

[mcp_servers.docs]
command = "npx"
args = ["-y", "docs"]
`
    write(file, original)
    const entries = codex.apply(context(home))
    assert.equal(entries.length, 1)
    assert.equal(entries[0].file, file)
    assert.equal(entries[0].format, 'toml')
    assert.deepEqual(entries[0].before, { path: file, existed: true, bytes: Buffer.from(original).toString('base64') })

    const value = readToml(file)
    assert.equal(value.model_provider, 'magpie')
    assert.equal(value.model, 'relay/glm-4.6')
    assert.equal(value.openai_base_url, 'http://127.0.0.1:8787/v1')
    assert.deepEqual(value.model_providers.magpie, {
      name: 'magpie',
      base_url: 'http://127.0.0.1:8787/v1',
      wire_api: 'responses',
      experimental_bearer_token: 'gw-key',
      http_headers: { 'x-openai-actor-authorization': 'magpie' },
    })
    assert.equal(value.approval_policy, 'on-request')
    assert.deepEqual(value.mcp_servers.docs.args, ['-y', 'docs'])
    assert.match(fs.readFileSync(file, 'utf8'), /# my own config stays/)

    restoreFile(entries[0].before)
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  } finally { done() }
})

test('a fresh connect creates config.toml; disconnect deletes it', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.codex', 'config.toml')
    const entries = codex.apply(context(home))
    assert.equal(entries[0].before.existed, false)
    assert.equal(readToml(file).model_provider, 'magpie')
    restoreFile(entries[0].before)
    assert.equal(fs.existsSync(file), false)
  } finally { done() }
})

test('an existing header table and another provider are left alone; a missing magpie list is unnamed', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.codex', 'config.toml')
    const original = `model = "gpt-5.5"
model_catalog_json = "magpie-models.json"

[model_providers.magpie]
name = "old"
base_url = "http://127.0.0.1:1/v1"
wire_api = "chat"
experimental_bearer_token = "old"
my_own_key = "kept"

[model_providers.magpie.http_headers]
x-my-header = "kept"

[model_providers.relay]
name = "Relay"
base_url = "https://relay.example/v1"
`
    write(file, original)
    codex.apply(context(home))
    const value = readToml(file)
    assert.equal(value.model_providers.magpie.name, 'magpie')
    assert.equal(value.model_providers.magpie.base_url, 'http://127.0.0.1:8787/v1')
    assert.equal(value.model_providers.magpie.wire_api, 'responses')
    assert.equal(value.model_providers.magpie.experimental_bearer_token, 'gw-key')
    assert.equal(value.model_providers.magpie.my_own_key, 'kept')
    assert.deepEqual(value.model_providers.magpie.http_headers, { 'x-my-header': 'kept' })
    assert.deepEqual(value.model_providers.relay, { name: 'Relay', base_url: 'https://relay.example/v1' })
    assert.equal('model_catalog_json' in value, false)
    assert.equal(value.model, 'relay/glm-4.6')
  } finally { done() }
})

test("a user's own openai_base_url and model_catalog_json stay", () => {
  const { home, done } = scratch()
  try {
    const dir = path.join(home, '.codex')
    const file = path.join(dir, 'config.toml')
    write(path.join(dir, 'my-models.json'), '{"models": []}\n')
    write(file, 'openai_base_url = "https://api.openai.com/v1"\nmodel_catalog_json = "my-models.json"\n')
    codex.apply(context(home))
    const value = readToml(file)
    assert.equal(value.openai_base_url, 'https://api.openai.com/v1')
    assert.equal(value.model_catalog_json, 'my-models.json')
  } finally { done() }
})

test('a malformed config is refused before the file is touched', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.codex', 'config.toml')
    const broken = '[model_providers.magpie\nname = "x"\n'
    write(file, broken)
    assert.throws(() => codex.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED'
      || error.code === 'CONFIG_UNSUPPORTED_SYNTAX')
    assert.equal(fs.readFileSync(file, 'utf8'), broken)
  } finally { done() }
})

test('the config path follows CODEX_HOME; detection takes the file, the folder or the binary', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(codex.path(context(home)), path.join(home, '.codex', 'config.toml'))
    assert.equal(codex.path(context(home, { env: { CODEX_HOME: path.join(root, 'codex-home') } })),
      path.join(root, 'codex-home', 'config.toml'))
    assert.equal(codex.detect(context(home)), false)
    const bin = path.join(root, 'bin')
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, 'codex'), '')
    assert.equal(codex.detect(context(home, { env: { PATH: bin } })), true)
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true })
    fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{}')
    assert.equal(codex.detect(context(home)), false)
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), '\n')
    assert.equal(codex.detect(context(home)), true)
  } finally { done() }
})
