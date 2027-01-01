import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import paimon, { paimonDir } from '../adapters/paimon.mjs'
import { restoreFile } from '../helpers.mjs'
const testKey = ['test','gateway','key'].join('-')
const zaiKey = ['zai','fixture'].join('-')
const proxyKey = ['proxy','fixture'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-paimon-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, env = {}) => ({
  home, env, platform: process.platform,
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: testKey },
  model: 'deepseek/pro',
})

test('paimon writes litellm, keeps the user window and unknown keys, restores bytes', () => {
  const home = scratch()
  const file = path.join(home, '.config', 'paimon', 'config.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const original = Buffer.from(JSON.stringify({
    model: 'zai:glm-5.2',
    providers: {
      zai: { api_key: zaiKey },
      litellm: { api_base: 'http://proxy.example/v1', api_key: proxyKey },
    },
    theme: 'dracula',
    compaction: { enabled: true, context_window: 64000 },
    skills: ['~/.claude/skills'],
  }, null, 2) + '\n')
  fs.writeFileSync(file, original)

  const ctx = context(home)
  assert.equal(paimon.path(ctx), file)
  assert.equal(paimon.detect(ctx), true)

  const [touched] = paimon.apply(ctx)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(written.model, 'litellm:deepseek/pro')
  assert.deepEqual(written.providers.litellm, { api_base: 'http://127.0.0.1:18900/v1', api_key: testKey })
  assert.deepEqual(written.providers.zai, { api_key: zaiKey })
  assert.deepEqual(written.compaction, { enabled: true, context_window: 64000 })
  assert.equal(written.theme, 'dracula')
  assert.deepEqual(written.skills, ['~/.claude/skills'])

  restoreFile(touched.before)
  assert.deepEqual(fs.readFileSync(file), original)
})

test('paimon drops a context window it cannot keep and makes/removes the file', () => {
  const home = scratch()
  const ctx = context(home)
  const file = path.join(home, '.config', 'paimon', 'config.json')
  assert.equal(paimon.detect(ctx), false)
  const [touched] = paimon.apply(ctx)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(written.model, 'litellm:deepseek/pro')
  assert.equal(Object.hasOwn(written, 'compaction'), false)
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o077, 0)
  restoreFile(touched.before)
  assert.equal(fs.existsSync(file), false)
})

test('paimon refuses a malformed file without touching it', () => {
  const home = scratch()
  const file = path.join(home, '.config', 'paimon', 'config.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const broken = Buffer.from('{ "model": "zai:glm-5.2", ')
  fs.writeFileSync(file, broken)
  assert.throws(() => paimon.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(file), broken)
})

test('paimon takes PAIMON_CONFIG_HOME only as a whole path', () => {
  const home = scratch()
  const elsewhere = path.join(home, 'elsewhere')
  assert.equal(paimonDir(context(home, { PAIMON_CONFIG_HOME: elsewhere })), elsewhere)
  assert.equal(paimonDir(context(home, { PAIMON_CONFIG_HOME: 'relative' })), path.join(home, '.config', 'paimon'))
})
