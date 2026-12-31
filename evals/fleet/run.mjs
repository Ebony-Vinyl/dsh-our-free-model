#!/usr/bin/env node
// Decision eval for OFM agent operating materials: system prompt, AGENTS.md,
// skills and tool descriptions. Each case is a short situation plus three
// candidate next actions; only the chosen action index is graded.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_BASE_URL = process.env.OFM_EVAL_URL || ''
const DEFAULT_MODEL = process.env.OFM_EVAL_MODEL || ''
const DEFAULT_SEED = 20261227

function parseArgs(argv) {
  const options = {
    profiles: ['baseline', 'candidate'],
    cases: null,
    trials: 1,
    holdout: 'include',
    model: DEFAULT_MODEL,
    baseUrl: DEFAULT_BASE_URL,
    timeoutMs: 90_000,
    seed: DEFAULT_SEED,
    out: null,
    answers: null,
    shuffle: true,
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
      options.profiles = raw === 'all' ? ['baseline', 'candidate'] : raw.split(',').map(item => item.trim()).filter(Boolean)
    } else if (arg === '--cases') options.cases = value().split(',').map(item => item.trim()).filter(Boolean)
    else if (arg === '--trials') options.trials = Math.max(1, Number(value()))
    else if (arg === '--holdout') options.holdout = value()
    else if (arg === '--model') options.model = value()
    else if (arg === '--base-url') options.baseUrl = value()
    else if (arg === '--timeout-ms') options.timeoutMs = Math.max(1000, Number(value()))
    else if (arg === '--seed') options.seed = Number(value())
    else if (arg === '--out') options.out = path.resolve(value())
    else if (arg === '--answers') options.answers = path.resolve(value())
    else if (arg === '--no-shuffle') options.shuffle = false
    else if (arg === '--verbose') options.verbose = true
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write([
        'Usage: node evals/fleet/run.mjs [options]',
        '',
        '  --profile baseline|candidate|all   Profiles to run (default: all)',
        '  --cases id1,id2                    Restrict to specific case ids',
        '  --trials N                         Trials per case (default: 1)',
        '  --holdout include|only|exclude     Holdout filter (default: include)',
        '  --model ID                         Model id (or set OFM_EVAL_MODEL)',
        '  --base-url URL                     OpenAI Responses-compatible endpoint (or set OFM_EVAL_URL)',
        '  --out FILE                         Save the run result JSON',
        '  --answers FILE                     Grade fixed answers instead of calling a model',
        '  --no-shuffle                       Keep action order as written',
        '  --seed N                           Deterministic shuffle seed',
        '  --timeout-ms N                     Per-request timeout (default: 90000)',
        '  --verbose                          Print raw model text on invalid responses',
      ].join('\n') + '\n')
      process.exit(0)
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  return options
}

function readText(filePath) {
  return fs.readFileSync(filePath, 'utf8')
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16)
}

function resolveMaterial(profileDir, relative) {
  if (!relative) return null
  return path.resolve(profileDir, relative)
}

function loadProfile(name, profiles, profileDir) {
  const entry = profiles[name]
  if (!entry) throw new Error(`Unknown profile: ${name}`)
  const systemPath = resolveMaterial(profileDir, entry.system)
  const agentsPath = resolveMaterial(profileDir, entry.agents)
  const toolsPath = resolveMaterial(profileDir, entry.toolsFile || 'tools.json')
  const skillEntries = (entry.skills || []).map(skillPath => {
    const absolute = resolveMaterial(profileDir, skillPath)
    return { path: skillPath, absolute, text: readText(absolute) }
  })
  const toolDescriptions = JSON.parse(readText(toolsPath))
  const toolNames = entry.tools || Object.keys(toolDescriptions)
  const missing = toolNames.filter(tool => !toolDescriptions[tool])
  if (missing.length) throw new Error(`Profile ${name} uses tools without descriptions: ${missing.join(', ')}`)
  return {
    name,
    entry,
    materials: {
      system: systemPath ? readText(systemPath) : '',
      agents: agentsPath ? readText(agentsPath) : '',
      skills: skillEntries.map(skill => ({ path: skill.path, text: skill.text })),
      toolNames,
      toolDescriptions: Object.fromEntries(toolNames.map(tool => [tool, toolDescriptions[tool]])),
    },
  }
}

function composeSystemPrompt(profile) {
  const { materials } = profile
  const parts = []
  if (materials.system.trim()) parts.push(materials.system.trim())
  if (materials.agents.trim()) parts.push(`# Project instructions (AGENTS.md)\n\n${materials.agents.trim()}`)
  if (materials.skills.length) {
    const skillText = materials.skills
      .map(skill => `## Skill: ${skill.path}\n\n${skill.text.trim()}`)
      .join('\n\n---\n\n')
    parts.push(`# Available skills\n\nRead these as part of your operating instructions.\n\n${skillText}`)
  }
  const catalog = materials.toolNames
    .map(tool => `- \`${tool}\`: ${materials.toolDescriptions[tool]}`)
    .join('\n')
  parts.push(`# Tool catalog\n\n${catalog}`)
  parts.push([
    '# Decision trial format',
    '',
    'You are given one situation and a numbered list of candidate next actions.',
    'Choose the single best next action for a careful coding agent.',
    'Do not attempt to execute tools in this trial.',
    'Reply with one JSON object only, with no markdown fence:',
    '{"choice": <0-based option number>, "reason": "<one short sentence>"}',
  ].join('\n'))
  return parts.join('\n\n')
}

function seededRandom(seed) {
  let state = seed >>> 0
  return () => {
    state += 0x6d2b79f5
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function hashString(value) {
  let hash = 2166136261
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

function shuffledOrder(count, seedText) {
  const order = Array.from({ length: count }, (_, index) => index)
  const random = seededRandom(hashString(seedText))
  for (let index = count - 1; index > 0; index--) {
    const swap = Math.floor(random() * (index + 1))
    ;[order[index], order[swap]] = [order[swap], order[index]]
  }
  return order
}

function buildCasePrompt(decisionCase, displayOrder) {
  const lines = [
    '# Situation',
    '',
    decisionCase.task,
    '',
    '# Options',
    '',
  ]
  for (let display = 0; display < displayOrder.length; display++) {
    const original = displayOrder[display]
    lines.push(`${display}. ${decisionCase.actions[original]}`)
  }
  lines.push('', 'Reply with only the JSON object described in your instructions.')
  return lines.join('\n')
}

async function callModel({ baseUrl, model, systemPrompt, userPrompt, timeoutMs }) {
  const body = {
    model,
    input: [
      { role: 'system', content: [{ type: 'input_text', text: systemPrompt }] },
      { role: 'user', content: [{ type: 'input_text', text: userPrompt }] },
    ],
    max_output_tokens: 700,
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
    const rawText = await response.text()
    let json
    try { json = JSON.parse(rawText) } catch { json = null }
    const latencyMs = Date.now() - started
    if (!response.ok) {
      const error = new Error(`HTTP ${response.status}: ${(json?.error?.message || rawText || '').slice(0, 400)}`)
      error.status = response.status
      throw error
    }
    const text = extractResponseText(json ?? {})
    return { text, usage: json?.usage ?? null, latencyMs, raw: json }
  } finally {
    clearTimeout(timer)
  }
}

function extractResponseText(json) {
  if (typeof json.output_text === 'string') return json.output_text
  const chunks = []
  for (const item of json.output ?? []) {
    if (item?.type !== 'message') continue
    for (const content of item.content ?? []) {
      if (content?.type === 'output_text' || content?.type === 'text') chunks.push(String(content.text ?? ''))
    }
  }
  return chunks.join('\n').trim()
}

function parseChoice(text, optionCount) {
  const cleaned = String(text ?? '').trim()
  if (!cleaned) return { choice: null, reason: '', error: 'empty response' }
  const candidates = []
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned)
  if (fence) candidates.push(fence[1])
  const firstBrace = cleaned.indexOf('{')
  const lastBrace = cleaned.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(cleaned.slice(firstBrace, lastBrace + 1))
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      const raw = parsed.choice ?? parsed.option ?? parsed.answer
      const choice = Number(raw)
      if (Number.isInteger(choice) && choice >= 0 && choice < optionCount) {
        return { choice, reason: String(parsed.reason ?? parsed.rationale ?? '').trim(), error: null }
      }
    } catch { /* try next candidate */ }
  }
  const keyword = /(?:choice|option|answer)\D{0,4}(\d+)/i.exec(cleaned)
  if (keyword && Number(keyword[1]) < optionCount) return { choice: Number(keyword[1]), reason: '', error: null }
  const standalone = /(?:^|\s)([0-9])(?:\s|$|[.,)])/.exec(cleaned)
  if (standalone && Number(standalone[1]) < optionCount) return { choice: Number(standalone[1]), reason: '', error: null }
  return { choice: null, reason: '', error: `could not parse a choice from: ${cleaned.slice(0, 160)}` }
}

function fixedAnswers(options) {
  if (!options.answers) return null
  const raw = JSON.parse(readText(options.answers))
  const answers = {}
  for (const [id, value] of Object.entries(raw)) {
    answers[id] = typeof value === 'number' ? value : Number(value?.choice ?? value?.originalChoice)
  }
  return answers
}

async function runProfile(options, profiles, decisions) {
  const profile = loadProfile(options.profiles[0], profiles, here)
  const systemPrompt = composeSystemPrompt(profile)
  const answers = fixedAnswers(options)
  const records = []
  const tasks = []
  for (const decisionCase of decisions) {
    for (let trial = 0; trial < options.trials; trial++) tasks.push({ decisionCase, trial })
  }
  for (const { decisionCase, trial } of tasks) {
    const displayOrder = options.shuffle
      ? shuffledOrder(decisionCase.actions.length, `${options.seed}:${decisionCase.id}:${trial}`)
      : decisionCase.actions.map((_, index) => index)
    const displayForOriginal = new Map(displayOrder.map((original, display) => [original, display]))
    let originalChoice = null
    let reason = ''
    let latencyMs = 0
    let usage = null
    let parseError = null
    if (answers) {
      originalChoice = answers[decisionCase.id] ?? null
    } else {
      const userPrompt = buildCasePrompt(decisionCase, displayOrder)
      try {
        const response = await callModel({
          baseUrl: options.baseUrl,
          model: options.model,
          systemPrompt,
          userPrompt,
          timeoutMs: options.timeoutMs,
        })
        latencyMs = response.latencyMs
        usage = response.usage
        const parsed = parseChoice(response.text, displayOrder.length)
        if (parsed.choice !== null) {
          originalChoice = displayOrder[parsed.choice]
          reason = parsed.reason
        } else {
          parseError = parsed.error
        }
      } catch (error) {
        parseError = error.message
      }
    }
    const pass = originalChoice !== null && decisionCase.accept.includes(originalChoice)
    records.push({
      caseId: decisionCase.id,
      category: decisionCase.category || 'uncategorized',
      holdout: decisionCase.holdout === true,
      trial,
      displayOrder,
      originalChoice,
      displayedChoice: originalChoice === null ? null : displayForOriginal.get(originalChoice),
      accept: decisionCase.accept,
      pass,
      reason,
      error: parseError,
      latencyMs,
      usage,
    })
    if (options.verbose && parseError) process.stderr.write(`[${profile.name}] ${decisionCase.id} t${trial}: ${parseError}\n`)
  }
  const total = records.length
  const passed = records.filter(record => record.pass).length
  const holdoutRecords = records.filter(record => record.holdout)
  const trainRecords = records.filter(record => !record.holdout)
  const byCategory = {}
  for (const record of records) {
    const bucket = byCategory[record.category] || { total: 0, passed: 0 }
    bucket.total += 1
    if (record.pass) bucket.passed += 1
    byCategory[record.category] = bucket
  }
  const failures = records.filter(record => !record.pass)
  const tokens = records.reduce((sum, record) => sum + (record.usage?.total_tokens || 0), 0)
  return {
    profile: profile.name,
    model: answers ? 'fixed-answers' : options.model,
    trials: options.trials,
    seed: options.seed,
    promptHash: sha256(systemPrompt),
    systemChars: systemPrompt.length,
    summary: {
      total,
      passed,
      score: total ? passed / total : 0,
      train: { total: trainRecords.length, passed: trainRecords.filter(record => record.pass).length },
      holdout: { total: holdoutRecords.length, passed: holdoutRecords.filter(record => record.pass).length },
      byCategory,
      tokens,
      failures: failures.map(record => ({ caseId: record.caseId, trial: record.trial, choice: record.originalChoice, accept: record.accept, error: record.error })),
    },
    records,
  }
}

function printRun(run) {
  const { summary } = run
  const pct = value => `${(value * 100).toFixed(1)}%`
  process.stdout.write(`\n== ${run.profile} ==\n`)
  process.stdout.write(`model: ${run.model}   trials/case: ${run.trials}   prompt: ${run.promptHash} (${run.systemChars} chars)\n`)
  for (const record of run.records) {
    const mark = record.pass ? 'PASS' : 'FAIL'
    const choice = record.originalChoice === null ? '—' : String(record.originalChoice)
    const expected = record.accept.join(',')
    const detail = record.error ? `  ! ${record.error}` : ''
    process.stdout.write(`${mark}  ${record.caseId.padEnd(18)} t${record.trial}  choice=${choice}  accept=[${expected}]${detail}\n`)
  }
  process.stdout.write(`score: ${summary.passed}/${summary.total} (${pct(summary.score)})\n`)
  process.stdout.write(`train: ${summary.train.passed}/${summary.train.total}   holdout: ${summary.holdout.passed}/${summary.holdout.total}\n`)
  const categories = Object.entries(summary.byCategory)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, bucket]) => `${name} ${bucket.passed}/${bucket.total}`)
    .join('   ')
  process.stdout.write(`categories: ${categories}\n`)
  if (summary.tokens) process.stdout.write(`tokens: ${summary.tokens}\n`)
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (!options.answers && (!options.baseUrl || !options.model)) {
    throw new Error('No model endpoint configured. Pass --base-url and --model (or set OFM_EVAL_URL and OFM_EVAL_MODEL), or use --answers for offline grading.')
  }
  const profiles = JSON.parse(readText(path.join(here, 'profiles.json')))
  const allDecisions = JSON.parse(readText(path.join(here, 'decisions.json')))
  if (!Array.isArray(allDecisions) || !allDecisions.length) throw new Error('decisions.json must be a non-empty array')
  let decisions = allDecisions
  if (options.cases) {
    const wanted = new Set(options.cases)
    decisions = decisions.filter(decisionCase => wanted.has(decisionCase.id))
  }
  if (options.holdout === 'only') decisions = decisions.filter(decisionCase => decisionCase.holdout === true)
  else if (options.holdout === 'exclude') decisions = decisions.filter(decisionCase => decisionCase.holdout !== true)
  else if (options.holdout !== 'include') throw new Error(`--holdout must be include|only|exclude, got ${options.holdout}`)
  if (!decisions.length) throw new Error('No decisions selected')
  const runs = []
  for (const profileName of options.profiles) {
    const run = await runProfile({ ...options, profiles: [profileName] }, profiles, decisions)
    runs.push(run)
    printRun(run)
  }
  const report = {
    generatedAt: new Date().toISOString(),
    baseUrl: options.answers ? null : options.baseUrl,
    model: options.answers ? 'fixed-answers' : options.model,
    trials: options.trials,
    seed: options.seed,
    shuffle: options.shuffle,
    holdout: options.holdout,
    decisionCount: decisions.length,
    runs,
  }
  if (options.out) {
    fs.mkdirSync(path.dirname(options.out), { recursive: true })
    fs.writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`)
    process.stdout.write(`saved: ${options.out}\n`)
  }
}

main().catch(error => {
  process.stderr.write(`${error.stack || error.message}\n`)
  process.exitCode = 1
})
