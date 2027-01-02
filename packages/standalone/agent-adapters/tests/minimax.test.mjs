import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import minimax, { miniMaxPath } from '../adapters/minimax.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-minimax-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, env = {}) => ({
  home, env, platform: process.platform,
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: testKey },
  model: 'deepseek/pro',
})

test('minimax takes MINIMAX_DATA_DIR, then MAVIS_DATA_DIR, then ~/.minimax', () => {
  const home = scratch()
  const first = path.join(home, 'first')
  const second = path.join(home, 'second')
  assert.equal(miniMaxPath(context(home)), path.join(home, '.minimax', 'config.yaml'))
  assert.equal(miniMaxPath(context(home, { MAVIS_DATA_DIR: second })), path.join(second, 'config.yaml'))
  assert.equal(miniMaxPath(context(home, { MINIMAX_DATA_DIR: first, MAVIS_DATA_DIR: second })), path.join(first, 'config.yaml'))
})

test('minimax follows the desktop app\'s moved data folder', { skip: !['win32', 'darwin'].includes(process.platform) }, () => {
  const home = scratch()
  const base = process.platform === 'win32'
    ? path.join(home, 'AppData', 'Roaming')
    : path.join(home, 'Library', 'Application Support')
  const store = process.platform === 'win32' ? 'minimax-agent-cn-config.json' : 'minimax-agent-config.json'
  const app = process.platform === 'win32' ? 'MiniMax' : 'MiniMax Agent'
  const moved = path.join(home, 'moved')
  fs.mkdirSync(path.join(base, app), { recursive: true })
  fs.writeFileSync(path.join(base, app, store), JSON.stringify({ config: { localRuntimeDataParentDir: moved } }))
  assert.equal(miniMaxPath(context(home, { APPDATA: base })), path.join(moved, '.minimax', 'config.yaml'))
})

test('minimax detects its config, folder, or mcode command', () => {
  const home = scratch()
  assert.equal(minimax.detect(context(home)), false)

  const file = miniMaxPath(context(home))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, 'defaultModel: "x"\n')
  assert.equal(minimax.detect(context(home)), true)

  const bin = path.join(home, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'mcode.cmd' : 'mcode'), '')
  assert.equal(minimax.detect(context(scratch(), { PATH: bin })), true)
})

test('minimax refuses the YAML write and leaves the file alone', () => {
  const home = scratch()
  const file = miniMaxPath(context(home))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const original = Buffer.from('defaultModel: "MiniMax-M3"\ncustom_provider:\n  mine:\n    enabled: true # keep\n')
  fs.writeFileSync(file, original)
  assert.throws(
    () => minimax.apply(context(home)),
    error => error.code === 'ADAPTER_UNSUPPORTED' && /YAML/.test(error.message) && /config\.yaml/.test(error.message),
  )
  assert.deepEqual(fs.readFileSync(file), original)
})
