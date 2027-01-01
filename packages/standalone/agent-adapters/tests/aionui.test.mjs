import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import aionui, { aionuiDir, aionuiLink } from '../adapters/aionui.mjs'

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-aionui-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, extra = {}) => ({
  home,
  env: { PATH: '' },
  platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: 'gw-key' },
  model: 'deepseek/pro',
  ...extra,
})

test('aionui refuses a connect: providers are app-owned SQLite behind a deeplink', () => {
  const home = scratch()
  const ctx = context(home)
  assert.throws(() => aionui.apply(ctx), error =>
    error.code === 'ADAPTER_UNSUPPORTED' &&
    /aionui\.go/.test(error.message) &&
    /aionui-backend\.db/.test(error.message) &&
    /aionui:\/\/add-provider/.test(error.message))
})

test('aionui detection reads its userData folder and the aionui database folder', () => {
  const home = scratch()
  assert.equal(aionuiDir(context(home)), path.join(home, '.config', 'AionUi'))
  assert.equal(aionui.detect(context(home)), false)
  fs.mkdirSync(path.join(home, '.config', 'AionUi'), { recursive: true })
  assert.equal(aionui.detect(context(home)), false)
  fs.mkdirSync(path.join(home, '.config', 'AionUi', 'aionui'), { recursive: true })
  assert.equal(aionui.detect(context(home)), true)
  assert.equal(aionui.path(context(home)), path.join(home, '.config', 'AionUi'))

  const roaming = path.join(home, 'roaming')
  assert.equal(aionuiDir(context(home, { platform: 'win32', env: { APPDATA: roaming } })),
    path.join(roaming, 'AionUi'))
})

test('aionuiLink opens the add-provider form for the gateway', () => {
  const link = aionuiLink(context(scratch()))
  const prefix = 'aionui://add-provider?'
  assert.equal(link.startsWith(prefix), true)
  const params = new URLSearchParams(link.slice(prefix.length))
  assert.equal(params.get('api_key'), 'gw-key')
  assert.equal(params.get('base_url'), 'http://127.0.0.1:18900/v1')
  assert.equal(params.get('name'), 'magpie')
  assert.equal(params.get('platform'), 'custom')
  // Go's url.Values.Encode sorts the query keys
  assert.equal(link.slice(prefix.length).startsWith('api_key='), true)
})
