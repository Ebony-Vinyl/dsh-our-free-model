#!/usr/bin/env node
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadPlan, syncScope, validatePlan } from '../contracts/ofm-native/inventory.mjs'
import { listChecks, parseArgs } from '../contracts/ofm-native/selection.mjs'
import { runChecks } from '../contracts/ofm-native/runner.mjs'

export async function main(args = process.argv.slice(2)) {
  const hostRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const options = parseArgs(args, { hostRoot, extensionsRoot: path.resolve(hostRoot, '../ofm-extensions') })
  if (options.syncScope) {
    const scope = syncScope(options.hostRoot, options.extensionsRoot)
    console.log(JSON.stringify({ status: 'SCOPE_SYNCED', counts: scope.counts, acceptance: 'NOT_RUN' }, null, 2))
    return 0
  }
  if (options.list) {
    const plan = loadPlan(options.hostRoot)
    validatePlan(plan)
    console.log(JSON.stringify({ controlPack: 'OFM-MARKET-01', checks: listChecks(plan, options.hostRoot, options.extensionsRoot) }, null, 2))
    return 0
  }
  const report = await runChecks(options)
  console.log(JSON.stringify({ status: report.status, mode: report.mode, selectedTasks: report.selectedTasks, testCount: report.testCount, blockerCounts: report.blockerCounts, reportPath: report.reportPath }, null, 2))
  return ['PASS', 'FIXTURE_PASS'].includes(report.status) ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { process.exitCode = await main() }
  catch (error) { console.error(JSON.stringify({ status: 'FAIL', code: 'INVALID_SELECTION', error: error.message })); process.exitCode = 2 }
}
