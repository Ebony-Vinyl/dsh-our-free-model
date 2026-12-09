import fs from 'node:fs'
import path from 'node:path'
import { inside, requireValue } from './common.mjs'

const foundation = {
  inventory: 'contracts/ofm-native/tests/inventory.test.mjs',
  contracts: 'packages/plugin-sdk/tests/contracts.test.mjs',
  runtime: 'src/plugin-platform/tests/runtime.test.mjs',
  auth: 'src/plugin-platform/auth/tests/auth.test.mjs',
  transport: 'src/plugin-platform/transport/tests/transport.test.mjs',
  'agent-hooks': 'src/plugin-platform/tests/agent-hooks.test.mjs',
  artifacts: 'scripts/acceptance/artifacts.test.mjs',
  'market-sources': 'src/plugin-platform/sources/tests/sources.test.mjs',
  'install-transactions': 'src/plugin-platform/install/tests/transactions.test.mjs',
  'market-data': 'packages/market-service/tests/service.test.mjs',
  'market-ui': 'tests/acceptance/market.spec.ts',
  'channel-ui': 'tests/acceptance/channel.spec.ts',
  'package-contracts': 'src/plugin-platform/compat/tests/compat.test.mjs',
  'client-bridges': 'src/agent-runtime/adapters/tests/bridges.test.mjs',
  'workbench-download': 'src/magpie/tests/download.test.mjs',
  migration: 'src/plugin-platform/migrations/tests/migration.test.mjs',
  production: 'scripts/acceptance/production.test.mjs',
  faults: 'tests/acceptance/faults/faults.test.mjs',
  performance: 'tests/acceptance/performance/performance.test.mjs',
  independence: 'scripts/acceptance/independence.test.mjs',
  'provider-diff': 'scripts/acceptance/provider-diff.test.mjs',
  'cross-repo': 'scripts/acceptance/cross-repo.test.mjs',
  'clean-install': 'scripts/acceptance/clean-install.test.mjs',
  complete: 'scripts/acceptance/gate.test.mjs',
  'trusted-helpers': 'src/plugin-platform/helpers/tests/helpers.test.mjs',
  'candidate-hosts': 'scripts/acceptance/candidate-hosts.test.mjs',
  'native-operations': 'src/plugin-platform/operations/tests/operations.test.mjs',
  'discovery-proposal': 'contracts/ofm-native/tests/discovery-proposal.test.mjs',
}
// Windows ACL, process-tree ownership and persistent-vault fixtures execute real
// OS commands. Keep their wall-time budgets finite and explicit in --list.
const timeouts = { auth: 600000, 'trusted-helpers': 420000, 'install-transactions': 420000, 'candidate-hosts': 240000, 'native-operations': 420000 }

export function listChecks(plan, hostRoot, extensionsRoot) {
  return plan.maps['task-map.json'].map(task => {
    const [scope, flag, value] = task.selector.split(' ')
    const packageId = flag === '--package' ? value : null
    const kind = flag === '--kind' ? value : null
    const cwd = packageId ? extensionsRoot : hostRoot
    const script = packageId ? `packages/${packageId}/tests/contract.test.mjs`
      : foundation[scope] ?? `contracts/ofm-native/tests/${scope}${kind ? `-${kind}` : ''}.test.mjs`
    const candidate = inside(cwd, script)
    const realUpstream = !!packageId || ['native-presets', 'native-accounts', 'catalogs', 'provider-diff', 'market-ui', 'channel-ui', 'production', 'faults', 'clean-install', 'complete', 'client-bridges', 'workbench-download', 'market-data'].includes(scope)
    return {
      taskId: task.id, scope, packageId, kind, cwd, command: process.execPath,
      timeoutMs: timeouts[scope] ?? 120000,
      args: ['--test', '--test-reporter=tap', script], script,
      scriptExists: fs.existsSync(candidate), status: fs.existsSync(candidate) ? 'IMPLEMENTED_CHECK' : 'NOT_IMPLEMENTED',
      dependsOn: task.dependsOn, prerequisiteBuilds: task.dependsOn,
      temporaryDirectory: '.verify/ofm-market-01/<unique-run>', network: realUpstream, accounts: !!packageId || ['provider-diff', 'native-presets', 'native-accounts', 'client-bridges', 'clean-install'].includes(scope),
      evidence: realUpstream ? ['candidate.json', 'expected-cases.json', 'evidence.jsonl', 'traces/<case>'] : ['report.json', '<task>.tap.log'],
      realUpstream, runner: script.endsWith('.ts') ? 'BROWSER_RUNNER_NOT_IMPLEMENTED' : 'node:test',
    }
  })
}

export function selectChecks(checks, { scope, packageId, kind, taskId, all = false }) {
  if (all) return checks
  requireValue(typeof scope === 'string' && checks.some(row => row.scope === scope), `unknown scope: ${scope}`)
  if (packageId) requireValue(/^[a-z][a-z0-9-]{1,47}$/.test(packageId), 'invalid package ID')
  let selected = checks.filter(row => row.scope === scope)
  if (packageId) selected = selected.filter(row => row.packageId === packageId)
  if (kind) selected = selected.filter(row => row.kind === kind)
  if (taskId) selected = selected.filter(row => row.taskId === taskId)
  requireValue(selected.length > 0, `no targets for ${scope}${packageId ? `/${packageId}` : ''}${kind ? `/${kind}` : ''}${taskId ? `/${taskId}` : ''}`)
  return selected
}

export function parseArgs(args, { hostRoot, extensionsRoot }) {
  const options = { hostRoot: path.resolve(hostRoot), extensionsRoot: path.resolve(extensionsRoot), fixturesOnly: false }
  const values = new Map([['--scope', 'scope'], ['--package', 'packageId'], ['--kind', 'kind'], ['--task', 'taskId'], ['--extensions-root', 'extensionsRoot'], ['--report-dir', 'reportDir'], ['--evidence-root', 'evidenceRoot']])
  const flags = new Map([['--list', 'list'], ['--fixtures', 'fixturesOnly'], ['--sync-scope', 'syncScope'], ['--all', 'all']])
  const seen = new Set()
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]
    requireValue(!seen.has(flag), `duplicate argument: ${flag}`)
    seen.add(flag)
    if (flags.has(flag)) options[flags.get(flag)] = true
    else if (values.has(flag)) {
      requireValue(args[index + 1] && !args[index + 1].startsWith('--'), `missing value: ${flag}`)
      options[values.get(flag)] = args[++index]
    } else throw new Error(`unknown argument: ${flag}`)
  }
  requireValue(!(options.all && (options.scope || options.packageId || options.kind || options.taskId)), '--all cannot be combined with a target filter')
  requireValue(!options.taskId || options.scope, '--task requires --scope')
  requireValue(!options.syncScope || (!options.scope && !options.packageId && !options.kind && !options.taskId && !options.all && !options.fixturesOnly && !options.list), '--sync-scope must be used alone')
  requireValue(!options.list || (!options.scope && !options.packageId && !options.kind && !options.taskId && !options.all && !options.fixturesOnly), '--list must be used alone')
  for (const key of ['hostRoot', 'extensionsRoot', 'reportDir', 'evidenceRoot']) if (options[key]) options[key] = path.resolve(options[key])
  requireValue(options.scope || options.all || options.list || options.syncScope, 'select --scope, --all, --list or --sync-scope')
  return options
}
