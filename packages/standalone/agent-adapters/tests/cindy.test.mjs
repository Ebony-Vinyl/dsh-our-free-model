import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import cindy, { cindyDirs, cindyLink } from '../adapters/cindy.mjs'

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-cindy-'))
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

test('cindy refuses a connect: providers are app-owned SQLite behind an import link', () => {
  const home = scratch()
  const ctx = context(home)
  assert.throws(() => cindy.apply(ctx), error =>
    error.code === 'ADAPTER_UNSUPPORTED' &&
    /cindy\.go/.test(error.message) &&
    /cindy-.*\.db/.test(error.message) &&
    /cindy:\/\/provider\/import/.test(error.message))
})

test('cindyDirs puts the folders that are there first and detection takes either build', () => {
  const home = scratch()
  const config = path.join(home, '.config')
  assert.deepEqual(cindyDirs(context(home)), [path.join(config, 'Cindy'), path.join(config, 'CindyGlobal')])
  assert.equal(cindy.detect(context(home)), false)

  fs.mkdirSync(path.join(config, 'CindyGlobal'), { recursive: true })
  assert.deepEqual(cindyDirs(context(home)), [path.join(config, 'CindyGlobal'), path.join(config, 'Cindy')])
  assert.equal(cindy.detect(context(home)), true)
  assert.equal(cindy.path(context(home)), path.join(config, 'CindyGlobal'))

  const mac = path.join(home, 'Library', 'Application Support')
  fs.mkdirSync(path.join(mac, 'Cindy'), { recursive: true })
  assert.deepEqual(cindyDirs(context(home, { platform: 'darwin' })),
    [path.join(mac, 'Cindy'), path.join(mac, 'CindyGlobal')])
})

test('cindyLink carries one provider with an endpoint per runtime', () => {
  const link = cindyLink(context(scratch()))
  const prefix = 'cindy://provider/import?v=1&data='
  assert.equal(link.startsWith(prefix), true)
  const payload = JSON.parse(Buffer.from(link.slice(prefix.length), 'base64url').toString('utf8'))
  assert.deepEqual(payload, {
    kind: 'custom',
    name: 'Magpie',
    id: 'magpie',
    auth: { method: 'apiKey', apiKey: 'gw-key' },
    endpoints: [
      { protocol: 'anthropic-messages', baseUrl: 'http://127.0.0.1:18900', targets: ['claude-code'], modelsUrl: 'http://127.0.0.1:18900/v1/models' },
      { protocol: 'openai-responses', baseUrl: 'http://127.0.0.1:18900/v1', targets: ['codex'], modelsUrl: 'http://127.0.0.1:18900/v1/models' },
      { protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:18900/v1', targets: ['pi'], modelsUrl: 'http://127.0.0.1:18900/v1/models' },
    ],
  })
  // unpadded URL-safe base64, as Go's RawURLEncoding
  assert.equal(link.includes('='), true)
  assert.equal(link.slice(prefix.length).includes('='), false)
})
