import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import morph from '../adapters/morph.mjs'
const testKey = ['test','gateway','key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-morph-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, env = {}) => ({
  home, env, platform: process.platform,
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: testKey },
  model: 'deepseek/pro',
})

test('morph detects its YAML config and honours MISTER_MORPH_CONFIG', () => {
  const home = scratch()
  const file = path.join(home, '.morph', 'config.yaml')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, 'llm:\n  model: gpt-5.4\n')
  const ctx = context(home)
  assert.equal(morph.path(ctx), file)
  assert.equal(morph.detect(ctx), true)

  // MISTER_MORPH_CONFIG moves the file; ~/.morph still decides detection.
  const other = path.join(home, 'elsewhere.yaml')
  assert.equal(morph.path(context(home, { MISTER_MORPH_CONFIG: other })), other)
  assert.equal(morph.detect(context(home, { MISTER_MORPH_CONFIG: other })), true)
  const bare = scratch()
  assert.equal(morph.detect(context(bare, { MISTER_MORPH_CONFIG: path.join(bare, 'elsewhere.yaml') })), false)
})

test('morph writes llm.* while keeping the user YAML, and the snapshot restores it', () => {
  const home = scratch()
  const file = path.join(home, '.morph', 'config.yaml')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const original = Buffer.from('# mine\nllm:\n  inference_provider: openai\n  model: "gpt-5.4" # main\n')
  fs.writeFileSync(file, original)
  const entries = morph.apply(context(home))
  const text = fs.readFileSync(file, 'utf8')
  assert.match(text, /# mine/)
  assert.match(text, /inference_provider: "openai_response_compatible"/)
  assert.match(text, /endpoint: "http:\/\/127\.0\.0\.1:18900\/v1"/)
  assert.match(text, /api_key: "/)
  assert.match(text, /model: "deepseek\/pro"/)
  assert.match(text, /User-Agent: "mistermorph"/)
  assert.equal(entries[0].before.existed, true)
  fs.writeFileSync(file, Buffer.from(entries[0].before.bytes, 'base64'))
  assert.deepEqual(fs.readFileSync(file), original)
})

test('morph is not detected in an empty home', () => {
  assert.equal(morph.detect(context(scratch())), false)
})
