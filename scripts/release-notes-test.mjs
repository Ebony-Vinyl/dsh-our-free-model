import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-notes-'))
const read = name => fs.readFileSync(new URL('../' + name, import.meta.url), 'utf8')
const render = tag => execFileSync(process.execPath, [path.join(import.meta.dirname, 'release-notes.mjs'), tag], { cwd, encoding: 'utf8' }).trim()
const put = (file, body) => fs.writeFileSync(path.join(cwd, 'docs/releases', file), body)
try {
  fs.mkdirSync(path.join(cwd, 'docs/releases'), { recursive: true })
  for (const platform of ['windows', 'macos']) assert.match(read('.github/workflows/build-' + platform + '.yml'), /node scripts\/release-notes\.mjs/)
  put('3.1.0.md', 'legacy')
  assert.equal(render('v3.1.0'), 'legacy')
  put('v3.1.0.md', '# v3.1.0')
  assert.equal(render('v3.1.0'), 'legacy')
  const actual = read('docs/releases/v3.1.0.md').trim()
  put('v3.1.0.md', actual)
  for (const tag of ['v3.1.0', '3.1.0']) assert.equal(render(tag), actual)
  console.log('Release notes: both workflows, legacy name, heading-only and real v3.1.0 body passed')
} finally { fs.rmSync(cwd, { recursive: true, force: true }) }
