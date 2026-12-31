import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import cherryStudio, { cherryDirs, cherryRan, cherryStudioLink, cherryUserData } from '../adapters/cherrystudio.mjs'

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-cherry-'))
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

test('Cherry Studio refuses a connect: providers are app-owned SQLite behind a deeplink', () => {
  const home = scratch()
  assert.throws(() => cherryStudio.apply(context(home)), error =>
    error.code === 'ADAPTER_UNSUPPORTED' &&
    /cherrystudio\.go/.test(error.message) &&
    /cherrystudio\.sqlite/.test(error.message) &&
    /cherrystudio:\/\/providers\/api-keys/.test(error.message))
})

test('cherryDirs adds the folders boot-config moved it to, and reports an unreadable one', () => {
  const home = scratch()
  const config = path.join(home, '.config')
  assert.equal(cherryUserData(context(home)), path.join(config, 'CherryStudio'))
  assert.deepEqual(cherryDirs(context(home)), { dirs: [path.join(config, 'CherryStudio')], ok: true })

  const moved = path.join(home, 'moved')
  fs.mkdirSync(path.join(home, '.cherrystudio'), { recursive: true })
  fs.writeFileSync(path.join(home, '.cherrystudio', 'boot-config.json'), JSON.stringify({
    'app.user_data_path': { 'cherry-studio': moved, other: 'relative' },
  }))
  assert.deepEqual(cherryDirs(context(home)).dirs, [path.join(config, 'CherryStudio'), path.normalize(moved)])
  assert.equal(cherryDirs(context(home)).ok, true)

  fs.writeFileSync(path.join(home, '.cherrystudio', 'boot-config.json'), '{broken')
  assert.deepEqual(cherryDirs(context(home)).dirs, [path.join(config, 'CherryStudio')])
  assert.equal(cherryDirs(context(home)).ok, false)
})

test('Cherry Studio detection takes a 2.x Data folder, a 1.x Local Storage, or a moved userData', () => {
  const home = scratch()
  const data = path.join(home, '.config', 'CherryStudio')
  assert.equal(cherryStudio.detect(context(home)), false)
  fs.mkdirSync(path.join(data, 'Data'), { recursive: true })
  assert.equal(cherryStudio.detect(context(home)), true)
  assert.equal(cherryRan(data), true)

  const old = scratch()
  fs.mkdirSync(path.join(old, '.config', 'CherryStudio', 'Local Storage'), { recursive: true })
  assert.equal(cherryStudio.detect(context(old)), true)

  const movedHome = scratch()
  const moved = path.join(movedHome, 'elsewhere')
  fs.mkdirSync(path.join(moved, 'Data'), { recursive: true })
  fs.mkdirSync(path.join(movedHome, '.cherrystudio'), { recursive: true })
  fs.writeFileSync(path.join(movedHome, '.cherrystudio', 'boot-config.json'), JSON.stringify({
    'app.user_data_path': { exe: moved },
  }))
  assert.equal(cherryStudio.detect(context(movedHome)), true)
})

test('cherryStudioLink carries standard base64, query-escaped, under /v1', () => {
  const link = cherryStudioLink(context(scratch()))
  const prefix = 'cherrystudio://providers/api-keys?v=1&data='
  assert.equal(link.startsWith(prefix), true)
  const data = decodeURIComponent(link.slice(prefix.length))
  const payload = JSON.parse(Buffer.from(data, 'base64').toString('utf8'))
  assert.deepEqual(payload, {
    id: 'magpie',
    baseUrl: 'http://127.0.0.1:18900/v1',
    apiKey: 'gw-key',
    name: 'magpie',
    type: 'openai',
  })
})
