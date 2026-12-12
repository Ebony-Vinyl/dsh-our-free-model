// Generated SDK consumer. Integrity is checked before runtime code is imported.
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
    if (!/^artifact\/(?:src|generated)\/[A-Za-z0-9.-]+$/.test(file.path) || paths.has(file.path)) throw new Error('unsafe or duplicate SDK lock path')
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
export const { SDK_CONTRACT, MANIFEST_SCHEMA_VERSION, PROVIDER_API_VERSION, CONTRIBUTION_KINDS, OPERATION_KINDS, CONTRACT_SCHEMAS, PROVIDER_METHODS, PLUGIN_ENTRYPOINT, schemaDocument, allManifestSchemaDocument, LEGACY_MANIFEST_SCHEMAS, assertContract, validateContract, validateSchema, ContractValidationError, schemaByName, classifyManifest, normalizeManifestV3, negotiateManifest, toLegacyViewV3, satisfiesProviderApiRange, accountKey, applyCredentialRevision, createSingleFlight, transitionAuth, transitionOperation, validateExecuteSequence, sortHooks, parseLegacyManifest, safePluginPath, satisfiesApiVersion, PLUGIN_API_VERSION, PLUGIN_KINDS, PAGE_ICONS, PLUGIN_CAPABILITIES, excludedIdentity, assertIdentityAllowed, filterContributions, assessPackageContributions, assessManifestAdmission } = runtime
