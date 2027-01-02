import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import mu, { muDir, muPath, notMuAgent } from '../adapters/mu.mjs'
import { restoreFile } from '../helpers.mjs'
const testKey = ['test', 'gateway', 'key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-mu-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, env = {}, platform = 'linux') => ({
  home,
  env: { PATH: '', ...env },
  platform,
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: testKey },
  model: 'moonshot/kimi-k3',
})

const disconnect = entries => { for (const entry of [...entries].reverse()) restoreFile(entry.before) }

test('mu writes Pi\'s two files in ~/.mu/agent and restores them byte for byte', () => {
  const home = scratch()
  const dir = path.join(home, '.mu', 'agent')
  fs.mkdirSync(dir, { recursive: true })
  const settingsFile = path.join(dir, 'settings.json')
  const modelsFile = path.join(dir, 'models.json')
  const judge = path.join(dir, 'mu.json')
  const settingsOriginal = Buffer.from(`${JSON.stringify({ defaultProvider: 'openai', defaultModel: 'gpt-6' }, null, 2)}\n`)
  const modelsOriginal = Buffer.from(`${JSON.stringify({
    providers: { openai: { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1' } },
  }, null, 2)}\n`)
  const judgeOriginal = Buffer.from('{"judge":"local"}\n')
  fs.writeFileSync(settingsFile, settingsOriginal)
  fs.writeFileSync(modelsFile, modelsOriginal)
  fs.writeFileSync(judge, judgeOriginal)

  const ctx = context(home)
  assert.equal(mu.path(ctx), settingsFile)
  assert.equal(mu.detect(ctx), true)
  const entries = mu.apply(ctx)

  const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
  assert.equal(settings.defaultProvider, 'magpie')
  assert.equal(settings.defaultModel, 'moonshot/kimi-k3')
  assert.deepEqual(JSON.parse(fs.readFileSync(modelsFile, 'utf8')).providers.magpie, {
    name: 'magpie',
    baseUrl: 'http://127.0.0.1:18900/v1',
    api: 'openai-completions',
    apiKey: testKey,
    compat: { sendSessionAffinityHeaders: true },
    models: [{ id: 'moonshot/kimi-k3', name: 'moonshot/kimi-k3', reasoning: false }],
  })
  // the judge is mu's own and is never touched (mu.json, MU_JUDGE)
  assert.deepEqual(fs.readFileSync(judge), judgeOriginal)
  assert.equal(entries.some(entry => entry.file === judge), false)

  disconnect(entries)
  assert.deepEqual(fs.readFileSync(settingsFile), settingsOriginal)
  assert.deepEqual(fs.readFileSync(modelsFile), modelsOriginal)
})

test('mu takes its four folder variables with ~ expanded, then ~/.kyrn, then ~/.mu', () => {
  const home = scratch()
  const one = path.join(home, 'one')
  const two = path.join(home, 'two')
  const three = path.join(home, 'three')
  const four = path.join(home, 'four')
  assert.equal(muDir(context(home)), path.join(home, '.mu', 'agent'))
  assert.equal(muDir(context(home, { MU_AGENT_DIR: '~/one' })), one)
  assert.equal(muDir(context(home, { MU_AGENT_DIR: '~/one', KYRN_AGENT_DIR: two })), one)
  assert.equal(muDir(context(home, { KYRN_AGENT_DIR: two, MU_CODING_AGENT_DIR: three })), two)
  assert.equal(muDir(context(home, { MU_CODING_AGENT_DIR: three, KYRN_CODING_AGENT_DIR: four })), three)
  assert.equal(muDir(context(home, { KYRN_CODING_AGENT_DIR: '~/four' })), four)
  // a relative folder is mu's working directory's, which Go can't know
  assert.equal(muDir(context(home, { MU_AGENT_DIR: 'relative' })), path.join(home, '.mu', 'agent'))

  // mu's old home, while ~/.mu isn't a folder and ~/.kyrn is
  fs.mkdirSync(path.join(home, '.kyrn', 'agent'), { recursive: true })
  assert.equal(muDir(context(home)), path.join(home, '.kyrn', 'agent'))
  fs.mkdirSync(path.join(home, '.mu', 'agent'), { recursive: true })
  assert.equal(muDir(context(home)), path.join(home, '.mu', 'agent'))
})

test('mu refuses a mu on PATH that is maildir-utils\' and takes mu-agent\'s own', () => {
  const home = scratch()
  const bin = path.join(home, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  const maildir = path.join(bin, 'mu')
  fs.writeFileSync(maildir, Buffer.from('\u007fELF\u0002\u0001\u0001\u0000 GNU maildir-utils mu\n'))
  assert.equal(notMuAgent(maildir), true)
  assert.equal(mu.detect(context(home, { PATH: bin })), false)

  // npm's shim on Windows: a .cmd naming mu.mjs
  fs.writeFileSync(path.join(bin, 'mu.cmd'), '@node "%~dp0\\node_modules\\mu-agent\\kyrn\\bin\\mu.mjs" %*\n')
  assert.equal(notMuAgent(path.join(bin, 'mu.cmd')), false)
  assert.equal(mu.detect(context(home, { PATH: bin, PATHEXT: '.CMD' }, 'win32')), true)

  fs.rmSync(path.join(bin, 'mu.cmd'))
  fs.rmSync(maildir)
  const launcher = path.join(bin, 'mu')
  fs.writeFileSync(launcher, '#!/usr/bin/env node\nimport("./mu-agent/dist/kyrn/bin/mu.mjs")\n')
  assert.equal(mu.detect(context(home, { PATH: bin })), true)
})

test('mu follows a link to kyrn/bin/mu.mjs', { skip: process.platform === 'win32' }, () => {
  const home = scratch()
  const target = path.join(home, 'mu-agent', 'kyrn', 'bin', 'mu.mjs')
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, '#!/usr/bin/env node\n')
  const bin = path.join(home, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  const link = path.join(bin, 'mu')
  fs.symlinkSync(target, link)
  assert.equal(notMuAgent(link), false)
  assert.equal(mu.detect(context(home, { PATH: bin })), true)
})

test('mu refuses a malformed file and leaves both alone', () => {
  const home = scratch()
  const dir = path.join(home, '.mu', 'agent')
  fs.mkdirSync(dir, { recursive: true })
  const settingsFile = path.join(dir, 'settings.json')
  const modelsFile = path.join(dir, 'models.json')
  const broken = Buffer.from('{"defaultProvider": "magpie"')
  fs.writeFileSync(settingsFile, broken)
  assert.throws(() => mu.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(settingsFile), broken)
  assert.equal(fs.existsSync(modelsFile), false)

  fs.writeFileSync(settingsFile, '{"defaultProvider":"openai"}\n')
  fs.writeFileSync(modelsFile, '{"providers":"nope"}\n')
  assert.throws(() => mu.apply(context(home)), { code: 'CONFIG_SCHEMA_CONFLICT' })
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), '{"defaultProvider":"openai"}\n')
  assert.equal(fs.readFileSync(modelsFile, 'utf8'), '{"providers":"nope"}\n')
})
