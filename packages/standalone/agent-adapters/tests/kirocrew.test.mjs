import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import kiroCrew, { kiroCrewPath } from '../adapters/kirocrew.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')
const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-kirocrew-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, extra = {}) => ({
  home,
  env: { PATH: '' },
  platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: testKey },
  model: 'deepseek/pro',
  ...extra,
})

test('its home is $KIROCREW_HOME, else ~/.kiro/crew', () => {
  const home = scratch()
  assert.equal(kiroCrewPath(context(home)), path.join(home, '.kiro', 'crew', 'config.json'))

  const moved = path.join(home, 'crew-home')
  assert.equal(kiroCrewPath(context(home, { env: { KIROCREW_HOME: moved } })), path.join(moved, 'config.json'))
  assert.equal(kiroCrewPath(context(home, { env: { KIROCREW_HOME: '~/crew-home' } })), path.join(home, 'crew-home', 'config.json'))
  // a root is what Kiro Crew refuses, so the default is used
  assert.equal(kiroCrewPath(context(home, { env: { KIROCREW_HOME: path.parse(home).root } })),
    path.join(home, '.kiro', 'crew', 'config.json'))
  // and a system folder, on a system where /usr is one
  if (process.platform !== 'win32') {
    assert.equal(kiroCrewPath(context(home, { env: { KIROCREW_HOME: '/usr/crew' } })),
      path.join(home, '.kiro', 'crew', 'config.json'))
  }
})

test('its settings, its command, its own virtualenv or its app is the detection', () => {
  const home = scratch()
  assert.equal(kiroCrew.detect(context(home)), false)
  // ~/.kiro alone is Kiro's and kiro-cli's, never Kiro Crew's
  fs.mkdirSync(path.join(home, '.kiro'), { recursive: true })
  assert.equal(kiroCrew.detect(context(home)), false)

  fs.mkdirSync(path.join(home, '.kiro', 'crew'), { recursive: true })
  fs.writeFileSync(kiroCrewPath(context(home)), '{}\n')
  assert.equal(kiroCrew.detect(context(home)), true)

  const bin = path.join(home, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'kirocrew'), '')
  assert.equal(kiroCrew.detect(context(scratch(), { env: { PATH: bin } })), true)

  const venv = scratch()
  fs.mkdirSync(path.join(venv, '.kirocrew-app', '.venv', 'bin'), { recursive: true })
  fs.writeFileSync(path.join(venv, '.kirocrew-app', '.venv', 'bin', 'kirocrew'), '')
  assert.equal(kiroCrew.detect(context(venv)), true)

  const win = scratch()
  fs.mkdirSync(path.join(win, '.kirocrew-app', '.venv', 'Scripts'), { recursive: true })
  fs.writeFileSync(path.join(win, '.kirocrew-app', '.venv', 'Scripts', 'kirocrew.exe'), '')
  assert.equal(kiroCrew.detect(context(win, { platform: 'win32' })), true)

  const mac = scratch()
  fs.mkdirSync(path.join(mac, 'Applications', 'Kiro Crew.app', 'Contents'), { recursive: true })
  fs.writeFileSync(path.join(mac, 'Applications', 'Kiro Crew.app', 'Contents', 'Info.plist'),
    '<plist><dict><key>CFBundleIdentifier</key><string>com.amazon.kiro.crew</string></dict></plist>')
  assert.equal(kiroCrew.detect(context(mac, { platform: 'darwin' })), true)
})

test('connect is refused: Kiro Crew has no provider of its own, and no harness state to pick one from', () => {
  const home = scratch()
  const file = kiroCrewPath(context(home))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const original = '{"agent": {"acp_backend": "codex"}}\n'
  fs.writeFileSync(file, original)
  assert.throws(() => kiroCrew.apply(context(home)), error => {
    assert.equal(error.code, 'ADAPTER_UNSUPPORTED')
    assert.match(error.message, /agent\.acp_backend/)
    assert.ok(!error.message.includes(testKey))
    return true
  })
  assert.equal(fs.readFileSync(file, 'utf8'), original)
})
