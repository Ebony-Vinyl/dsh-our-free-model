import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import shelley, { shelleyDir, shelleySocket } from '../adapters/shelley.mjs'

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-shelley-'))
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

test('shelley refuses a connect: its models and profiles are in its own database behind a Unix socket', () => {
  const home = scratch()
  const ctx = context(home)
  assert.equal(shelley.path(ctx), path.join(home, '.config', 'shelley', 'shelley.sock'))
  assert.throws(() => shelley.apply(ctx), error =>
    error.code === 'ADAPTER_UNSUPPORTED' &&
    /shelley\.go/.test(error.message) &&
    /SHELLEY_SOCKET/.test(error.message) &&
    /shelley\.sock/.test(error.message))
  assert.equal(fs.existsSync(path.join(home, '.config', 'shelley')), false)
})

test('shelley socket and config folder follow XDG and SHELLEY_SOCKET', () => {
  const home = scratch()
  assert.equal(shelleyDir(context(home)), path.join(home, '.config', 'shelley'))
  const xdg = path.join(home, 'xdg')
  assert.equal(shelleyDir(context(home, { env: { XDG_CONFIG_HOME: xdg } })), path.join(xdg, 'shelley'))
  const socket = path.join(home, 'elsewhere.sock')
  assert.equal(shelleySocket(context(home, { env: { SHELLEY_SOCKET: socket } })), socket)
  assert.equal(shelley.path(context(home, { env: { SHELLEY_SOCKET: socket } })), socket)
  // a relative socket is not where Shelley's CLI looks
  assert.equal(shelleySocket(context(home, { env: { SHELLEY_SOCKET: 'sock' } })),
    path.join(home, '.config', 'shelley', 'shelley.sock'))
})

test('shelley detection reads its socket, its config folder, or its command', () => {
  const home = scratch()
  const dir = path.join(home, '.config', 'shelley')
  assert.equal(shelley.detect(context(home)), false)

  fs.mkdirSync(dir, { recursive: true })
  assert.equal(shelley.detect(context(home)), true)

  const clean = scratch()
  fs.mkdirSync(path.join(clean, '.config', 'shelley', 'skills'), { recursive: true })
  assert.equal(shelley.detect(context(clean)), false)
  fs.writeFileSync(path.join(clean, '.config', 'shelley', 'shelley.sock'), '')
  assert.equal(shelley.detect(context(clean)), true)
  // Go's statKind takes any entry where the socket is, not just a regular file
  fs.rmSync(path.join(clean, '.config', 'shelley', 'shelley.sock'))
  fs.mkdirSync(path.join(clean, '.config', 'shelley', 'shelley.sock'))
  assert.equal(shelley.detect(context(clean)), true)

  const bin = path.join(home, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'shelley'), '')
  assert.equal(shelley.detect(context(scratch(), { env: { PATH: bin } })), true)
})
