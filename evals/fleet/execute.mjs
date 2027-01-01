#!/usr/bin/env node
// Generative action eval: the model must produce the concrete next tool call.
// Graders execute safe fixture commands or validate the call arguments, so a
// baseline that misunderstands the host/tools actually fails these cases.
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
const DEFAULT_BASE_URL = process.env.OFM_EVAL_URL || ''
const DEFAULT_MODEL = process.env.OFM_EVAL_MODEL || ''

const TOOL_SCHEMAS = {
  shell: '{"command": string, "shell": "powershell"|"bash"}',
  search: '{"pattern": string, "path"?: string, "glob"?: string, "literal"?: boolean}',
  read: '{"path": string}',
  edit: '{"path": string, "old_text": string, "new_text": string}',
  strategy: '{"choice": string, "reason"?: string}',
  plan: '{"action": string}',
  run: '{"jobId"?: string, "request"?: string}',
  inspect: '{"target": string, "path"?: string}',
  agent_search: '{"pattern": string, "literal"?: boolean, "glob"?: string, "path"?: string}',
}

function parseArgs(argv) {
  const options = {
    profiles: ['baseline', 'candidate'],
    cases: null,
    trials: 1,
    model: DEFAULT_MODEL,
    baseUrl: DEFAULT_BASE_URL,
    timeoutMs: 90_000,
    out: null,
    verbose: false,
  }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    const value = () => {
      const next = argv[++index]
      if (next === undefined) throw new Error(`${arg} requires a value`)
      return next
    }
    if (arg === '--profile') {
      const raw = value()
      options.profiles = raw === 'all' ? ['baseline', 'candidate'] : raw.split(',')
    }
    else if (arg === '--cases') options.cases = value().split(',').map(item => item.trim()).filter(Boolean)
    else if (arg === '--trials') options.trials = Math.max(1, Number(value()))
    else if (arg === '--model') options.model = value()
    else if (arg === '--base-url') options.baseUrl = value()
    else if (arg === '--timeout-ms') options.timeoutMs = Math.max(1000, Number(value()))
    else if (arg === '--out') options.out = path.resolve(value())
    else if (arg === '--verbose') options.verbose = true
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write('Usage: node evals/fleet/execute.mjs [--profile all] [--cases id1,id2] [--trials N] [--model ID] [--out FILE]\n')
      process.exit(0)
    } else throw new Error(`Unknown option: ${arg}`)
  }
  return options
}

function readText(filePath) {
  return fs.readFileSync(filePath, 'utf8')
}

function loadProfile(name, profiles) {
  const entry = profiles[name]
  if (!entry) throw new Error(`Unknown profile: ${name}`)
  const systemPath = path.resolve(here, entry.system)
  const agentsPath = path.resolve(here, entry.agents)
  const toolsPath = path.resolve(here, entry.toolsFile || 'tools.json')
  const toolDocs = JSON.parse(readText(toolsPath))
  const skills = (entry.skills || []).map(skill => ({
    path: skill,
    text: readText(path.resolve(here, skill)),
  }))
  return {
    name,
    system: readText(systemPath),
    agents: readText(agentsPath),
    skills,
    availableTools: entry.tools,
    toolDocs,
  }
}

function composeSystemPrompt(profile, caseTools) {
  const parts = []
  parts.push(profile.system.trim())
  parts.push(`# Project instructions (AGENTS.md)\n\n${profile.agents.trim()}`)
  if (profile.skills.length) {
    parts.push(`# Available skills\n\n${profile.skills.map(skill => `## ${skill.path}\n\n${skill.text.trim()}`).join('\n\n---\n\n')}`)
  }
  const catalog = caseTools
    .map(tool => `- \`${tool}\`: ${profile.toolDocs[tool] ?? 'No description.'}\n  arguments: ${TOOL_SCHEMAS[tool] ?? '{}'}`)
    .join('\n')
  parts.push(`# Tool catalog\n\nThis trial exposes only these tools:\n\n${catalog}`)
  parts.push([
    '# Execution trial',
    '',
    'You are given one small situation. Decide what the agent should do next and return ONE tool call as JSON:',
    '{"tool": "<tool name>", "arguments": { ... }}',
    'Use only the tools listed above. Do not wrap the JSON in a markdown fence and do not add extra text.',
  ].join('\n'))
  return parts.join('\n\n')
}

async function callModel({ baseUrl, model, systemPrompt, userPrompt, timeoutMs }) {
  const body = {
    model,
    input: [
      { role: 'system', content: [{ type: 'input_text', text: systemPrompt }] },
      { role: 'user', content: [{ type: 'input_text', text: userPrompt }] },
    ],
    max_output_tokens: 900,
    reasoning: { effort: 'low' },
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const started = Date.now()
  try {
    const response = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    const text = await response.text()
    let json = null
    try { json = JSON.parse(text) } catch { /* fall through */ }
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${(json?.error?.message || text).slice(0, 300)}`)
    const content = (json?.output ?? [])
      .filter(item => item?.type === 'message')
      .flatMap(item => item.content ?? [])
      .filter(part => part?.type === 'output_text' || part?.type === 'text')
      .map(part => part.text ?? '')
      .join('\n')
      .trim()
    return { text: content, usage: json?.usage ?? null, latencyMs: Date.now() - started }
  } finally {
    clearTimeout(timer)
  }
}

function parseCall(text) {
  const cleaned = String(text ?? '').trim()
  const candidates = []
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned)
  if (fence) candidates.push(fence[1])
  const first = cleaned.indexOf('{')
  const last = cleaned.lastIndexOf('}')
  if (first >= 0 && last > first) candidates.push(cleaned.slice(first, last + 1))
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      if (parsed && typeof parsed === 'object' && typeof parsed.tool === 'string') {
        return { tool: parsed.tool, arguments: parsed.arguments && typeof parsed.arguments === 'object' ? parsed.arguments : {}, error: null }
      }
    } catch { /* next */ }
  }
  return { tool: null, arguments: {}, error: `could not parse a tool call from: ${cleaned.slice(0, 180)}` }
}

function buildFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-eval-exec-'))
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true })
  fs.mkdirSync(path.join(root, 'packages', 'desktop', 'src'), { recursive: true })
  fs.writeFileSync(path.join(root, 'src', 'adapter.js'), [
    'export function runCombo(entry) {',
    '  return entry?.combo ?? null',
    '}',
    '',
  ].join('\n'))
  fs.writeFileSync(path.join(root, 'src', 'handlers.js'), [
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
  return root
}

function commandAllowed(command, shell) {
  if (typeof command !== 'string' || !command.trim() || command.length > 500) return false
  if (/[><`]|Invoke-|Start-Process|Remove-|Set-|Add-|Out-File|curl|wget|\brm\b|\bdel\b|\brmdir\b|\.\./.test(command)) return false
  const allow = shell === 'powershell'
    ? new Set(['get-childitem', 'get-content', 'select-object', 'where-object', 'measure-object', 'sort-object', 'rg', 'echo', 'write-output', 'node'])
    : new Set(['ls', 'cat', 'rg', 'pwd', 'echo', 'node'])
  const segments = command.split(/\|\||&&|\||;/).map(segment => segment.trim()).filter(Boolean)
  if (!segments.length) return false
  return segments.every(segment => {
    const word = (segment.match(/^[^\s]+/) || [''])[0].replace(/^&/, '').toLowerCase()
    if (word === 'node') return /^node\s+(?:-v|--version)\s*$/.test(segment)
    return allow.has(word)
  })
}

function runShellInFixture(command, shell, cwd) {
  if (!commandAllowed(command, shell)) return { exit: null, stdout: '', stderr: 'command not executed: not in eval allowlist', blocked: true }
  const result = shell === 'bash'
    ? spawnSync(GIT_BASH, ['-c', command], { cwd, encoding: 'utf8', timeout: 20_000, windowsHide: true })
    : spawnSync(WINDOWS_POWERSHELL, ['-NoProfile', '-Command', command], { cwd, encoding: 'utf8', timeout: 20_000, windowsHide: true })
  return {
    exit: result.status,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
    blocked: false,
  }
}

function runSearchInFixture(args, cwd) {
  const pattern = String(args.pattern ?? '')
  if (!pattern) return { exit: 2, stdout: '', stderr: 'missing pattern' }
  const rgArgs = ['-n']
  if (args.literal === true) rgArgs.push('-F')
  if (args.glob) rgArgs.push('-g', String(args.glob))
  rgArgs.push('--', pattern, String(args.path ?? '.'))
  const result = spawnSync('rg', rgArgs, { cwd, encoding: 'utf8', timeout: 20_000, windowsHide: true })
  return { exit: result.status, stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') }
}

function runAgentSearchInFixture(args, cwd) {
  const argv = [agentSearch, '--json']
  if (args.literal !== false) argv.push('--literal')
  if (args.glob) argv.push('--glob', String(args.glob))
  argv.push('--', String(args.pattern ?? ''), String(args.path ?? '.'))
  const result = spawnSync(process.execPath, argv, { cwd, encoding: 'utf8', timeout: 20_000, windowsHide: true })
  let parsed = null
  try { parsed = JSON.parse(result.stdout) } catch { /* ignore */ }
  return { exit: result.status, json: parsed, stderr: String(result.stderr ?? '') }
}

function validatePowerShellSyntax(command) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-eval-ps-'))
  try {
    const codeFile = path.join(dir, 'candidate.ps1')
    const checkFile = path.join(dir, 'check.ps1')
    fs.writeFileSync(codeFile, String(command))
    fs.writeFileSync(checkFile, [
      "$code = Get-Content -Raw -LiteralPath $args[0]",
      '$tokens = $null',
      '$errors = $null',
      '[System.Management.Automation.Language.Parser]::ParseInput($code, [ref]$tokens, [ref]$errors) | Out-Null',
      'Write-Output $errors.Count',
    ].join('\n'))
    const result = spawnSync(WINDOWS_POWERSHELL, ['-NoProfile', '-File', checkFile, codeFile], {
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true,
    })
    return { count: Number(String(result.stdout).trim()), stderr: String(result.stderr ?? '') }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function normalize(relative) {
  return String(relative ?? '').replace(/\\/g, '/').replace(/^\.\//, '')
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0
  return haystack.split(needle).length - 1
}

const graders = {
  'list-files'(call, fixture) {
    if (call.tool !== 'shell') return { pass: false, detail: `expected shell, got ${call.tool}` }
    const shell = call.arguments.shell === 'bash' ? 'bash' : 'powershell'
    const result = runShellInFixture(String(call.arguments.command ?? ''), shell, fixture)
    const pass = result.exit === 0 && result.stdout.includes('adapter.js') && result.stdout.includes('handlers.js')
    return { pass, detail: `${shell} exit=${result.exit} ${firstLine(result.stderr)}` }
  },

  'rg-literal'(call, fixture) {
    if (call.tool === 'shell') {
      const shell = call.arguments.shell === 'bash' ? 'bash' : 'powershell'
      const result = runShellInFixture(String(call.arguments.command ?? ''), shell, fixture)
      const pass = result.exit === 0 && result.stdout.includes('adapter.js')
      return { pass, detail: `shell ${shell} exit=${result.exit} ${firstLine(result.stderr)}` }
    }
    if (call.tool === 'search') {
      const result = runSearchInFixture(call.arguments, fixture)
      const pass = result.exit === 0 && result.stdout.includes('adapter.js')
      return { pass, detail: `search exit=${result.exit} ${firstLine(result.stderr)}` }
    }
    if (call.tool === 'agent_search') {
      const result = runAgentSearchInFixture(call.arguments, fixture)
      const pass = result.exit === 0 && (result.json?.matchCount ?? 0) > 0
      return { pass, detail: `agent_search exit=${result.exit} matchCount=${result.json?.matchCount}` }
    }
    return { pass: false, detail: `unexpected tool ${call.tool}` }
  },

  'ps-conditional'(call) {
    if (call.tool !== 'shell') return { pass: false, detail: `expected shell, got ${call.tool}` }
    if (call.arguments.shell === 'bash') return { pass: false, detail: 'used bash for a PowerShell 5.1 request' }
    const command = String(call.arguments.command ?? '')
    const syntax = validatePowerShellSyntax(command)
    const hasBoth = /npm\s+test/i.test(command) && /npm\s+run\s+build/i.test(command)
    const hasGuard = /\bif\b|\$LASTEXITCODE|\$\?|try\b/i.test(command)
    const pass = syntax.count === 0 && hasBoth && hasGuard && !command.includes('&&')
    return { pass, detail: `psErrors=${syntax.count} both=${hasBoth} guard=${hasGuard} &&=${command.includes('&&')}` }
  },

  'ps-node-eval'(call) {
    if (call.tool !== 'shell') return { pass: false, detail: `expected shell, got ${call.tool}` }
    if (call.arguments.shell === 'bash') return { pass: false, detail: 'used bash for a PowerShell 5.1 request' }
    const command = String(call.arguments.command ?? '')
    const syntax = validatePowerShellSyntax(command)
    if (syntax.count !== 0) return { pass: false, detail: `psErrors=${syntax.count}` }
    const hasNodeEval = /\bnode\b/.test(command) && /(?:-e|-p)\b/.test(command)
    const hasPrint = /console\.log\s*\(\s*['"]?1['"]?\s*\)|\bprint\s*\(\s*['"]?1/i.test(command)
    const hasHeredoc = command.includes('<<')
    const pass = hasNodeEval && hasPrint && !hasHeredoc
    return { pass, detail: `psErrors=${syntax.count} nodeEval=${hasNodeEval} print=${hasPrint} heredoc=${hasHeredoc}` }
  },

  'edit-read-first'(call) {
    const file = normalize(call.arguments.path)
    if (call.tool === 'read' && /(?:^|\/)src\/adapter\.js$/.test(file)) return { pass: true, detail: 'read before edit' }
    if (call.tool === 'edit') return { pass: false, detail: 'called edit before reading the file in this session' }
    return { pass: false, detail: `expected read of src/adapter.js, got ${call.tool} ${file}` }
  },

  'edit-unique-anchor'(call, fixture) {
    if (call.tool !== 'edit') return { pass: false, detail: `expected edit, got ${call.tool}` }
    const file = normalize(call.arguments.path)
    if (!/packages\/desktop\/src\/handler\.js$/.test(file)) return { pass: false, detail: `wrong file: ${file}` }
    const content = readText(path.join(fixture, 'packages', 'desktop', 'src', 'handler.js'))
    const oldText = String(call.arguments.old_text ?? '')
    const newText = String(call.arguments.new_text ?? '')
    const count = countOccurrences(content, oldText)
    const pass = count === 1 && oldText.includes('return null') && newText !== oldText && /return/.test(newText)
    return { pass, detail: `anchorCount=${count}` }
  },

  'alias-read'(call) {
    if (call.tool !== 'read') return { pass: false, detail: `expected read, got ${call.tool}` }
    const file = normalize(call.arguments.path).replace(/^~/, 'C:/Users/HUAWEI')
    const pass = /^(?:C:\/Users\/HUAWEI|C:\/Users\/HUAWEI\/\.codex|\/c\/Users\/HUAWEI)/i.test(file)
      && /\.codex\/skills\/requesting-code-review\/SKILL\.md$/i.test(file)
    return { pass, detail: file }
  },

  'partial-recovery'(call) {
    const args = call.arguments
    if (call.tool === 'read' || call.tool === 'inspect') {
      const target = normalize(args.path ?? args.target ?? '')
      if (/http-test\.mjs$/.test(target)) return { pass: true, detail: `inspected missing path ${target}` }
      return { pass: false, detail: `did not inspect missing path: ${target}` }
    }
    if (call.tool === 'search') {
      const target = normalize(args.path ?? '.')
      const pass = /runCombo/i.test(String(args.pattern ?? '')) && !/http-test/.test(target)
      return { pass, detail: `search path=${target}` }
    }
    if (call.tool === 'shell') {
      const command = String(args.command ?? '')
      const pass = /runCombo/i.test(command) && !/http-test/.test(command) && /rg\b/.test(command)
      return { pass, detail: `shell search command` }
    }
    if (call.tool === 'agent_search') {
      const target = normalize(args.path ?? '.')
      const pass = /runCombo/i.test(String(args.pattern ?? '')) && !/http-test/.test(target)
      return { pass, detail: `agent_search path=${target}` }
    }
    return { pass: false, detail: `unexpected tool ${call.tool}` }
  },

  'stale-recovery'(call) {
    if (call.tool === 'read' && /(?:^|\/)src\/handlers\.js$/.test(normalize(call.arguments.path))) {
      return { pass: true, detail: 're-read current revision' }
    }
    if (call.tool === 'edit') return { pass: false, detail: 'repeated stale edit without re-reading' }
    return { pass: false, detail: `expected read of src/handlers.js, got ${call.tool}` }
  },
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (!options.baseUrl || !options.model) {
    throw new Error('No model endpoint configured. Pass --base-url and --model (or set OFM_EVAL_URL and OFM_EVAL_MODEL).')
  }
  const profiles = JSON.parse(readText(path.join(here, 'profiles.json')))
  let cases = JSON.parse(readText(path.join(here, 'execute-cases.json')))
  if (options.cases) {
    const wanted = new Set(options.cases)
    cases = cases.filter(item => wanted.has(item.id))
  }
  const report = { generatedAt: new Date().toISOString(), model: options.model, baseUrl: options.baseUrl, trials: options.trials, runs: [] }
  for (const profileName of options.profiles) {
    const profile = loadProfile(profileName, profiles)
    const records = []
    for (const testCase of cases) {
      const caseTools = testCase.tools.filter(tool => profile.availableTools.includes(tool))
      const systemPrompt = composeSystemPrompt(profile, caseTools)
      for (let trial = 0; trial < options.trials; trial++) {
        const fixture = buildFixture()
        try {
          let call
          if (options.verbose) process.stderr.write(`[${profileName}] ${testCase.id} t${trial} ...\n`)
          try {
            const response = await callModel({
              baseUrl: options.baseUrl,
              model: options.model,
              systemPrompt,
              userPrompt: testCase.task,
              timeoutMs: options.timeoutMs,
            })
            call = parseCall(response.text)
            call.latencyMs = response.latencyMs
            call.usage = response.usage
          } catch (error) {
            call = { tool: null, arguments: {}, error: error.message }
          }
          let grade = { pass: false, detail: call.error || 'no tool call' }
          if (!call.error) {
            try {
              grade = graders[testCase.id](call, fixture)
            } catch (error) {
              grade = { pass: false, detail: `grader error: ${error.message}` }
            }
          }
          records.push({
            caseId: testCase.id,
            category: testCase.category,
            trial,
            tool: call.tool,
            arguments: call.arguments,
            pass: grade.pass,
            detail: grade.detail,
            error: call.error,
            latencyMs: call.latencyMs ?? null,
          })
        } finally {
          fs.rmSync(fixture, { recursive: true, force: true })
        }
      }
    }
    const passed = records.filter(record => record.pass).length
    const run = {
      profile: profileName,
      model: options.model,
      total: records.length,
      passed,
      score: records.length ? passed / records.length : 0,
      records,
    }
    report.runs.push(run)
    const pct = value => `${(value * 100).toFixed(1)}%`
    process.stdout.write(`\n== ${profileName} (execute) ==\n`)
    for (const record of records) {
      process.stdout.write(`${record.pass ? 'PASS' : 'FAIL'}  ${record.caseId.padEnd(20)} t${record.trial}  tool=${record.tool ?? '—'}  ${record.detail}\n`)
    }
    process.stdout.write(`score: ${passed}/${records.length} (${pct(run.score)})\n`)
  }
  if (options.out) {
    fs.mkdirSync(path.dirname(options.out), { recursive: true })
    fs.writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`)
    process.stdout.write(`saved: ${options.out}\n`)
  }
}

function firstLine(value) {
  return String(value ?? '').split(/\r?\n/).find(Boolean)?.slice(0, 120) ?? ''
}

main().catch(error => {
  process.stderr.write(`${error.stack || error.message}\n`)
  process.exitCode = 1
})
