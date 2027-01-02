import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { agy, agySettingsPath } from '../adapters/agy.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-agy-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const context = (home, extra = {}) => ({
  home, env: {}, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:8787', key: 'gw-key' },
  model: 'relay/glm-4.6',
  ...extra,
})
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

test('the config path is the CLI\'s own settings.json in ~/.gemini/antigravity-cli', () => {
  const { home, done } = scratch()
  try {
    assert.equal(agy.path(context(home)), path.join(home, '.gemini', 'antigravity-cli', 'settings.json'))
    assert.equal(agySettingsPath(context(home)), path.join(home, '.gemini', 'antigravity-cli', 'magpie-settings.json'))
  } finally { done() }
})

test('detection takes the settings file, the folder or agy on PATH', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(agy.detect(context(home)), false)
    const bin = path.join(root, 'bin')
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, 'agy'), '')
    assert.equal(agy.detect(context(home, { env: { PATH: bin } })), true)
    fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true })
    assert.equal(agy.detect(context(home)), true)
    // a file where the folder would be is no agy
    const other = path.join(root, 'home2')
    fs.mkdirSync(path.join(other, '.gemini'), { recursive: true })
    fs.writeFileSync(path.join(other, '.gemini', 'antigravity-cli'), 'not a folder')
    assert.equal(agy.detect(context(other, { env: { PATH: bin } })), false)
  } finally { done() }
})

test('a file-only connect is refused: agy takes the gateway only from its environment', () => {
  const { home, done } = scratch()
  try {
    const settings = path.join(home, '.gemini', 'antigravity-cli', 'settings.json')
    const original = '{"model": "gemini-2.5-pro", "myOwn": true}\n'
    write(settings, original)
    assert.throws(() => agy.apply(context(home)), error => error.code === 'ADAPTER_UNSUPPORTED')
    assert.equal(fs.readFileSync(settings, 'utf8'), original)
    assert.equal(fs.existsSync(agySettingsPath(context(home))), false)
    // and nothing is created in an empty home either
    const empty = path.join(home, 'empty')
    assert.throws(() => agy.apply(context(empty)), error => error.code === 'ADAPTER_UNSUPPORTED')
    assert.equal(fs.existsSync(path.join(empty, '.gemini')), false)
  } finally { done() }
})
