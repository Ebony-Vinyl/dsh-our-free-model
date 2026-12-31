import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import bub from '../adapters/bub.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')

const context = home => ({
  home, env: {}, platform: process.platform,
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: testKey },
  model: 'deepseek/pro',
})

test('bub has no built-in wiring at this revision, so detection is off', () => {
  assert.equal(bub.id, 'bub')
  assert.equal(bub.detect(context(path.join(os.tmpdir(), 'ofm-bub-none'))), false)
})

test('bub refuses a path and a connect, naming the ACP plugin as the evidence', () => {
  const ctx = context(os.tmpdir())
  for (const call of [() => bub.path(ctx), () => bub.apply(ctx)]) {
    assert.throws(call, error =>
      error.code === 'ADAPTER_UNSUPPORTED' &&
      /bub\.go/.test(error.message) &&
      /ACP plugin/.test(error.message))
  }
})
