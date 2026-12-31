#!/usr/bin/env node
// Windows-safe ripgrep wrapper for coding agents.
// Never goes through a shell, always reports exit status and path errors,
// and treats "no match" (exit 1) differently from "some paths failed" (exit 2).
import { spawnSync } from 'node:child_process'
import path from 'node:path'

const USAGE = `Usage: node scripts/agent-search.mjs [options] <pattern> [paths...]

Options:
  -l, --literal          Match pattern literally instead of as a regex
  -i, --ignore-case      Case-insensitive search
  -g, --glob <glob>      Restrict files (repeatable), e.g. -g "*.js"
  -m, --max-count <n>    Stop after n matches per file
      --max-results <n>  Cap printed matches (default 200)
      --path <dir>       Run from this directory (default: current directory)
      --json             Print a JSON summary instead of text lines
  -h, --help             Show this help

Exit codes: 0 = matches, 1 = no matches, 2 = error or some path failed.`

function fail(message, code = 64) {
  process.stderr.write(`${message}\n`)
  process.exitCode = code
}

function parseArgs(argv) {
  const options = { literal: false, ignoreCase: false, globs: [], maxCount: null, maxResults: 200, cwd: process.cwd(), json: false }
  const positional = []
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--') {
      positional.push(...argv.slice(index + 1))
      break
    }
    if (arg === '-h' || arg === '--help') return { help: true }
    if (arg === '-l' || arg === '--literal') { options.literal = true; continue }
    if (arg === '-i' || arg === '--ignore-case') { options.ignoreCase = true; continue }
    if (arg === '--json') { options.json = true; continue }
    if (arg === '-g' || arg === '--glob') { options.globs.push(requireValue(argv, ++index, arg)); continue }
    if (arg === '-m' || arg === '--max-count') { options.maxCount = parseCount(requireValue(argv, ++index, arg), arg); continue }
    if (arg === '--max-results') { options.maxResults = parseCount(requireValue(argv, ++index, arg), arg); continue }
    if (arg === '--path') { options.cwd = path.resolve(requireValue(argv, ++index, arg)); continue }
    if (arg.startsWith('-') && arg.length > 1) throw new Error(`Unknown option: ${arg}`)
    positional.push(arg)
  }
  if (!positional.length) throw new Error('Missing search pattern.')
  return { ...options, pattern: positional[0], paths: positional.slice(1) }
}

function requireValue(argv, index, flag) {
  const value = argv[index]
  if (value === undefined) throw new Error(`${flag} requires a value.`)
  return value
}

function parseCount(value, flag) {
  const n = Number(value)
  if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} requires a positive integer.`)
  return n
}

function runRipgrep(options) {
  const args = ['--json', '--color', 'never', '--no-heading']
  if (options.literal) args.push('--fixed-strings')
  if (options.ignoreCase) args.push('--ignore-case')
  for (const glob of options.globs) args.push('--glob', glob)
  if (options.maxCount) args.push('--max-count', String(options.maxCount))
  args.push('--', options.pattern, ...(options.paths.length ? options.paths : ['.']))
  const result = spawnSync(process.env.OFM_EVAL_RG || 'rg', args, {
    cwd: options.cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  })
  return result
}

function parseMatches(stdout, limit) {
  const matches = []
  let total = 0
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (event.type !== 'match') continue
    const data = event.data ?? {}
    const file = data.path?.text ?? ''
    const lineNumber = data.line_number ?? null
    const start = data.submatches?.[0]?.start ?? 0
    const text = String(data.lines?.text ?? '').replace(/\r?\n$/, '')
    total += 1
    if (matches.length < limit) matches.push({ file, line: lineNumber, column: start + 1, text })
  }
  return { matches, total }
}

function main() {
  let options
  try { options = parseArgs(process.argv.slice(2)) } catch (error) { fail(error.message); return }
  if (options.help) { process.stdout.write(`${USAGE}\n`); return }
  const result = runRipgrep(options)
  if (result.error) {
    const message = `Failed to start rg: ${result.error.message}`
    if (options.json) process.stdout.write(`${JSON.stringify({ ok: false, exitCode: 2, error: message, matches: [] }, null, 2)}\n`)
    fail(message, 2)
    return
  }
  const status = result.status ?? 2
  const { matches, total } = parseMatches(result.stdout, options.maxResults)
  const stderr = String(result.stderr ?? '').trim()
  const errors = stderr ? stderr.split(/\r?\n/).filter(Boolean) : []
  const payload = {
    ok: status === 0 || status === 1,
    exitCode: status,
    pattern: options.pattern,
    literal: options.literal,
    cwd: options.cwd,
    globs: options.globs,
    matchCount: total,
    matches,
    errors,
    ...(total > matches.length ? { truncated: true } : {}),
  }
  if (options.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  } else {
    for (const match of matches) process.stdout.write(`${match.file}:${match.line}:${match.column}: ${match.text}\n`)
    if (total > matches.length) process.stdout.write(`... ${total - matches.length} more matches not shown\n`)
    if (errors.length) for (const error of errors) process.stderr.write(`${error}\n`)
    if (total === 0 && status === 0) process.stderr.write('rg reported success but returned no match events.\n')
    if (total === 0 && status === 1) process.stderr.write('No matches.\n')
  }
  process.exitCode = status
}

main()
