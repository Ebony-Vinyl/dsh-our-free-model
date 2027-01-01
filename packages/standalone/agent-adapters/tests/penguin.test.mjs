import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import penguin from '../adapters/penguin.mjs'

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-penguin-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, env = {}) => ({
  home, env, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: ['test','gateway','key'].join('-') },
  model: 'deepseek/pro',
})

const fixture = () => Buffer.from(
  'default_model = { provider = "custom", model_id = "my-own" }\n'
  + '[[command_policy.rules]]\n'
  + 'name = "rm-recursive-force"\n'
  + 'pattern = "rm -rf"\n'
  + '\n'
  + '[providers]\n'
  + '[[models]]\n'
  + 'provider = "custom"\n'
  + 'model_id = "my-own"\n'
  + 'client_type = "openai-chat"\n'
  + 'api_key = "k1"\n'
  + 'base_url = "http://127.0.0.1:1/v1"\n',
)

test('penguin points at the project config and detects it', () => {
  const home = scratch()
  const file = path.join(home, '.penguin', 'data', 'default_project', '.project_config.toml')
  assert.equal(penguin.path(context(home)), file)
  assert.equal(penguin.detect(context(home)), false)

  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, fixture())
  assert.equal(penguin.detect(context(home)), true)

  const custom = path.join(home, 'custom-root')
  assert.equal(
    penguin.path(context(home, { PENGUIN_HOME: custom, PENGUIN_PROJECT_ID: 'p1' })),
    path.join(custom, 'p1', '.project_config.toml'),
  )
  assert.equal(
    penguin.path(context(home, { PENGUIN_HOME: custom, PENGUIN_PROJECT_ID: '../escape' })),
    path.join(custom, 'default_project', '.project_config.toml'),
  )
  assert.throws(() => penguin.path(context(home, { PENGUIN_HOME: 'relative' })), { code: 'ADAPTER_PATH_UNAVAILABLE' })
})

test('penguin refuses [[models]] writes and leaves the TOML bytes alone', () => {
  const home = scratch()
  const file = path.join(home, '.penguin', 'data', 'default_project', '.project_config.toml')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const original = fixture()
  fs.writeFileSync(file, original)

  assert.throws(
    () => penguin.apply(context(home)),
    error => error.code === 'ADAPTER_UNSUPPORTED' && /\[\[models\]\]/.test(error.message),
  )
  assert.deepEqual(fs.readFileSync(file), original)
})
