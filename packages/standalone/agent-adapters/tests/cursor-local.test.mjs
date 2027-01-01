import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import cursorLocal from '../adapters/cursor-local.mjs'
const testKey = ['test', 'gateway', 'key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-cursor-local-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, platform = 'linux') => ({
  home,
  env: { PATH: '' },
  platform,
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: testKey },
  model: 'deepseek/pro',
})

const bundle = (home, resources, product) => {
  fs.mkdirSync(path.dirname(resources), { recursive: true })
  fs.writeFileSync(resources, `${JSON.stringify(product, null, 2)}\n`)
  return home
}

test('cursor-local is found by its product.json, and regular Cursor is not', () => {
  assert.equal(cursorLocal.detect(context(scratch())), false)

  // a Mac bundle under ~/Applications, as cursorLocalAt reads it
  const macHome = scratch()
  const mac = path.join(macHome, 'Applications', 'Cursor Private Inference.app', 'Contents', 'Resources', 'app')
  bundle(macHome, path.join(mac, 'product.json'), { nameShort: 'Cursor Private Inference', applicationName: 'cursor' })
  assert.equal(cursorLocal.detect(context(macHome, 'darwin')), true)

  // an install folder under home, as the Linux roots scan it; Windows looks
  // in %LOCALAPPDATA% and Program Files only
  const folderHome = scratch()
  const folder = path.join(folderHome, 'cursor-private', 'resources', 'app')
  bundle(folderHome, path.join(folder, 'product.json'), { nameShort: ' Cursor Private Inference ', applicationName: 'cursor' })
  assert.equal(cursorLocal.detect(context(folderHome)), true)
  assert.equal(cursorLocal.detect(context(folderHome, 'win32')), false)

  // regular Cursor's product.json names Cursor, not the build
  const plainHome = scratch()
  const plain = path.join(plainHome, 'Applications', 'Cursor.app', 'Contents', 'Resources', 'app')
  bundle(plainHome, path.join(plain, 'product.json'), { nameShort: 'Cursor', applicationName: 'cursor' })
  assert.equal(cursorLocal.detect(context(plainHome)), false)
})

test('cursor-local takes the build\'s AppImage name and refuses regular Cursor\'s', () => {
  const home = scratch()
  fs.writeFileSync(path.join(home, 'Cursor_Private_Inference-3.24.9-x86_64.AppImage'), '')
  assert.equal(cursorLocal.detect(context(home)), true)

  const plain = scratch()
  fs.writeFileSync(path.join(plain, 'Cursor-3.24.9-x86_64.AppImage'), '')
  assert.equal(cursorLocal.detect(context(plain)), false)

  // a folder named like the AppImage is not one
  const named = scratch()
  fs.mkdirSync(path.join(named, 'Cursor_Private_Inference-3.24.9-x86_64.AppImage'), { recursive: true })
  assert.equal(cursorLocal.detect(context(named)), false)
})

test('cursor-local refuses a connect and a path: it sets user environment variables', () => {
  const home = scratch()
  const before = fs.readdirSync(home)
  for (const call of [() => cursorLocal.path(context(home)), () => cursorLocal.apply(context(home))]) {
    assert.throws(call, error =>
      error.code === 'ADAPTER_UNSUPPORTED' &&
      /CURSOR_LOCAL_AGENT_BASE_URL/.test(error.message) &&
      /journal|environment/.test(error.message))
  }
  assert.deepEqual(fs.readdirSync(home), before)
})
