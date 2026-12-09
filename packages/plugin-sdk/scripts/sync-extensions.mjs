#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SDK_CONTRACT } from '../src/spec.mjs'
import { SDK_ROOT, checkOrGenerate, digest } from './generate.mjs'

const json = value => JSON.stringify(value, null, 2) + '\n'
const artifacts = [
  'src/index.mjs', 'src/spec.mjs', 'src/validate.mjs', 'src/legacy.mjs', 'src/legacy-semver.mjs', 'src/legacy-schema.mjs', 'src/policy.mjs',
  'generated/contracts.schema.json', 'generated/manifest-v3.schema.json', 'generated/index.d.ts',
  'generated/contract-vectors.json', 'generated/provider-methods.json', 'generated/plugin-entrypoint.json',
  'generated/all-manifests.schema.json', 'generated/manifest-entry-vectors.json',
]
const exports = [
  'SDK_CONTRACT', 'MANIFEST_SCHEMA_VERSION', 'PROVIDER_API_VERSION', 'CONTRIBUTION_KINDS', 'OPERATION_KINDS',
  'CONTRACT_SCHEMAS', 'PROVIDER_METHODS', 'PLUGIN_ENTRYPOINT', 'schemaDocument', 'allManifestSchemaDocument', 'LEGACY_MANIFEST_SCHEMAS', 'assertContract', 'validateContract', 'validateSchema',
  'ContractValidationError', 'schemaByName', 'classifyManifest', 'normalizeManifestV3', 'negotiateManifest',
  'toLegacyViewV3', 'satisfiesProviderApiRange', 'accountKey', 'applyCredentialRevision', 'createSingleFlight', 'transitionAuth',
  'transitionOperation', 'validateExecuteSequence', 'sortHooks',
  'parseLegacyManifest', 'safePluginPath', 'satisfiesApiVersion', 'PLUGIN_API_VERSION', 'PLUGIN_KINDS', 'PAGE_ICONS', 'PLUGIN_CAPABILITIES',
  'excludedIdentity', 'assertIdentityAllowed', 'filterContributions', 'assessPackageContributions', 'assessManifestAdmission',
]
const verifier = `// Generated SDK consumer. Integrity is checked before runtime code is imported.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
const root = path.dirname(fileURLToPath(import.meta.url))
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
export function verifySdkLock() {
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'sdk.lock.json'), 'utf8'))
  if (lock.contract !== 'ofm-provider-api/3' || !Array.isArray(lock.files) || lock.files.length === 0) throw new Error('invalid SDK lock')
  if (sha(JSON.stringify(lock.files)) !== lock.artifactDigest) throw new Error('SDK lock file list digest mismatch')
  const paths = new Set()
  for (const file of lock.files) {
    if (!/^artifact\\/(?:src|generated)\\/[A-Za-z0-9.-]+$/.test(file.path) || paths.has(file.path)) throw new Error('unsafe or duplicate SDK lock path')
    paths.add(file.path)
    const target = path.join(root, ...file.path.split('/'))
    if (!fs.lstatSync(target).isFile() || fs.lstatSync(target).isSymbolicLink()) throw new Error('SDK artifact must be a regular file')
    const bytes = fs.readFileSync(target)
    if (bytes.length !== file.bytes || sha(bytes) !== file.sha256) throw new Error('SDK artifact digest mismatch: ' + file.path)
  }
  const walk = (dir, prefix) => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const rel = prefix + '/' + entry.name
    if (entry.isSymbolicLink()) throw new Error('SDK artifact symlink refused')
    return entry.isDirectory() ? walk(path.join(dir, entry.name), rel) : [rel]
  })
  const actual = walk(path.join(root, 'artifact'), 'artifact')
  if (actual.length !== paths.size || actual.some(file => !paths.has(file))) throw new Error('SDK artifact contains unlocked files')
  if (!paths.has('artifact/src/index.mjs')) throw new Error('SDK runtime entry missing from lock')
  return lock
}
const lock = verifySdkLock()
const runtime = await import(pathToFileURL(path.join(root, 'artifact/src/index.mjs')).href)
if (runtime.SDK_CONTRACT !== lock.contract) throw new Error('SDK contract mismatch')
export const { ${exports.join(', ')} } = runtime
`

export function syncExtensions(extensionsRoot, { check = false } = {}) {
  checkOrGenerate({ check: true })
  const extensionRoot = fs.realpathSync(path.resolve(extensionsRoot))
  if (!fs.statSync(path.join(extensionRoot, 'packages')).isDirectory()) throw new Error('extensions root must contain packages/')
  const targetRoot = path.join(extensionRoot, 'sdk')
  if (fs.existsSync(targetRoot) && fs.lstatSync(targetRoot).isSymbolicLink()) throw new Error('SDK target symlink refused')
  const records = artifacts.map(relative => {
    const bytes = fs.readFileSync(path.join(SDK_ROOT, relative))
    return { path: `artifact/${relative}`, bytes: bytes.length, sha256: digest(bytes) }
  }).sort((a, b) => a.path.localeCompare(b.path, 'en'))
  const lock = {
    contract: SDK_CONTRACT,
    source: { package: '@ofm/plugin-sdk', authority: 'dsh-our-free-model/packages/plugin-sdk/src', entry: 'artifact/src/index.mjs' },
    artifactDigest: digest(JSON.stringify(records)), files: records,
  }
  const outputs = new Map(artifacts.map(relative => [`artifact/${relative}`, fs.readFileSync(path.join(SDK_ROOT, relative))]))
  outputs.set('sdk.lock.json', Buffer.from(json(lock)))
  outputs.set('index.mjs', Buffer.from(verifier))
  outputs.set('index.d.ts', Buffer.from("// Generated locked SDK types.\nexport * from './artifact/generated/index.js'\nexport declare function verifySdkLock(): unknown\n"))
  const mismatches = []
  for (const [relative, bytes] of outputs) {
    const target = path.join(targetRoot, relative)
    if (check) {
      if (!fs.existsSync(target) || !fs.readFileSync(target).equals(bytes)) mismatches.push(relative)
    } else {
      const components = relative.split('/')
      let current = targetRoot
      for (const component of components.slice(0, -1)) {
        current = path.join(current, component)
        if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw new Error('SDK output directory symlink refused')
      }
      fs.mkdirSync(path.dirname(target), { recursive: true })
      if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) throw new Error('SDK output file symlink refused')
      fs.writeFileSync(target, bytes)
    }
  }
  if (mismatches.length) throw new Error(`extension SDK differs from authority: ${mismatches.join(', ')}`)
  return { files: outputs.size, artifactDigest: lock.artifactDigest, check }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const rootIndex = args.indexOf('--extensions-root')
  if (rootIndex < 0 || !args[rootIndex + 1] || args.some((arg, index) => !['--check', '--extensions-root'].includes(arg) && index !== rootIndex + 1)) {
    throw new Error('Usage: node scripts/sync-extensions.mjs --extensions-root <checkout> [--check]')
  }
  console.log(JSON.stringify(syncExtensions(args[rootIndex + 1], { check: args.includes('--check') })))
}
