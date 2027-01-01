import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { claudeScience, findScience } from '../adapters/claude-science.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-claude-science-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const context = (home, extra = {}) => ({
  home, env: {}, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:8787', key: 'gw-key' },
  model: 'relay/glm-4.6',
  ...extra,
})
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

test('the daemon\'s program is found where its installers put it, else on PATH', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(findScience(context(home)), '')
    const local = path.join(home, '.local', 'bin', 'claude-science')
    write(local, '#!/bin/sh\n')
    assert.equal(findScience(context(home)), local)
    fs.rmSync(local)
    const bin = path.join(root, 'bin')
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, 'claude-science'), '')
    assert.equal(findScience(context(home, { env: { PATH: bin } })), path.join(bin, 'claude-science'))
    // Windows: the per-user Programs folder
    const localApp = path.join(root, 'local')
    const exe = path.join(localApp, 'Programs', 'ClaudeScience', 'claude-science.exe')
    write(exe, '')
    assert.equal(findScience(context(home, { platform: 'win32', env: { LOCALAPPDATA: localApp } })), exe)
    // macOS: the app's bundled binary
    const mac = path.join('/Applications', 'Claude Science.app', 'Contents', 'Resources', 'bin', 'claude-science')
    if (fs.existsSync(mac)) {
      assert.equal(findScience(context(home, { platform: 'darwin', env: { PATH: '' } })), mac)
    }
  } finally { done() }
})

test('detection is that program, and there is no config file to point at', () => {
  const { home, done } = scratch()
  try {
    assert.equal(claudeScience.detect(context(home)), false)
    write(path.join(home, '.local', 'bin', 'claude-science'), '#!/bin/sh\n')
    assert.equal(claudeScience.detect(context(home)), true)
    assert.throws(() => claudeScience.path(context(home)), error => error.code === 'ADAPTER_PATH_UNAVAILABLE')
  } finally { done() }
})

test('a file-only connect is refused: the connection is a daemon restarted with a variable', () => {
  const { home, done } = scratch()
  try {
    write(path.join(home, '.local', 'bin', 'claude-science'), '#!/bin/sh\n')
    assert.throws(() => claudeScience.apply(context(home)), error => error.code === 'ADAPTER_UNSUPPORTED')
    assert.deepEqual(fs.readdirSync(home), ['.local'])
  } finally { done() }
})
