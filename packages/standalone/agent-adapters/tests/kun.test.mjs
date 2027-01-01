import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { kun, kunDataDir, kunRegistryPath } from '../adapters/kun.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-kun-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const context = (home, extra = {}) => ({
  home, env: {}, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: ['test', 'gateway', 'key'].join('-') },
  model: 'relay/glm-4.6',
  ...extra,
})

test('the data folder follows KUN_DATA_DIR, else ~/.kun/data', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(kunDataDir(context(home)), path.join(home, '.kun', 'data'))
    assert.equal(kunRegistryPath(context(home)), path.join(home, '.kun', 'data', 'model-connections.v2.json'))
    const custom = path.join(root, 'kun')
    assert.equal(kunDataDir(context(home, { env: { KUN_DATA_DIR: custom } })), custom)
    assert.equal(kunDataDir(context(home, { env: { KUN_DATA_DIR: 'relative/data' } })), path.join(home, '.kun', 'data'))
  } finally { done() }
})

test('detection uses the data folder, and the connect refuses to write the registry', () => {
  const { home, done } = scratch()
  try {
    assert.equal(kun.detect(context(home)), false)
    fs.mkdirSync(path.join(home, '.kun', 'data'), { recursive: true })
    assert.equal(kun.detect(context(home)), true)

    const file = path.join(home, '.kun', 'data', 'model-connections.v2.json')
    const original = '{"revision": 1, "profiles": {}}\n'
    fs.writeFileSync(file, original)
    assert.throws(() => kun.apply(context(home)),
      error => error.code === 'ADAPTER_UNSUPPORTED' && /model-connections/.test(error.message))
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  } finally { done() }
})
