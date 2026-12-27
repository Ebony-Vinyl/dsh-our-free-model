/**
 * Focused safety checks for corrupt extension state, declared-metadata
 * generation ceilings, native version selection, and the bundled shelf.
 *
 * Run: node scripts/audit-extlock-safety-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createExtensionRuntime, parseRegistry } from '../src/extensions.js'
import { budgetFor } from '../src/effort.js'
import { installNativeMarketRow } from '../src/native-market.js'
import { REGISTRY_FALLBACK } from '../src/plugins.js'

let failures = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n       got      ${JSON.stringify(actual)}\n       expected ${JSON.stringify(expected)}`}`)
}
const checkTrue = (name, value) => {
  if (!value) failures++
  console.log(`${value ? 'ok  ' : 'FAIL'} ${name}`)
}

// ── 1. corrupt extension state is refused and preserved ─────────────────────

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-extlock-'))
const extensionsDir = path.join(dataDir, 'extensions')
const lockPath = path.join(extensionsDir, 'installed.json')
const configPath = path.join(extensionsDir, 'config.json')
const secretsPath = path.join(extensionsDir, 'secrets.json')
const runtime = createExtensionRuntime({
  dataDir,
  logger: { warn: () => {} },
  hostVersion: '2.8.1',
})

try {
  await runtime.init()

  const corruptLock = '{"version":1,"extensions":{"fixture":'
  fs.mkdirSync(extensionsDir, { recursive: true })
  fs.writeFileSync(lockPath, corruptLock)

  check('a corrupt lock still lets the installed list render', runtime.listInstalled(), [])
  checkTrue('the corrupt lock is reported by registryMeta', runtime.registryMeta().stateError.includes('installed.json'))
  const status = await runtime.registryStatusSoon()
  checkTrue('the corrupt lock is reported by registryStatusSoon', status.stateError.includes('installed.json'))

  await assert.rejects(() => runtime.setEnabled('fixture', true), error => error.code === 'EXTENSION_STATE_CORRUPT')
  check('a corrupt lock is never reset by setEnabled', fs.readFileSync(lockPath, 'utf8'), corruptLock)
  await assert.rejects(() => runtime.saveConfig('fixture', {}), error => error.code === 'EXTENSION_STATE_CORRUPT')
  check('a corrupt lock is never reset by saveConfig', fs.readFileSync(lockPath, 'utf8'), corruptLock)
  fs.rmSync(lockPath, { force: true })

  // Install a local bundle so the config, secret and storage writes run through
  // a real extension record rather than a hand-built lock entry.
  const sourceDir = path.join(dataDir, 'local-audit-plugin')
  fs.mkdirSync(path.join(sourceDir, 'ui'), { recursive: true })
  fs.writeFileSync(path.join(sourceDir, 'ofm-plugin.json'), JSON.stringify({
    schemaVersion: 2,
    id: 'audit-extlock',
    version: '1.0.0',
    kind: 'bundle',
    apiVersion: '^2',
    name: 'Audit Extlock',
    description: 'audit safety fixture',
    author: 'test',
    license: 'MIT',
    main: 'main.mjs',
    permissions: { network: [], secrets: ['apiKey'], storage: true },
    files: ['main.mjs', 'ui/index.html'],
    contributes: {
      channels: [{ models: [{ id: 'audit-model', name: 'Audit Model', contextWindow: 4096, maxOutput: 512 }] }],
      pages: [{ id: 'probe', title: 'Probe', entry: 'ui/index.html' }],
    },
  }))
  fs.writeFileSync(path.join(sourceDir, 'main.mjs'), `export default {
  prepareChat() { return { url: 'http://127.0.0.1:1/chat', headers: {}, wire: 'chat' } },
  async selfTest(ctx) {
    await ctx.storage.set('probe', 'value')
    return { ok: true, message: 'stored' }
  },
}
`)
  fs.writeFileSync(path.join(sourceDir, 'ui', 'index.html'), '<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>')
  const installed = await runtime.installLocal({ path: sourceDir, acknowledgeUnsigned: true })
  check('the audit bundle installs', [installed.id, installed.enabled], ['audit-extlock', true])

  const corruptValues = '{"values":not-json-sensitive-fixture}'
  fs.writeFileSync(configPath, corruptValues)
  await assert.rejects(() => runtime.saveConfig('audit-extlock', { title: 'x' }),
    error => error.code === 'EXTENSION_STATE_CORRUPT' && /invalid extension values store/.test(error.message))
  check('a corrupt config store is preserved by saveConfig', fs.readFileSync(configPath, 'utf8'), corruptValues)
  await assert.rejects(() => runtime.uninstall('audit-extlock'),
    error => error.code === 'EXTENSION_STATE_CORRUPT' && /invalid extension values store/.test(error.message))
  check('a corrupt config store aborts uninstall before cleanup', fs.existsSync(lockPath), true)
  fs.rmSync(configPath, { force: true })

  fs.writeFileSync(secretsPath, corruptValues)
  await assert.rejects(() => runtime.saveSecret('audit-extlock', 'apiKey', 'new-value'),
    error => error.code === 'EXTENSION_STATE_CORRUPT' && /invalid extension values store/.test(error.message))
  check('a corrupt secrets store is preserved by saveSecret', fs.readFileSync(secretsPath, 'utf8'), corruptValues)
  await assert.rejects(() => runtime.uninstall('audit-extlock'),
    error => error.code === 'EXTENSION_STATE_CORRUPT' && /invalid extension values store/.test(error.message)
      && !error.message.includes('not-json-sensitive-fixture'))
  check('a corrupt secrets store is preserved by uninstall', fs.readFileSync(secretsPath, 'utf8'), corruptValues)
  check('a corrupt secrets store does not abort the installed list', runtime.listInstalled().some(row => row.id === 'audit-extlock'), true)
  fs.rmSync(secretsPath, { force: true })

  check('worker self-test writes normal storage', await runtime.runSelfTest('audit-extlock'), { ok: true, message: 'stored' })
  const storagePath = path.join(extensionsDir, 'storage', 'audit-extlock.json')
  check('normal storage landed on disk', JSON.parse(fs.readFileSync(storagePath, 'utf8')), { probe: 'value' })
  const corruptStorage = '{"probe":'
  fs.writeFileSync(storagePath, corruptStorage)
  const failedSelfTest = await runtime.runSelfTest('audit-extlock')
  checkTrue('worker storage write fails loudly on corrupt storage',
    failedSelfTest.ok === false && /invalid extension storage file/.test(failedSelfTest.message))
  check('corrupt worker storage is preserved', fs.readFileSync(storagePath, 'utf8'), corruptStorage)
  await assert.rejects(() => runtime.pageRpc('audit-extlock', 'probe', 'storage.set', { key: 'x', value: 1 }),
    error => error.code === 'EXTENSION_STATE_CORRUPT')
  check('corrupt page storage is preserved', fs.readFileSync(storagePath, 'utf8'), corruptStorage)
} finally {
  await runtime.dispose()
  fs.rmSync(dataDir, { recursive: true, force: true })
}

// ── 2. declared-metadata generation ceilings ────────────────────────────────

check('a zero maxOutput is not a zero ceiling',
  budgetFor('balanced', { declaredMetadata: true, maxOutput: 0 }, 4096, undefined), 4096)
check('declared metadata reads maxOutputTokens',
  budgetFor('balanced', { declaredMetadata: true, maxOutputTokens: 2048 }, 4096, undefined), 2048)
check('declared metadata reads limit.output',
  budgetFor('balanced', { declaredMetadata: true, limit: { output: 3072 } }, 4096, undefined), 3072)
check('a zero maxOutput falls through to the next positive ceiling',
  budgetFor('balanced', { declaredMetadata: true, maxOutput: 0, maxOutputTokens: 1500 }, 4096, undefined), 1500)
check('unknown capacity and no request stays undefined',
  budgetFor('balanced', { declaredMetadata: true, maxOutput: 0 }, undefined, 32768), undefined)
check('unknown capacity with a request returns the request',
  budgetFor('balanced', { declaredMetadata: true }, 4096, undefined), 4096)
check('known capacity with no request returns capacity',
  budgetFor('balanced', { declaredMetadata: true, maxOutput: 12000 }, undefined, undefined), undefined)

// ── 3. native install refuses an unlisted explicit version ──────────────────

{
  const row = {
    id: 'fixture-native',
    version: '2.0.0',
    artifactDigest: 'a'.repeat(64),
    versions: [
      { version: '2.0.0', sha256: 'a'.repeat(64) },
      { version: '1.0.0', sha256: 'b'.repeat(64) },
    ],
    nativeArtifact: { sourceId: 'official' },
  }
  const calls = []
  const candidate = {
    async dispatch(request) {
      calls.push(request)
      if (request.method === 'packages.plan') return { id: 'plan-1' }
      if (request.method === 'packages.apply') {
        const requested = calls.find(call => call.method === 'packages.plan')?.params?.requests?.[0]
        return { enabled: true, packages: [{ id: row.id, version: requested?.version, enabled: true, artifactDigest: requested?.artifactDigest }] }
      }
      throw new Error(`unexpected ${request.method}`)
    },
  }
  await assert.rejects(() => installNativeMarketRow(Promise.resolve(candidate), row, { version: '9.9.9' }),
    error => error.code === 'INSTALL_NATIVE_VERSION_NOT_FOUND')
  check('an unknown explicit version never reaches packages.plan', calls.length, 0)
  const result = await installNativeMarketRow(Promise.resolve(candidate), row, { version: '1.0.0' })
  check('a listed historical version installs its own digest', [result.version, result.artifactDigest], ['1.0.0', 'b'.repeat(64)])
  check('its plan pins the historical artifact digest',
    calls.find(call => call.method === 'packages.plan').params.requests[0],
    { id: row.id, version: '1.0.0', sourceId: 'official', artifactDigest: 'b'.repeat(64) })
}

// ── 4. bundled shelf carries the whole locked registry ──────────────────────

{
  const view = parseRegistry(REGISTRY_FALLBACK)
  const ids = view.plugins.map(plugin => plugin.manifest.id).sort()
  check('the bundled shelf parses all 17 locked plugins', ids, [
    'ai-studio', 'amd-cloud', 'anthropic-compatible', 'context-compression', 'context-folding',
    'deepai-code', 'deepseek-web', 'gemini-web', 'history-recall', 'kilo-free', 'model-filter',
    'muse-web', 'openai-compatible', 'output-cleaner', 'param-override', 'system-prompt', 'web-search',
  ])
}

console.log(failures === 0 ? '\nall audit-extlock safety checks passed' : `\n${failures} check(s) failed`)
if (failures > 0) process.exitCode = 1


