import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { avibe, avibeHome, avibeConfigPath } from '../adapters/avibe.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-avibe-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const context = (home, extra = {}) => ({
  home, env: {}, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: ['test', 'gateway', 'key'].join('-') },
  model: 'relay/glm-4.6',
  ...extra,
})

test('the home follows AVIBE_HOME, else ~/.avibe, else ~/.vibe_remote', () => {
  const { home, done } = scratch()
  try {
    assert.equal(avibeHome(context(home)), path.join(home, '.avibe'))
    assert.equal(avibeConfigPath(context(home)), path.join(home, '.avibe', 'config', 'config.json'))
    assert.equal(avibeHome(context(home, { env: { AVIBE_HOME: '~/av' } })), path.join(home, 'av'))
    assert.equal(avibeHome(context(home, { env: { AVIBE_HOME: path.join(home, 'abs') } })), path.join(home, 'abs'))
    assert.equal(avibeHome(context(home, { env: { AVIBE_HOME: 'relative' } })), path.join(home, '.avibe'))

    fs.mkdirSync(path.join(home, '.vibe_remote'), { recursive: true })
    assert.equal(avibeHome(context(home)), path.join(home, '.vibe_remote'))
    fs.mkdirSync(path.join(home, '.avibe'), { recursive: true })
    assert.equal(avibeHome(context(home)), path.join(home, '.avibe'))
  } finally { done() }
})

test('detection uses the Avibe folder, and the connect refuses to write config.json', () => {
  const { home, done } = scratch()
  try {
    assert.equal(avibe.detect(context(home)), false)
    fs.mkdirSync(path.join(home, '.avibe'), { recursive: true })
    assert.equal(avibe.detect(context(home)), true)

    const file = path.join(home, '.avibe', 'config', 'config.json')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const original = '{"model_hub": {"sources": []}}\n'
    fs.writeFileSync(file, original)
    assert.throws(() => avibe.apply(context(home)),
      error => error.code === 'ADAPTER_UNSUPPORTED' && /internal\/model-hub/.test(error.message))
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  } finally { done() }
})
