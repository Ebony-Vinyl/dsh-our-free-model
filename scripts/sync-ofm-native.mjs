#!/usr/bin/env node
// Creates an immutable builtin bundle by copying verified market artifacts.
// Does not install, choose user overlays, rewrite versions, or generate a profile.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readProductionBundle, writeProductionBundleArchive } from '../src/plugin-platform/production-bundle.mjs'

const HOST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_EXTENSIONS = path.resolve(HOST_ROOT, '../ofm-extensions')

export async function syncBuiltins({ extensionsRoot = DEFAULT_EXTENSIONS, artifactsRoot = path.join(extensionsRoot, 'artifacts'), profileFile = path.join(HOST_ROOT, 'config/builtin-profile.json'), lockFile = path.join(HOST_ROOT, 'ofm-packages.lock.json'), destination, sdkAuthorityRoot = HOST_ROOT, candidate = false, check = false, signal, onProgress } = {}) {
  const api = await import(pathToFileURL(path.resolve(extensionsRoot, 'scripts/artifact-lib/index.mjs')).href)
  const { need, readRegular, readJson, safeAbsolute, contained, canonical, sha256, jsonBytes, objectDigest, artifactRelative, verifyArtifact, sdkBinding, publishDirectory, walkFiles } = api
  need(typeof destination === 'string' && destination.length > 0, 'EXPLICIT_BUNDLE_DESTINATION_REQUIRED')
  const profileBytes = readRegular(profileFile), lockBytes = readRegular(lockFile), profile = JSON.parse(profileBytes), lock = JSON.parse(lockBytes), sdk = sdkBinding()
  need(profile.schemaVersion === 1 && Array.isArray(profile.packages) && (candidate ? profile.candidate === true && profile.packages.length > 0 && profile.packages.length <= 256 : profile.packages.length === 20) && new Set(profile.packages).size === profile.packages.length && profile.packages.every(id => typeof id === 'string' && /^[a-z][a-z0-9-]{1,47}$/.test(id)), 'BUILTIN_PROFILE_MUST_CONTAIN_20_UNIQUE_PACKAGES')
  if (!candidate) for (const id of ['autoclaw', 'raccoon', 'sensenova']) need(profile.packages.includes(id), `MANDATORY_BUILTIN_MISSING:${id}`)
  need(lock.schemaVersion === 1 && Array.isArray(lock.packages) && lock.packages.length === profile.packages.length && lock.profileSha256 === sha256(profileBytes) && canonical(lock.sdk) === canonical(sdk), 'PROFILE_OR_SDK_LOCK_MISMATCH')
  const lockIds = lock.packages.map(row => row.id).sort()
  need(canonical(lockIds) === canonical([...profile.packages].sort()), 'PROFILE_PACKAGE_LOCK_IDENTITY_MISMATCH')
  // Verify the generated consumer against the authoritative host files as well.
  const sdkLock = readJson(contained(extensionsRoot, 'sdk/sdk.lock.json'))
  for (const file of sdkLock.files) {
    need(/^artifact\/(?:src|generated)\/[A-Za-z0-9.-]+$/.test(file.path), 'UNSAFE_SDK_LOCK_PATH')
    const bytes = readRegular(contained(sdkAuthorityRoot, `packages/plugin-sdk/${file.path.slice('artifact/'.length)}`))
    need(bytes.length === file.bytes && sha256(bytes) === file.sha256, 'SDK_AUTHORITY_CONSUMER_DRIFT')
  }
  const resources = new Map(), packages = []
  for (const selected of [...lock.packages].sort((a, b) => a.id.localeCompare(b.id, 'en'))) {
    need(/^[a-f0-9]{64}$/.test(selected.digest ?? ''), 'PACKAGE_LOCK_DIGEST_MISSING')
    const relative = artifactRelative(selected.id, selected.version), source = contained(artifactsRoot, relative)
    need(fs.existsSync(source), `BUILTIN_SOURCE_ARTIFACT_MISSING:${selected.id}@${selected.version}`)
    const verified = verifyArtifact(source, { expectedDigest: selected.digest, expectedSdk: sdk })
    need(verified.descriptor.id === selected.id && verified.descriptor.version === selected.version, 'BUILTIN_ARTIFACT_IDENTITY_MISMATCH')
    const prefix = `packages/${relative}`
    resources.set(`${prefix}/artifact.json`, verified.descriptorBytes)
    for (const [file, bytes] of verified.resources) resources.set(`${prefix}/files/${file}`, bytes)
    packages.push({ id: selected.id, version: selected.version, digest: selected.digest, runtimeContentSha256: verified.descriptor.runtimeContentSha256, path: prefix })
  }
  const core = { format: 'ofm-builtin-bundle/1', fixture: profile.fixture === true, ...(candidate ? { candidate: true } : {}), profileSha256: sha256(profileBytes), packageLockSha256: sha256(lockBytes), sdk, packages }
  const bundle = { ...core, digest: objectDigest(core) }
  resources.set('bundle.json', jsonBytes(bundle))
  resources.set('builtin-profile.json', profileBytes)
  resources.set('ofm-packages.lock.json', lockBytes)
  function verify(directory) {
    const actual = readRegular(contained(directory, 'bundle.json'))
    need(actual.equals(jsonBytes(bundle)), 'BUILTIN_BUNDLE_DESCRIPTOR_MISMATCH')
    need(canonical(walkFiles(directory)) === canonical([...resources.keys()].sort()), 'BUILTIN_BUNDLE_RESOURCE_CLOSURE_MISMATCH')
    for (const [file, bytes] of resources) need(readRegular(contained(directory, file)).equals(bytes), `BUILTIN_RESOURCE_DRIFT:${file}`)
    for (const selected of packages) verifyArtifact(contained(directory, selected.path), { expectedDigest: selected.digest, expectedSdk: sdk })
  }
  const result = publishDirectory({ storeRoot: safeAbsolute(destination), relative: `bundles/${bundle.digest}`, digest: bundle.digest, resources, verify, check, signal, onProgress })
  return { ...result, fixture: bundle.fixture, packages, profileSha256: bundle.profileSha256, packageLockSha256: bundle.packageLockSha256, sdk, acceptance: 'NOT_RUN' }
}

/** Local candidate uses the same immutable package/bundle format as default20. */
export async function buildProductionBundle({ extensionsRoot = DEFAULT_EXTENSIONS, destination = path.join(HOST_ROOT, 'vendor/ofm-native'), packageIds } = {}) {
  const api = await import(pathToFileURL(path.resolve(extensionsRoot, 'scripts/artifact-lib/index.mjs')).href)
  const { PRODUCTION_PACKAGE_FACTORIES } = await import('../src/plugin-platform/production.mjs')
  const ids = packageIds ?? api.readJson(path.join(HOST_ROOT, 'config/production-candidate-profile.json')).packages
  api.need(ids.length > 0 && new Set(ids).size === ids.length && ids.every(id => Object.hasOwn(PRODUCTION_PACKAGE_FACTORIES, id)), 'INVALID_PRODUCTION_PACKAGE_SELECTION')
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-bundle-build-'))
  try {
    const artifactsRoot = path.join(temporary, 'artifacts')
    const built = ids.map(id => api.buildPackage({ sourceDirectory: path.join(extensionsRoot, 'packages', id), artifactsRoot }))
    const profile = { schemaVersion: 1, candidate: true, packages: [...ids].sort() }, profileBytes = api.jsonBytes(profile)
    const profileFile = path.join(temporary, 'profile.json'), lockFile = path.join(temporary, 'lock.json')
    fs.writeFileSync(profileFile, profileBytes)
    fs.writeFileSync(lockFile, api.jsonBytes({ schemaVersion: 1, profileSha256: api.sha256(profileBytes), sdk: api.sdkBinding(), packages: built.map(row => ({ id: row.id, version: row.version, digest: row.digest })).sort((a, b) => a.id.localeCompare(b.id, 'en')) }))
    const result = await syncBuiltins({ extensionsRoot, artifactsRoot, profileFile, lockFile, destination, candidate: true })
    const target = api.contained(destination, 'active.json'), next = `${target}.${process.pid}.tmp`
    if (fs.existsSync(target)) api.need(JSON.parse(api.readRegular(target)).format === 'ofm-native-active/1', 'UNKNOWN_NATIVE_BUNDLE_POINTER')
    try { fs.writeFileSync(next, api.jsonBytes({ format: 'ofm-native-active/1', bundleDigest: result.digest }), { flag: 'wx' }); fs.renameSync(next, target) }
    finally { if (fs.existsSync(next)) fs.unlinkSync(next) }
    const archiveFile = writeProductionBundleArchive(destination)
    return { ...result, candidate: true, activeFile: target, archiveFile }
  } finally {
    api.need(path.dirname(temporary) === path.resolve(os.tmpdir()) && path.basename(temporary).startsWith('ofm-bundle-build-'), 'UNSAFE_BUILD_TEMPORARY')
    fs.rmSync(temporary, { recursive: true, force: true })
  }
}

async function main() {
  const options = {}, argv = process.argv.slice(2)
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]
    if (flag === '--check') options.check = true
    else if (flag === '--production-candidate') options.productionCandidate = true
    else if (flag === '--help') return { usage: 'node scripts/sync-ofm-native.mjs --profile FILE --lock FILE --artifacts DIR --out DIR [--extensions-root DIR] [--check]',
      profile: '{schemaVersion:1,fixture?:true,packages:[20 unique ids including autoclaw/raccoon/sensenova]}',
      lock: '{schemaVersion:1,profileSha256,sdk:{contract,artifactDigest,lockSha256},packages:[{id,version,digest}]}',
      output: '<out>/bundles/<digest>/{bundle.json,builtin-profile.json,ofm-packages.lock.json,packages/<id>/<version>/...same artifacts...}',
      check: 'read-only; verifies source artifacts, source/SDK/profile/lock digests and the entire existing builtin bundle; missing real inputs fail',
    }
    else {
      const fields = { '--extensions-root': 'extensionsRoot', '--artifacts': 'artifactsRoot', '--profile': 'profileFile', '--lock': 'lockFile', '--out': 'destination' }
      if (!fields[flag] || !argv[index + 1] || argv[index + 1].startsWith('--')) throw new Error(`INVALID_ARGUMENT:${flag}`)
      options[fields[flag]] = path.resolve(argv[++index])
    }
  }
  if (options.productionCandidate) {
    delete options.productionCandidate
    if (options.check) {
      const loaded = readProductionBundle(options.destination)
      return { digest: loaded.digest, packages: loaded.packages.map(row => row.id), status: 'CHECKED', acceptance: 'NOT_RUN' }
    }
    return buildProductionBundle(options)
  }
  return syncBuiltins(options)
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await main(), null, 2)) }
  catch (error) { console.error(JSON.stringify({ mechanism: 'F06', status: 'FAIL', error: error.message })); process.exitCode = 1 }
}
