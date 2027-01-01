import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig } from '../../../local-hub/agents/formats.mjs'
import { gemini } from '../adapters/gemini.mjs'
import { restoreFile } from '../helpers.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-gemini-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const context = (home, extra = {}) => ({
  home, env: {}, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:8787', key: 'gw-key' },
  model: 'relay/glm-4.6',
  ...extra,
})
const readJson = file => JSON.parse(JSON.stringify(parseConfig(fs.readFileSync(file, 'utf8'), 'jsonc')))
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}
const envValue = (text, name) => {
  const line = text.split('\n').reverse().find(row => new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`).test(row))
  return line === undefined ? null : line.slice(line.indexOf('=') + 1).trim()
}

test('connect writes the gateway to .env and the API-key sign-in to settings.json', () => {
  const { home, done } = scratch()
  try {
    const settings = path.join(home, '.gemini', 'settings.json')
    const env = path.join(home, '.gemini', '.env')
    const original = `{
  // my own settings stay
  "theme": "GitHub",
  "security": {"auth": {"selectedType": "oauth-personal"}}
}
`
    write(settings, original)
    write(env, '# my own variables\nMY_OWN=1\n')
    const entries = gemini.apply(context(home))
    assert.deepEqual(entries.map(entry => entry.file), [env, settings])
    assert.equal(entries[0].format, 'env')

    const value = readJson(settings)
    assert.equal(value.security.auth.selectedType, 'gemini-api-key')
    assert.equal(value.security.auth.other, undefined)
    assert.equal(value.model.name, 'relay/glm-4.6')
    assert.equal(value.theme, 'GitHub')
    assert.match(fs.readFileSync(settings, 'utf8'), /\/\/ my own settings stay/)

    const text = fs.readFileSync(env, 'utf8')
    assert.equal(envValue(text, 'GOOGLE_GEMINI_BASE_URL'), 'http://127.0.0.1:8787')
    assert.equal(envValue(text, 'GEMINI_API_KEY'), 'gw-key')
    assert.match(text, /# my own variables/)
    assert.equal(envValue(text, 'MY_OWN'), '1')

    restoreFile(entries[0].before)
    restoreFile(entries[1].before)
    assert.equal(fs.readFileSync(settings, 'utf8'), original)
    assert.equal(fs.readFileSync(env, 'utf8'), '# my own variables\nMY_OWN=1\n')
  } finally { done() }
})

test('an existing dotenv is edited in place: quotes, CRLF, comments and a key set twice', () => {
  const { home, done } = scratch()
  try {
    const env = path.join(home, '.gemini', '.env')
    const original = 'export GEMINI_API_KEY="old"\r\n# comment\r\nOTHER=2\r\nGEMINI_API_KEY=first\r\n'
    write(env, original)
    const entries = gemini.apply(context(home))
    const text = fs.readFileSync(env, 'utf8')
    // one line added (the base URL), every line still ends with CRLF
    assert.equal(text.split('\r\n').length, original.split('\r\n').length + 1)
    assert.equal(text.replaceAll('\r\n', '').includes('\n'), false)
    assert.equal(envValue(text, 'GEMINI_API_KEY'), 'gw-key')
    assert.match(text, /# comment/)
    assert.equal(envValue(text, 'OTHER'), '2')
    // the last of two lines is the one a dotenv reader takes
    const keyLines = text.split('\r\n').filter(row => /GEMINI_API_KEY/.test(row))
    assert.equal(keyLines.length, 2)
    assert.equal(keyLines.at(-1), 'GEMINI_API_KEY=gw-key')
    restoreFile(entries[0].before)
    assert.equal(fs.readFileSync(env, 'utf8'), original)
  } finally { done() }
})

test('a fresh connect creates both files; disconnect deletes them', () => {
  const { home, done } = scratch()
  try {
    const settings = path.join(home, '.gemini', 'settings.json')
    const env = path.join(home, '.gemini', '.env')
    const entries = gemini.apply(context(home))
    assert.deepEqual(entries.map(entry => entry.before.existed), [false, false])
    assert.equal(fs.existsSync(settings), true)
    assert.equal(fs.existsSync(env), true)
    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.existsSync(settings), false)
    assert.equal(fs.existsSync(env), false)
  } finally { done() }
})

test('a malformed settings file refuses the connect with the .env untouched', () => {
  const { home, done } = scratch()
  try {
    const settings = path.join(home, '.gemini', 'settings.json')
    const env = path.join(home, '.gemini', '.env')
    const broken = '{"security": {"auth": {"selectedType": "oauth-personal"}\n'
    write(settings, broken)
    const originalEnv = 'KEEP=1\n'
    write(env, originalEnv)
    assert.throws(() => gemini.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(settings, 'utf8'), broken)
    assert.equal(fs.readFileSync(env, 'utf8'), originalEnv)
  } finally { done() }
})

test('detection is the binary alone: ~/.gemini alone says nothing', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(gemini.detect(context(home)), false)
    for (const dir of ['antigravity', 'config', 'antigravity-cli']) {
      fs.mkdirSync(path.join(home, '.gemini', dir), { recursive: true })
    }
    fs.writeFileSync(path.join(home, '.gemini', 'GEMINI.md'), 'rules')
    assert.equal(gemini.detect(context(home)), false)
    const bin = path.join(root, 'bin')
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, 'gemini'), '')
    assert.equal(gemini.detect(context(home, { env: { PATH: bin } })), true)
    // a file where the folder would be is no Gemini CLI either
    const other = path.join(root, 'home2')
    fs.mkdirSync(other, { recursive: true })
    fs.writeFileSync(path.join(other, '.gemini'), 'not a folder')
    assert.equal(gemini.detect(context(other, { env: { PATH: bin } })), false)
  } finally { done() }
})
