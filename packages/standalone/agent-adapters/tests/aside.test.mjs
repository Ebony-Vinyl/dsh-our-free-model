import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import aside, { asideAccount } from '../adapters/aside.mjs'

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-aside-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = home => ({
  home, env: {}, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: ['test','gateway','key'].join('-') },
  model: 'deepseek/pro',
})

test('aside follows accounts.json to an existing account folder, else u0', () => {
  const home = scratch()
  const root = path.join(home, '.aside')
  fs.mkdirSync(path.join(root, 'u', '0'), { recursive: true })
  assert.equal(asideAccount(context(home)), 0)
  assert.equal(aside.path(context(home)), path.join(root, 'u', '0', 'settings.json'))

  fs.writeFileSync(path.join(root, 'accounts.json'), JSON.stringify({
    currentAccountId: 1,
    accounts: [{ id: 1, provider: 'google' }, { id: 0, provider: 'anonymous' }],
  }))
  // u1 has no folder yet: asideChoice passes it over rather than making it up.
  assert.equal(asideAccount(context(home)), 0)

  fs.mkdirSync(path.join(root, 'u', '1'), { recursive: true })
  assert.equal(asideAccount(context(home)), 1)
  assert.equal(aside.path(context(home)), path.join(root, 'u', '1', 'settings.json'))
})

test('aside detects its folder and the aside command', () => {
  const home = scratch()
  assert.equal(aside.detect(context(home)), false)
  fs.mkdirSync(path.join(home, '.aside', 'u', '0'), { recursive: true })
  fs.writeFileSync(path.join(home, '.aside', 'u', '0', 'settings.json'), '{}\n')
  assert.equal(aside.detect(context(home)), true)
})

test('aside refuses the file-only connect and leaves models.json alone', () => {
  const home = scratch()
  const root = path.join(home, '.aside')
  const models = path.join(root, 'u', '0', 'models.json')
  fs.mkdirSync(path.dirname(models), { recursive: true })
  const original = Buffer.from('{\n  "providers": {}\n}\n')
  fs.writeFileSync(models, original)

  assert.throws(
    () => aside.apply(context(home)),
    error => error.code === 'ADAPTER_UNSUPPORTED' && /aside repl/.test(error.message),
  )
  assert.deepEqual(fs.readFileSync(models), original)
})
