import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { nowledgeMem, memConfigDir, memConfigPath } from '../adapters/nowledge-mem.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-nmem-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const context = (home, extra = {}) => ({
  home, env: {}, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: ['test', 'gateway', 'key'].join('-') },
  model: 'relay/glm-4.6',
  ...extra,
})

test('the config folder follows the platform, XDG, APPDATA and NMEM_APP_CONFIG_DIR', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(memConfigDir(context(home)), path.join(home, '.config', 'co.nowledge.mem.desktop'))
    assert.equal(memConfigPath(context(home)), path.join(home, '.config', 'co.nowledge.mem.desktop', 'remote_llm.json'))
    assert.equal(memConfigDir(context(home, { platform: 'darwin' })),
      path.join(home, 'Library', 'Application Support', 'co.nowledge.mem.desktop'))
    const xdg = path.join(root, 'xdg')
    assert.equal(memConfigDir(context(home, { env: { XDG_CONFIG_HOME: xdg } })), path.join(xdg, 'co.nowledge.mem.desktop'))
    assert.equal(memConfigDir(context(home, { env: { XDG_CONFIG_HOME: 'relative' } })),
      path.join(home, '.config', 'co.nowledge.mem.desktop'))
    const appData = path.join(root, 'roaming')
    assert.equal(memConfigDir(context(home, { platform: 'win32', env: { APPDATA: appData } })),
      path.join(appData, 'co.nowledge.mem.desktop'))
    assert.equal(memConfigDir(context(home, { platform: 'win32' })),
      path.join(home, 'AppData', 'Roaming', 'co.nowledge.mem.desktop'))
    const custom = path.join(root, 'nmem')
    assert.equal(memConfigDir(context(home, { env: { NMEM_APP_CONFIG_DIR: custom } })), custom)
    assert.equal(memConfigDir(context(home, { env: { NMEM_APP_CONFIG_DIR: 'relative' } })),
      path.join(home, '.config', 'co.nowledge.mem.desktop'))
  } finally { done() }
})

test('detection uses the config folder, and the connect refuses to write remote_llm.json', () => {
  const { home, done } = scratch()
  try {
    assert.equal(nowledgeMem.detect(context(home)), false)
    fs.mkdirSync(path.join(home, '.config', 'co.nowledge.mem.desktop'), { recursive: true })
    assert.equal(nowledgeMem.detect(context(home)), true)

    const file = path.join(home, '.config', 'co.nowledge.mem.desktop', 'remote_llm.json')
    const original = '{"enabled": false, "providers": {}}\n'
    fs.writeFileSync(file, original)
    assert.throws(() => nowledgeMem.apply(context(home)),
      error => error.code === 'ADAPTER_UNSUPPORTED' && /remote-llm\/config/.test(error.message))
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  } finally { done() }
})
