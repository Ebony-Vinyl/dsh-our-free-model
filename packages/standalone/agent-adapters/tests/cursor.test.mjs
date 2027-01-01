import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import cursor, { cursorPath } from '../adapters/cursor.mjs'
const testKey = ['test', 'gateway', 'key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-cursor-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, env = {}) => ({
  home,
  env: { PATH: '', ...env },
  platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: testKey },
  model: 'auto',
})

test('cursor points at ~/.cursor/cli-config.json', () => {
  const home = scratch()
  assert.equal(cursor.path(context(home)), path.join(home, '.cursor', 'cli-config.json'))
  assert.equal(cursorPath(context(home)), path.join(home, '.cursor', 'cli-config.json'))
})

test('cursor detects cli-config.json or the cursor-agent command, never the folder', () => {
  const home = scratch()
  assert.equal(cursor.detect(context(home)), false)

  // the Cursor editor makes ~/.cursor with no cursor-agent anywhere
  fs.mkdirSync(path.join(home, '.cursor'), { recursive: true })
  fs.writeFileSync(path.join(home, '.cursor', 'argv.json'), '{}\n')
  assert.equal(cursor.detect(context(home)), false)

  fs.writeFileSync(path.join(home, '.cursor', 'cli-config.json'), '{}\n')
  assert.equal(cursor.detect(context(home)), true)

  const bin = path.join(scratch(), 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'cursor-agent'), '')
  assert.equal(cursor.detect(context(scratch(), { PATH: bin })), true)

  // a file where ~/.cursor would be is another tool's
  const other = scratch()
  fs.writeFileSync(path.join(other, '.cursor'), 'not a folder\n')
  assert.equal(cursor.detect(context(other)), false)
})

test('cursor refuses a connect: cli-config.json has no endpoint field', () => {
  const home = scratch()
  const file = path.join(home, '.cursor', 'cli-config.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const original = Buffer.from(`${JSON.stringify({ model: { modelId: 'auto' }, hasChangedDefaultModel: false }, null, 2)}\n`)
  fs.writeFileSync(file, original)
  assert.throws(
    () => cursor.apply(context(home)),
    error => error.code === 'ADAPTER_UNSUPPORTED' &&
      /cli-config\.json/.test(error.message) &&
      /base URL/.test(error.message),
  )
  assert.deepEqual(fs.readFileSync(file), original)
})
