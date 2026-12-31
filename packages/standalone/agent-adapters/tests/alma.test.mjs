import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import alma, { ALMA_API, almaDir, almaInstalled } from '../adapters/alma.mjs'

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-alma-'))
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

test('alma refuses a connect: its providers and settings live in the app, not a file', () => {
  const home = scratch()
  const ctx = context(home)
  assert.equal(alma.path(ctx), ALMA_API)
  assert.throws(() => alma.apply(ctx), error =>
    error.code === 'ADAPTER_UNSUPPORTED' &&
    /alma\.go/.test(error.message) &&
    /localhost:23001/.test(error.message) &&
    /\/api\/providers/.test(error.message))
  assert.equal(fs.existsSync(path.join(home, '.config', 'alma')), false)
})

test("alma's data folder follows the platform, ALMA_DATA_DIR and XDG", () => {
  const home = scratch()
  assert.equal(almaDir(context(home)), path.join(home, '.config', 'alma'))
  fs.mkdirSync(path.join(home, '.local', 'share', 'alma'), { recursive: true })
  assert.equal(almaDir(context(home)), path.join(home, '.local', 'share', 'alma'))
  const xdg = path.join(home, 'xdg-data')
  fs.mkdirSync(path.join(xdg, 'alma'), { recursive: true })
  assert.equal(almaDir(context(home, { env: { XDG_DATA_HOME: xdg } })), path.join(xdg, 'alma'))
  const configured = path.join(home, 'configured')
  fs.mkdirSync(configured, { recursive: true })
  assert.equal(almaDir(context(home, { env: { ALMA_DATA_DIR: configured } })), configured)

  assert.equal(almaDir(context(home, { platform: 'darwin' })),
    path.join(home, 'Library', 'Application Support', 'alma'))
  const roaming = path.join(home, 'roaming')
  assert.equal(almaDir(context(home, { platform: 'win32', env: { APPDATA: roaming } })),
    path.join(roaming, 'alma'))
})

test('alma detection reads its data folder, its app, or alma-server', () => {
  const home = scratch()
  assert.equal(alma.detect(context(home)), false)

  fs.mkdirSync(path.join(home, '.config', 'alma'), { recursive: true })
  assert.equal(alma.detect(context(home)), true)

  const clean = scratch()
  const bin = path.join(clean, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'alma-server'), '')
  assert.equal(alma.detect(context(clean, { env: { PATH: bin } })), true)
  assert.equal(almaInstalled(context(clean, { env: { PATH: bin } })), true)
  // alma-server is Alma without a desktop, on Linux only
  assert.equal(almaInstalled(context(clean, { platform: 'darwin', env: { PATH: bin } })), false)

  const mac = scratch()
  fs.mkdirSync(path.join(mac, 'Applications', 'Alma.app'), { recursive: true })
  assert.equal(almaInstalled(context(mac, { platform: 'darwin' })), true)

  const win = scratch()
  fs.mkdirSync(path.join(win, 'local', 'Programs', 'Alma'), { recursive: true })
  fs.writeFileSync(path.join(win, 'local', 'Programs', 'Alma', 'Alma.exe'), '')
  assert.equal(almaInstalled(context(win, { platform: 'win32', env: { LOCALAPPDATA: path.join(win, 'local') } })), true)
})
