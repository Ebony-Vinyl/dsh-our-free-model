import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { digest, inside, readJson, requireValue, writeJson } from './common.mjs'
import { checkScopeSync, loadPlan, unresolvedInventory, validatePlan } from './inventory.mjs'
import { checkEvidenceSet, generateCases } from './evidence.mjs'
import { listChecks, selectChecks } from './selection.mjs'
import { verifySourceArchives } from './source-audit.mjs'
import { auditDependencyGraph, verifyDependencyReport } from './dependency-audit.mjs'
import { auditCapabilities, verifyCapabilityReport } from './capability-audit.mjs'

export async function runNodeTests(check, runDirectory, { timeoutMs = 120000, signal } = {}) {
  const logPath = path.join(runDirectory, `${check.taskId}.tap.log`)
  if (!check.scriptExists) return { taskId: check.taskId, status: 'NOT_RUN', reason: 'TEST_SCRIPT_MISSING', script: check.script, tests: 0 }
  if (check.runner !== 'node:test') return { taskId: check.taskId, status: 'NOT_RUN', reason: check.runner, tests: 0 }
  const log = fs.createWriteStream(logPath, { flags: 'wx' })
  return new Promise(resolve => {
    let tail = '', timedOut = false, aborted = false, spawnError = null
    const childEnv = { ...process.env, OFM_ACCEPTANCE_FIXTURE: '1', OFM_ACCEPTANCE_TASK_ID: check.taskId, OFM_TEST_SCRIPT_ABSOLUTE: path.resolve(check.cwd, check.script) }
    // A runner tested by node:test must start an independent reporter, not inherit IPC mode.
    delete childEnv.NODE_TEST_CONTEXT
    const reporter = new URL('./reporter.mjs', import.meta.url).href
    const args = check.args.map(arg => arg.startsWith('--test-reporter=') ? `--test-reporter=${reporter}` : arg)
    let executable = process.execPath, childArgs = args
    if (process.platform === 'win32') {
      const inputFile = path.join(runDirectory, `${check.taskId}.process.json`)
      writeJson(inputFile, { executable, args, cwd: check.cwd })
      executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
      childArgs = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('./job-runner.ps1', import.meta.url)), '-InputFile', inputFile]
    }
    const child = spawn(executable, childArgs, { cwd: check.cwd, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], env: childEnv })
    const consume = chunk => { log.write(chunk); tail = (tail + chunk.toString('utf8')).slice(-65536) }
    child.stdout.on('data', consume); child.stderr.on('data', consume)
    const terminate = () => {
      if (!child.pid) return
      if (process.platform === 'win32') {
        const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' })
        killer.on('error', () => child.kill())
      } else {
        try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill() }
      }
    }
    const abort = () => { aborted = true; terminate() }
    const timer = setTimeout(() => { timedOut = true; terminate() }, timeoutMs)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    child.on('error', error => { spawnError = error.message })
    child.on('close', (code, childSignal) => {
      clearTimeout(timer); signal?.removeEventListener('abort', abort)
      if (process.platform !== 'win32') {
        try { process.kill(-child.pid, 'SIGKILL') } catch {}
      }
      log.end(() => {
        const tests = Number(/(?:^|\n)# tests (\d+)(?:\r?\n|$)/.exec(tail)?.[1] ?? 0)
        const assertions = Number(/(?:^|\n)# ofmAssertions (\d+)(?:\r?\n|$)/.exec(tail)?.[1] ?? 0)
        const skipped = Number(/(?:^|\n)# skipped (\d+)/.exec(tail)?.[1] ?? 0)
        const todo = Number(/(?:^|\n)# todo (\d+)/.exec(tail)?.[1] ?? 0)
        const failed = Number(/(?:^|\n)# fail (\d+)/.exec(tail)?.[1] ?? 0)
        const passed = !timedOut && !aborted && !spawnError && code === 0 && tests > 0 && assertions > 0 && skipped === 0 && todo === 0 && failed === 0
        const reason = aborted ? 'CANCELLED' : timedOut ? 'TEST_TIMEOUT' : spawnError ? 'SPAWN_ERROR' : tests === 0 || assertions === 0 ? 'EMPTY_TEST_SET' : skipped || todo ? 'REQUIRED_TEST_NOT_RUN' : !passed ? 'TEST_FAILURE' : null
        resolve({ taskId: check.taskId, status: passed ? 'FIXTURE_PASS' : 'FAIL', tests, assertions, skipped, todo, failed, rc: code, signal: childSignal, reason, ...(spawnError ? { error: spawnError } : {}), logPath })
      })
    })
  })
}

function packageEvidence(check, options, plan, scopeSha256, runDirectory) {
  const matricesRoot = inside(options.extensionsRoot, 'catalog/ofm-market-01/capabilities')
  const matrixFile = inside(matricesRoot, `${check.packageId}.json`)
  const matrix = readJson(matrixFile)
  requireValue(matrix.packageId === check.packageId && matrix.taskId === check.taskId, 'package/capability matrix mismatch')
  const mapping = plan.maps['registry-map.json'].find(row => row.targetPackageId === check.packageId)
  requireValue(matrix.source.package === mapping.sourcePackage, 'source package identity mismatch')
  const expected = generateCases(matrix)
  for (const provider of mapping.providerIds) requireValue(expected.some(row => row.provider === provider), `missing provider in package evidence: ${provider}`)
  writeJson(path.join(runDirectory, `${check.taskId}.expected-cases.json`), expected)
  requireValue(options.evidenceRoot, 'REAL_EVIDENCE_ROOT_MISSING')
  const root = options.evidenceRoot
  const candidate = readJson(inside(root, 'candidate.json'))
  const { candidateDigest, ...candidateBody } = candidate
  requireValue(candidateDigest === digest(candidateBody), 'candidate manifest digest mismatch')
  requireValue(candidate.scopeSha256 === scopeSha256, 'candidate scope mismatch')
  const evidence = fs.readFileSync(inside(root, 'evidence.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
  const selected = evidence.filter(row => row.taskId === check.taskId)
  return checkEvidenceSet(expected, selected, candidate, root)
}

export async function runChecks(options) {
  const plan = loadPlan(options.hostRoot)
  const checks = listChecks(plan, options.hostRoot, options.extensionsRoot)
  const selected = selectChecks(checks, options)
  const runDirectory = path.join(options.reportDir ?? path.join(options.hostRoot, '.verify', 'ofm-market-01'), `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID().slice(0, 8)}`)
  fs.mkdirSync(runDirectory, { recursive: true })
  const report = { schemaVersion: 1, controlPack: 'OFM-MARKET-01', startedAt: new Date().toISOString(), mode: options.fixturesOnly ? 'fixtures-only' : 'required-acceptance', scope: options.scope ?? 'all', packageId: options.packageId ?? null, realUpstream: false, mocked: true, selectedTasks: selected.map(row => row.taskId), status: 'FAIL', checks: [], blockers: [], runDirectory }
  try {
    report.inventory = validatePlan(plan)
    report.scopeSha256 = checkScopeSync(options.hostRoot, options.extensionsRoot, plan)
    // These are mechanism tests. They never become a provider's live PASS.
    for (const check of selected) report.checks.push(await runNodeTests(check, runDirectory, { signal: options.signal, timeoutMs: check.timeoutMs }))
    if (!options.fixturesOnly) {
      if (selected.some(row => row.scope === 'inventory' || row.scope === 'complete' || row.scope === 'discovery-closure')) {
        report.blockers.push(...unresolvedInventory(plan, options.extensionsRoot))
        try {
          const sourceAudit = verifySourceArchives(options.hostRoot, options.extensionsRoot, plan)
          report.sourceArchiveAudit = { verified: sourceAudit.verified, unresolved: sourceAudit.unresolved }
          for (const source of sourceAudit.packages.filter(row => row.status !== 'CAPTURE_BYTES_VERIFIED')) report.blockers.push({ taskId: source.taskId, code: 'SOURCE_CAPTURE_BYTES_NOT_VERIFIED', identity: source.packageId, detail: source.reason })
        } catch (error) { report.blockers.push({ taskId: 'F00', code: 'SOURCE_CAPTURE_BYTES_NOT_VERIFIED', detail: error.message }) }
        try {
          // Recompute captured bytes and graph; a stored status field cannot
          // prove dependency closure. This port performs no network requests.
          const actual = await auditDependencyGraph(options.hostRoot, options.extensionsRoot, { capture: false })
          const reportFile = inside(options.extensionsRoot, 'catalog/ofm-market-01/dependency-audit.json')
          const verification = verifyDependencyReport(readJson(reportFile), actual)
          report.dependencyAudit = { verification, counts: actual.counts, reportSha256: crypto.createHash('sha256').update(fs.readFileSync(reportFile)).digest('hex'), networkRequests: actual.run.requests, acceptance: actual.acceptance }
          if (actual.counts.dependencyClosuresVerified !== actual.counts.admitted || actual.counts.unresolvedDiscoveryRecords || actual.counts.unresolvedNativeRecords) report.blockers.push({ taskId: 'F00', code: 'DEPENDENCY_GRAPH_NOT_CLOSED', detail: JSON.stringify(actual.counts) })
        } catch (error) { report.blockers.push({ taskId: 'F00', code: 'DEPENDENCY_GRAPH_NOT_REVERIFIED', detail: error.message }) }
        try {
          const actual = auditCapabilities(options.hostRoot, options.extensionsRoot)
          const reportFile = inside(options.extensionsRoot, 'catalog/ofm-market-01/capability-audit.json')
          const verification = verifyCapabilityReport(readJson(reportFile), actual)
          report.capabilityAudit = { verification, counts: actual.counts, reportSha256: crypto.createHash('sha256').update(fs.readFileSync(reportFile)).digest('hex'), acceptance: actual.acceptance }
          // Lexical observations and proposed tests cannot freeze semantics or
          // replace real host/upstream execution for any package.
          report.blockers.push({ taskId: 'F00', code: 'CAPABILITY_SEMANTICS_NOT_CLOSED', detail: JSON.stringify(actual.counts) })
        } catch (error) { report.blockers.push({ taskId: 'F00', code: 'CAPABILITY_AUDIT_NOT_REVERIFIED', detail: error.message }) }
      }
      for (const check of selected.filter(row => row.realUpstream)) {
        try {
          if (!check.packageId) throw new Error('REAL_ACCEPTANCE_CHECK_NOT_IMPLEMENTED')
          const evidence = packageEvidence(check, options, plan, report.scopeSha256, runDirectory)
          report.checks.push({ taskId: check.taskId, phase: 'evidence-format-only', status: evidence.passed ? 'EVIDENCE_VALIDATED' : 'FAIL', ...evidence })
          // A supplied JSON trace is not proof that this candidate ran against a real
          // provider. F20 must integrate a production-host differential executor.
          report.blockers.push({ taskId: check.taskId, code: 'REAL_BEHAVIOR_RUNNER_NOT_IMPLEMENTED', detail: 'Contract fixtures and submitted evidence cannot replace the production-host A/B/A executor.' })
        } catch (error) { report.blockers.push({ taskId: check.taskId, code: 'REQUIRED_EVIDENCE_NOT_RUN', detail: error.message }) }
      }
    }
    if (report.checks.length > 0 && report.checks.every(row => ['FIXTURE_PASS', 'PASS'].includes(row.status)) && report.blockers.length === 0) report.status = options.fixturesOnly ? 'FIXTURE_PASS' : 'PASS'
  } catch (error) { report.blockers.push({ taskId: 'F00', code: 'CHECK_ERROR', detail: error.message }) }
  report.finishedAt = new Date().toISOString()
  report.testCount = report.checks.reduce((sum, row) => sum + (row.tests ?? 0), 0)
  report.blockerCounts = Object.fromEntries([...new Set(report.blockers.map(row => row.code))].map(code => [code, report.blockers.filter(row => row.code === code).length]))
  report.reportPath = path.join(runDirectory, 'report.json')
  writeJson(report.reportPath, report)
  return report
}
