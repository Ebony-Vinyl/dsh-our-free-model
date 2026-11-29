import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { verifyArtifact } from './artifacts/index.mjs'

export const defaultProductionBundleRoot = () => fileURLToPath(new URL('../../vendor/ofm-native/', import.meta.url))
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : value && typeof value === 'object' ? `{${Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value)
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const need = (value, code) => { if (!value) throw Object.assign(new Error(code), { code }) }
function member(root, relative) {
  need(typeof relative === 'string' && /^[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/.test(relative) && relative.split('/').every(part => !['.', '..'].includes(part)), 'NATIVE_BUNDLE_PATH_UNSAFE')
  const target = path.resolve(root, ...relative.split('/'))
  let cursor = path.parse(target).root
  for (const part of path.relative(cursor, target).split(path.sep)) { cursor = path.join(cursor, part); need(!fs.lstatSync(cursor).isSymbolicLink(), 'NATIVE_BUNDLE_PATH_UNSAFE') }
  return target
}
function bytes(root, relative) {
  const target = member(root, relative), stat = fs.lstatSync(target)
  need(stat.isFile() && stat.nlink === 1 && stat.size <= 4 * 1024 * 1024, 'NATIVE_BUNDLE_FILE_UNSAFE')
  return fs.readFileSync(target)
}

/** Consume the same F06 immutable bundle used by builtins; never build at boot. */
export function readProductionBundle(root = defaultProductionBundleRoot()) {
  need(typeof root === 'string' && path.isAbsolute(root), 'NATIVE_BUNDLE_ROOT_INVALID')
  const active = JSON.parse(bytes(root, 'active.json'))
  need(active.format === 'ofm-native-active/1' && /^[a-f0-9]{64}$/.test(active.bundleDigest ?? ''), 'NATIVE_BUNDLE_ACTIVE_INVALID')
  const prefix = `bundles/${active.bundleDigest}`, directory = member(root, prefix)
  const bundle = JSON.parse(bytes(directory, 'bundle.json')), { digest, ...core } = bundle
  need(core.format === 'ofm-builtin-bundle/1' && core.fixture === false && digest === active.bundleDigest && sha256(canonical(core)) === digest, 'NATIVE_BUNDLE_DIGEST_MISMATCH')
  const profileBytes = bytes(directory, 'builtin-profile.json'), lockBytes = bytes(directory, 'ofm-packages.lock.json')
  need(sha256(profileBytes) === bundle.profileSha256 && sha256(lockBytes) === bundle.packageLockSha256, 'NATIVE_BUNDLE_PROFILE_MISMATCH')
  const profile = JSON.parse(profileBytes), lock = JSON.parse(lockBytes)
  need(profile.schemaVersion === 1 && lock.schemaVersion === 1 && lock.profileSha256 === bundle.profileSha256 && canonical(lock.sdk) === canonical(bundle.sdk), 'NATIVE_BUNDLE_PROFILE_MISMATCH')
  need(Array.isArray(core.packages) && core.packages.length > 0 && core.packages.length <= 256 && new Set(core.packages.map(row => row.id)).size === core.packages.length, 'NATIVE_BUNDLE_PACKAGES_INVALID')
  need(canonical([...profile.packages].sort()) === canonical(core.packages.map(row => row.id).sort()) && lock.packages.length === core.packages.length, 'NATIVE_BUNDLE_PROFILE_MISMATCH')
  const files = ['active.json', ...['bundle.json', 'builtin-profile.json', 'ofm-packages.lock.json'].map(file => `${prefix}/${file}`)]
  const packages = core.packages.map(row => {
    need(/^[a-z][a-z0-9-]{1,47}$/.test(row.id) && /^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(row.version) && row.path === `packages/${row.id}/${row.version}`, 'NATIVE_BUNDLE_PACKAGE_PATH_INVALID')
    need(lock.packages.some(entry => entry.id === row.id && entry.version === row.version && entry.digest === row.digest), 'NATIVE_BUNDLE_PACKAGE_LOCK_MISMATCH')
    const artifactRoot = member(directory, row.path), checked = verifyArtifact(artifactRoot, { expectedDigest: row.digest })
    need(checked.descriptor.id === row.id && checked.descriptor.version === row.version && checked.descriptor.runtimeContentSha256 === row.runtimeContentSha256, 'NATIVE_BUNDLE_ARTIFACT_MISMATCH')
    files.push(`${prefix}/${row.path}/artifact.json`, ...checked.descriptor.files.map(file => `${prefix}/${row.path}/files/${file.path}`))
    return { id: row.id, root: artifactRoot, checked }
  })
  return { directory, digest, candidate: core.candidate === true, packages, files: files.sort() }
}
