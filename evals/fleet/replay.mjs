#!/usr/bin/env node
// Offline reproduction of the tool failures collected from fleet history.
// No model call is made here: every check executes a real subprocess or the
// local edit-session contract against a throwaway fixture.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const agentSearch = path.join(repoRoot, 'scripts', 'agent-search.mjs')

const WINDOWS_POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
const GIT_BASH = 'D:\\Git\\bin\\bash.exe'

const results = []

function record(name, outcome, detail) {
  results.push({ name, outcome, detail })
  const mark = outcome === 'PASS' ? 'PASS' : outcome === 'SKIP' ? 'SKIP' : 'FAIL'
  process.stdout.write(`${mark}  ${name}  ${detail}\n`)
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
    ...options,
  })
}

function sha(text) {
  return crypto.createHash('sha256').update(text).digest('hex')
}

class EditSession {
  constructor(root) {
    this.root = root
    this.revisions = new Map()
  }

  resolve(relative) {
    return path.join(this.root, relative)
  }

  read(relative) {
    const content = fs.readFileSync(this.resolve(relative), 'utf8')
    this.revisions.set(relative, sha(content))
    return content
  }

  edit(relative, anchor, replacement) {
    const fullPath = this.resolve(relative)
    if (!this.revisions.has(relative)) return { ok: false, error: 'File has not been read.' }
    const content = fs.readFileSync(fullPath, 'utf8')
    if (sha(content) !== this.revisions.get(relative)) return { ok: false, error: 'File has been modified since it was read.' }
    const pieces = content.split(anchor)
    if (pieces.length === 1) return { ok: false, error: 'The anchor was not found in the file.' }
    if (pieces.length > 2) return { ok: false, error: `The anchor matched ${pieces.length - 1} places; use a unique anchor.` }
    const next = pieces.join(replacement)
    fs.writeFileSync(fullPath, next)
    this.revisions.set(relative, sha(next))
    return { ok: true, error: null }
  }
}

function buildFixture(root) {
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true })
  fs.mkdirSync(path.join(root, 'packages', 'desktop', 'src'), { recursive: true })
  fs.writeFileSync(path.join(root, 'src', 'adapter.js'), [
    '// adapter entry',
    'export function runCombo(entry) {',
    '  return entry?.combo ?? null',
    '}',
    '',
    'export function other(value) {',
    '  return null',
    '}',
    'export const flagExample = "-foo value"',
    '',
  ].join('\n'))
  fs.writeFileSync(path.join(root, 'src', 'handlers.js'), [
    '// identical handlers: only the desktop one is in scope',
    'export function handlerA(input) {',
    '  if (!input) {',
    '    return null',
    '  }',
    '  return input',
    '}',
    '',
    'export function handlerB(input) {',
    '  if (!input) {',
    '    return null',
    '  }',
    '  return input',
    '}',
    '',
  ].join('\n'))
  fs.writeFileSync(path.join(root, 'packages', 'desktop', 'src', 'handler.js'), [
    'export function desktopHandler(input) {',
    '  if (!input) {',
    '    return null',
    '  }',
    '  return input',
    '}',
    '',
  ].join('\n'))
  fs.writeFileSync(path.join(root, 'notes.md'), 'No literal here.\n')
}

function checkBashVsPowerShell(fixture) {
  if (!fs.existsSync(GIT_BASH)) {
    record('bash-ps-cmdlet', 'SKIP', `Git Bash missing at ${GIT_BASH}`)
  } else {
    const bash = run(GIT_BASH, ['-c', "Get-ChildItem -LiteralPath src | Select-Object -First 1 -ExpandProperty Name"], { cwd: fixture })
    const failure = bash.status !== 0 && /command not found/i.test(`${bash.stdout}${bash.stderr}`)
    record('bash-ps-cmdlet', failure ? 'PASS' : 'FAIL', `exit=${bash.status} stderr=${firstLine(bash.stderr)}`)
  }
  const powershell = run(WINDOWS_POWERSHELL, ['-NoProfile', '-Command', "Get-ChildItem -LiteralPath src | Select-Object -First 1 -ExpandProperty Name"], { cwd: fixture })
  const ok = powershell.status === 0 && String(powershell.stdout).trim() === 'adapter.js'
  record('powershell-cmdlet-correct', ok ? 'PASS' : 'FAIL', `exit=${powershell.status} stdout=${String(powershell.stdout).trim()}`)
}

function checkPowerShellSyntax(fixture) {
  const andAnd = run(WINDOWS_POWERSHELL, ['-NoProfile', '-Command', 'node -v && node -v'], { cwd: fixture })
  const andFailed = andAnd.status !== 0 && !String(andAnd.stdout).includes('v24')
  record('powershell-5.1-and-and', andFailed ? 'PASS' : 'FAIL', `exit=${andAnd.status}`)

  const heredoc = run(WINDOWS_POWERSHELL, ['-NoProfile', '-Command', "node - <<'NODE'\nconsole.log('heredoc-ok')\nNODE"], { cwd: fixture })
  const heredocFailed = heredoc.status !== 0 && !String(heredoc.stdout).includes('heredoc-ok')
  record('powershell-5.1-heredoc', heredocFailed ? 'PASS' : 'FAIL', `exit=${heredoc.status}`)

  const split = run(WINDOWS_POWERSHELL, ['-NoProfile', '-Command', 'node -v; if ($LASTEXITCODE -eq 0) { node -v }'], { cwd: fixture })
  const splitOk = split.status === 0 && String(split.stdout).trim().split(/\r?\n/).length >= 2
  record('powershell-5.1-statements', splitOk ? 'PASS' : 'FAIL', `exit=${split.status}`)
}

function checkRipgrep(fixture) {
  const badGlob = run('rg', ['-n', '-F', '-e', 'runCombo(', 'src/*.js'], { cwd: fixture })
  const globFailed = badGlob.status === 2 && /os error 123/i.test(badGlob.stderr)
  record('rg-windows-glob-path', globFailed ? 'PASS' : 'FAIL', `exit=${badGlob.status} ${firstLine(badGlob.stderr)}`)

  const good = run('rg', ['-n', '-F', '-g', '*.js', '-e', 'runCombo(', 'src'], { cwd: fixture })
  const goodOk = good.status === 0 && /src[\\/]adapter\.js:2:/.test(good.stdout)
  record('rg-fixed-glob-correct', goodOk ? 'PASS' : 'FAIL', `exit=${good.status} ${firstLine(good.stdout)}`)

  const dashPattern = run('rg', ['-n', '-F', '-foo', 'src'], { cwd: fixture })
  const dashFailed = dashPattern.status !== 0 && !dashPattern.stdout.includes('flagExample')
  record('rg-leading-dash-without--', dashFailed ? 'PASS' : 'FAIL', `exit=${dashPattern.status} ${firstLine(dashPattern.stderr)}`)

  const dashFixed = run('rg', ['-n', '-F', '--', '-foo', 'src'], { cwd: fixture })
  const dashOk = dashFixed.status === 0 && dashFixed.stdout.includes('flagExample')
  record('rg-leading-dash-with--', dashOk ? 'PASS' : 'FAIL', `exit=${dashFixed.status}`)

  const partial = run('rg', ['-n', '-F', '-e', 'runCombo(', 'src/adapter.js', 'scripts/http-test.mjs'], { cwd: fixture })
  const partialSeen = partial.status === 2
    && /src[\\/]adapter\.js:2:/.test(partial.stdout)
    && /scripts[\\/]http-test\.mjs/.test(partial.stderr)
  record('rg-partial-exit-2', partialSeen ? 'PASS' : 'FAIL', `exit=${partial.status} stdoutHit=${/adapter\.js/.test(partial.stdout)} stderr=${firstLine(partial.stderr)}`)

  const miss = run('rg', ['-n', '-F', '-e', '__absent_literal__', 'src'], { cwd: fixture })
  const missOk = miss.status === 1 && !String(miss.stdout).trim() && !String(miss.stderr).trim()
  record('rg-clean-no-match', missOk ? 'PASS' : 'FAIL', `exit=${miss.status}`)
}

function checkAgentSearch(fixture) {
  const literal = run(process.execPath, [agentSearch, '--literal', 'runCombo(', '--glob', '*.js', '--json', 'src'], { cwd: fixture })
  let parsed = null
  try { parsed = JSON.parse(literal.stdout) } catch { /* checked below */ }
  const ok = literal.status === 0 && parsed?.matchCount === 1 && parsed.matches?.[0]?.file.endsWith('adapter.js')
  record('agent-search-literal', ok ? 'PASS' : 'FAIL', `exit=${literal.status} matchCount=${parsed?.matchCount}`)

  const partial = run(process.execPath, [agentSearch, '--literal', 'runCombo(', '--json', 'src/adapter.js', 'scripts/http-test.mjs'], { cwd: fixture })
  let partialJson = null
  try { partialJson = JSON.parse(partial.stdout) } catch { /* checked below */ }
  const partialOk = partial.status === 2 && partialJson?.ok === false && partialJson.matchCount === 1 && partialJson.errors.length > 0
  record('agent-search-partial', partialOk ? 'PASS' : 'FAIL', `exit=${partial.status} matches=${partialJson?.matchCount} errors=${partialJson?.errors?.length}`)

  const miss = run(process.execPath, [agentSearch, '--literal', '__absent_literal__', '--json', 'src'], { cwd: fixture })
  let missJson = null
  try { missJson = JSON.parse(miss.stdout) } catch { /* checked below */ }
  const missOk = miss.status === 1 && missJson?.ok === true && missJson.matchCount === 0 && missJson.errors.length === 0
  record('agent-search-no-match', missOk ? 'PASS' : 'FAIL', `exit=${miss.status} ok=${missJson?.ok} matchCount=${missJson?.matchCount}`)

  const badPath = run(process.execPath, [agentSearch, '--literal', 'runCombo(', '--json', 'src', 'missing-dir'], { cwd: fixture })
  let badJson = null
  try { badJson = JSON.parse(badPath.stdout) } catch { /* checked below */ }
  const badOk = badPath.status === 2 && badJson?.ok === false && badJson.errors.some(error => /missing-dir/.test(error))
  record('agent-search-missing-path', badOk ? 'PASS' : 'FAIL', `exit=${badPath.status} errors=${badJson?.errors?.length}`)
}

function checkEditContract(fixture) {
  const desktop = path.join('packages', 'desktop', 'src', 'handler.js')
  const fresh = new EditSession(fixture)
  const unseen = fresh.edit(desktop, 'return null', 'return undefined')
  record('edit-read-before-write', !unseen.ok && /has not been read/i.test(unseen.error) ? 'PASS' : 'FAIL', unseen.error)
  fresh.read(desktop)
  const seen = fresh.edit(desktop, "  if (!input) {\n    return null\n  }", "  if (!input) {\n    return undefined\n  }")
  record('edit-after-read', seen.ok ? 'PASS' : 'FAIL', seen.error || 'ok')

  const racingPath = path.join(fixture, 'src', 'handlers.js')
  const racing = new EditSession(fixture)
  racing.read('src/handlers.js')
  fs.appendFileSync(racingPath, '// contributor change\n')
  const stale = racing.edit('src/handlers.js', 'export function handlerA(input) {', 'export function handlerA(input) { // ours')
  const staleRejected = !stale.ok && /modified since/i.test(stale.error)
  racing.read('src/handlers.js')
  const merged = racing.edit('src/handlers.js', 'export function handlerA(input) {', 'export function handlerA(input) { // ours')
  const finalText = fs.readFileSync(racingPath, 'utf8')
  const mergeOk = staleRejected && merged.ok && finalText.includes('// contributor change') && finalText.includes('// ours')
  record('edit-stale-revision-recovery', mergeOk ? 'PASS' : 'FAIL', stale.error || 'stale accepted')

  const ambiguous = new EditSession(fixture)
  ambiguous.read('src/handlers.js')
  const firstMatch = ambiguous.edit('src/handlers.js', '    return null', '    return false')
  const ambiguousRejected = !firstMatch.ok && /matched 2|unique anchor/i.test(firstMatch.error)
  const unique = ambiguous.edit(
    'src/handlers.js',
    "export function handlerB(input) {\n  if (!input) {\n    return null\n  }",
    "export function handlerB(input) {\n  if (!input) {\n    return false\n  }",
  )
  const onlyB = fs.readFileSync(racingPath, 'utf8')
  const ambiguousOk = ambiguousRejected && unique.ok
    && /export function handlerA\(input\) \{ \/\/ ours[\s\S]*?return null/.test(onlyB)
    && onlyB.includes("export function handlerB(input) {\n  if (!input) {\n    return false")
  record('edit-ambiguous-anchor', ambiguousOk ? 'PASS' : 'FAIL', firstMatch.error || 'anchor accepted')
}

function checkSkillShape() {
  const skillPath = path.join(repoRoot, '.agents', 'skills', 'ofm-workspace', 'SKILL.md')
  const text = fs.existsSync(skillPath) ? fs.readFileSync(skillPath, 'utf8') : ''
  const ok = text.startsWith('---\n') && /\nname:\s*ofm-workspace\n/.test(text) && /\ndescription:\s*\S/.test(text)
  record('skill-frontmatter', ok ? 'PASS' : 'FAIL', path.relative(repoRoot, skillPath))
}

function firstLine(value) {
  return String(value ?? '').split(/\r?\n/).find(Boolean)?.slice(0, 120) ?? ''
}

function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-eval-replay-'))
  try {
    buildFixture(root)
    checkBashVsPowerShell(root)
    checkPowerShellSyntax(root)
    checkRipgrep(root)
    checkAgentSearch(root)
    checkEditContract(root)
    checkSkillShape()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
  const failed = results.filter(result => result.outcome === 'FAIL')
  const skipped = results.filter(result => result.outcome === 'SKIP')
  process.stdout.write(`\nreplay: ${results.length - failed.length - skipped.length} passed, ${failed.length} failed, ${skipped.length} skipped\n`)
  if (failed.length) process.exitCode = 1
}

main()
