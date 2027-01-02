import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { devin, devinDir } from '../adapters/devin.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-devin-'))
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

test('a connect is refused: Devin has no endpoint magpie can stand in for', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.config', 'devin', 'config.json')
    const original = '{\n  "agent": {\n    "model": "claude-opus-5-5"\n  }\n}\n'
    write(file, original)
    assert.throws(() => devin.apply(context(home)), error => error.code === 'ADAPTER_UNSUPPORTED')
    assert.equal(fs.readFileSync(file, 'utf8'), original)
    assert.equal(fs.readdirSync(path.dirname(file)).length, 1)
  } finally { done() }
})

test('the config path follows the platform and APPDATA', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(devinDir(context(home)), path.join(home, '.config', 'devin'))
    assert.equal(devinDir(context(home, { env: { XDG_CONFIG_HOME: path.join(root, 'xdg') } })),
      path.join(root, 'xdg', 'devin'))
    assert.equal(devinDir(context(home, { platform: 'win32', env: { APPDATA: path.join(root, 'roaming') } })),
      path.join(root, 'roaming', 'devin'))
    assert.equal(devin.path(context(home)), path.join(home, '.config', 'devin', 'config.json'))
  } finally { done() }
})

test('detection reads the config or the command', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(devin.detect(context(home)), false)
    const bin = path.join(root, 'bin')
    write(path.join(bin, 'devin'), '')
    assert.equal(devin.detect(context(home, { env: { PATH: bin } })), true)
    write(path.join(home, '.config', 'devin', 'config.json'), '{}\n')
    assert.equal(devin.detect(context(home)), true)
  } finally { done() }
})
