import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { releaseNotesPubliclyAllowed } from '../packages/standalone/release-notes.mjs'

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-notes-'))
const read = name => fs.readFileSync(new URL('../' + name, import.meta.url), 'utf8')
const render = tag => execFileSync(process.execPath, [path.join(import.meta.dirname, 'release-notes.mjs'), tag], {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}).trim()
const put = (file, body) => fs.writeFileSync(path.join(cwd, 'docs/releases', file), body)
try {
  fs.mkdirSync(path.join(cwd, 'docs/releases'), { recursive: true })
  for (const platform of ['windows', 'macos']) assert.match(read('.github/workflows/build-' + platform + '.yml'), /node scripts\/release-notes\.mjs/)
  put('3.1.0.md', 'legacy')
  assert.equal(render('v3.1.0'), 'legacy')
  put('v3.1.0.md', '# v3.1.0')
  assert.equal(render('v3.1.0'), 'legacy')
  const clean = '# v3.1.0\n\n这一版修复了若干连接问题。'
  put('v3.1.0.md', clean)
  for (const tag of ['v3.1.0', '3.1.0']) assert.equal(render(tag), clean)
  const legacyPublic = '# v3.1.5\n\nTRAE 渠道上下文修复与 EAC 模型维护。'
  put('v3.1.5.md', legacyPublic)
  assert.equal(render('v3.1.5'), legacyPublic)
  assert.equal(releaseNotesPubliclyAllowed(legacyPublic, 'v3.1.5'), true)
  assert.equal(releaseNotesPubliclyAllowed(legacyPublic, 'v3.2.0'), false)
  assert.equal(releaseNotesPubliclyAllowed(clean, 'v3.2.0'), true)
  assert.equal(releaseNotesPubliclyAllowed(read('docs/releases/v3.1.5.md'), 'v3.1.5'), true)
  for (const forbidden of [
    '# v3.2.0\n\n由 Dahl Inference 提供。',
    '# v3.2.0\n\nNVIDIA channel note',
    '# v3.2.0\n\nTRAE 渠道修复',
    '# v3.2.0\n\nKilo 免费池调整',
  ]) {
    put('v3.2.0.md', forbidden)
    assert.throws(() => render('v3.2.0'), 'model channel names must fail release-note generation')
  }
  assert.equal(releaseNotesPubliclyAllowed(read('feed/announcements.json')), true)
  console.log('Release notes: workflows, legacy name, clean body, channel-name guard and artifact policy passed')
} finally { fs.rmSync(cwd, { recursive: true, force: true }) }
