import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import lody, { lodyBundle, lodyDirs, lodyHomes, lodyLink } from '../adapters/lody.mjs'

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-lody-'))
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

const decode = link => {
  const prefix = 'lody://provider/import?v=1&data='
  assert.equal(link.startsWith(prefix), true)
  return JSON.parse(Buffer.from(link.slice(prefix.length), 'base64url').toString('utf8'))
}

test('Lody refuses a connect: there is only a deeplink and no status API', () => {
  const home = scratch()
  const ctx = context(home)
  assert.equal(lody.path(ctx), '')
  assert.throws(() => lody.apply(ctx), error =>
    error.code === 'ADAPTER_UNSUPPORTED' &&
    /lody\.go/.test(error.message) &&
    /lody:\/\/provider\/import/.test(error.message) &&
    /no public status API/.test(error.message))
})

test('Lody takes loopback HTTP only, normalised as Go writes it', () => {
  const home = scratch()
  assert.equal(lodyLink(context(home, { gateway: { baseUrl: 'http://localhost:8080/', key: 'k' } })).startsWith('lody://'), true)
  assert.equal(decode(lodyLink(context(home, { gateway: { baseUrl: 'http://localhost:8080/', key: 'k' } }))).endpoints[0].baseUrl,
    'http://localhost:8080')
  assert.equal(decode(lodyLink(context(home, { gateway: { baseUrl: 'http://[::1]:9000', key: 'k' } }))).endpoints[0].baseUrl,
    'http://[::1]:9000')
  // port 80 is left out, as Go does
  assert.equal(decode(lodyLink(context(home, { gateway: { baseUrl: 'http://127.0.0.1:80', key: 'k' } }))).endpoints[0].baseUrl,
    'http://127.0.0.1')

  for (const baseUrl of [
    'https://127.0.0.1:18900',
    'http://192.168.1.20:18900',
    'http://127.0.0.1:18900/v1',
    'http://127.0.0.1:18900?x=1',
    'http://127.0.0.1:18900?',
    'http://127.0.0.1:18900#frag',
    'http://user@127.0.0.1:18900',
    'http://localhost:/',
  ]) {
    assert.equal(lodyLink(context(home, { gateway: { baseUrl, key: 'k' } })), '', baseUrl)
  }
})

test('lodyLink offers an endpoint per runtime with the gateway models URL', () => {
  const payload = decode(lodyLink(context(scratch())))
  assert.deepEqual(payload, {
    kind: 'custom',
    id: 'magpie',
    name: 'Magpie',
    auth: { method: 'apiKey', apiKey: 'gw-key' },
    endpoints: [
      { protocol: 'anthropic-messages', baseUrl: 'http://127.0.0.1:18900', targets: ['claude-code'], modelsUrl: 'http://127.0.0.1:18900/v1/models' },
      { protocol: 'openai-responses', baseUrl: 'http://127.0.0.1:18900/v1', targets: ['codex'], modelsUrl: 'http://127.0.0.1:18900/v1/models' },
      { protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:18900/v1', targets: ['pi', 'dsh', 'kimi-code', 'grok', 'bub'], modelsUrl: 'http://127.0.0.1:18900/v1/models' },
    ],
  })
})

test('Lody detection reads its home marks, its userData, or its Mac bundle', () => {
  const home = scratch()
  assert.deepEqual(lodyHomes(context(home)), [path.join(home, '.lody'), path.join(home, '.lody-oss')])
  assert.equal(lody.detect(context(home)), false)

  fs.mkdirSync(path.join(home, '.lody-oss'), { recursive: true })
  assert.equal(lody.detect(context(home)), false)
  fs.mkdirSync(path.join(home, '.lody-oss', 'loro-repo'), { recursive: true })
  assert.equal(lody.detect(context(home)), true)

  const config = scratch()
  fs.mkdirSync(path.join(config, '.config', 'Lody Nightly'), { recursive: true })
  assert.deepEqual(lodyDirs(context(config)), [
    path.join(config, '.config', 'Lody'),
    path.join(config, '.config', 'Lody OSS'),
    path.join(config, '.config', 'Lody Nightly'),
  ])
  assert.equal(lody.detect(context(config)), true)

  const mac = scratch()
  const bundle = path.join(mac, 'Applications', 'Lody.app', 'Contents')
  fs.mkdirSync(bundle, { recursive: true })
  fs.writeFileSync(path.join(bundle, 'Info.plist'), [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    '<key>CFBundleIdentifier</key><string>ai.lody.desktop</string>',
    '</dict></plist>',
  ].join('\n'))
  assert.equal(lodyBundle(context(mac, { platform: 'darwin' })), true)
  assert.equal(lody.detect(context(mac, { platform: 'darwin' })), true)
  // only on a Mac
  assert.equal(lody.detect(context(mac, { platform: 'linux' })), false)

  fs.writeFileSync(path.join(bundle, 'Info.plist'),
    '<plist><dict><key>CFBundleIdentifier</key><string>com.example.Lody</string></dict></plist>')
  assert.equal(lodyBundle(context(mac, { platform: 'darwin' })), false)
  // a plist that isn't XML says nothing either way, as in Go
  fs.writeFileSync(path.join(bundle, 'Info.plist'), 'binary plist')
  assert.equal(lodyBundle(context(mac, { platform: 'darwin' })), true)
})
