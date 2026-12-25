#!/usr/bin/env node
// Creates an immutable builtin bundle by copying verified market artifacts.
// Does not install, choose user overlays, rewrite versions, or generate a profile.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readProductionBundle, writeProductionBundleArchive } from '../src/plugin-platform/production-bundle.mjs'

const HOST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_EXTENSIONS = path.resolve(process.env.OFM_EXTENSIONS_ROOT || path.join(HOST_ROOT, '../ofm-extensions'))

function verifySdkAuthority(api, extensionsRoot, sdkAuthorityRoot) {
  const sdkLock = api.readJson(api.contained(extensionsRoot, 'sdk/sdk.lock.json'))
  for (const file of sdkLock.files) {
    api.need(/^artifact\/(?:src|generated)\/[A-Za-z0-9.-]+$/.test(file.path), 'UNSAFE_SDK_LOCK_PATH')
    const bytes = api.readRegular(api.contained(sdkAuthorityRoot, `packages/plugin-sdk/${file.path.slice('artifact/'.length)}`))
    api.need(bytes.length === file.bytes && api.sha256(bytes) === file.sha256, 'SDK_AUTHORITY_CONSUMER_DRIFT')
  }
}

export async function syncBuiltins({ extensionsRoot = DEFAULT_EXTENSIONS, artifactsRoot = path.join(extensionsRoot, 'artifacts'), profileFile = path.join(HOST_ROOT, 'config/builtin-profile.json'), lockFile = path.join(HOST_ROOT, 'ofm-packages.lock.json'), destination, sdkAuthorityRoot = HOST_ROOT, candidate = false, check = false, signal, onProgress } = {}) {
  const api = await import(pathToFileURL(path.resolve(extensionsRoot, 'scripts/artifact-lib/index.mjs')).href)
  const { need, readRegular, safeAbsolute, contained, canonical, sha256, jsonBytes, objectDigest, artifactRelative, verifyArtifact, sdkBinding, publishDirectory, walkFiles } = api
  need(typeof destination === 'string' && destination.length > 0, 'EXPLICIT_BUNDLE_DESTINATION_REQUIRED')
  const profileBytes = readRegular(profileFile), lockBytes = readRegular(lockFile), profile = JSON.parse(profileBytes), lock = JSON.parse(lockBytes), sdk = sdkBinding()
  need(profile.schemaVersion === 1 && Array.isArray(profile.packages) && (candidate ? profile.candidate === true && profile.packages.length > 0 && profile.packages.length <= 256 : profile.packages.length === 20) && new Set(profile.packages).size === profile.packages.length && profile.packages.every(id => typeof id === 'string' && /^[a-z][a-z0-9-]{1,47}$/.test(id)), 'BUILTIN_PROFILE_MUST_CONTAIN_20_UNIQUE_PACKAGES')
  if (!candidate) for (const id of ['autoclaw', 'raccoon', 'sensenova']) need(profile.packages.includes(id), `MANDATORY_BUILTIN_MISSING:${id}`)
  need(lock.schemaVersion === 1 && Array.isArray(lock.packages) && lock.packages.length === profile.packages.length && lock.profileSha256 === sha256(profileBytes) && canonical(lock.sdk) === canonical(sdk), 'PROFILE_OR_SDK_LOCK_MISMATCH')
  const lockIds = lock.packages.map(row => row.id).sort()
  need(canonical(lockIds) === canonical([...profile.packages].sort()), 'PROFILE_PACKAGE_LOCK_IDENTITY_MISMATCH')
  verifySdkAuthority(api, extensionsRoot, sdkAuthorityRoot)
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

export async function updateProductionBundle({ extensionsRoot = DEFAULT_EXTENSIONS, destination = path.join(HOST_ROOT, 'vendor/ofm-native'), sourceRoot = destination, packageIds, check = false } = {}) {
  const api = await import(pathToFileURL(path.resolve(extensionsRoot, 'scripts/artifact-lib/index.mjs')).href)
  const loaded = readProductionBundle(sourceRoot)
  api.need(Array.isArray(packageIds) && packageIds.length > 0 && new Set(packageIds).size === packageIds.length && packageIds.every(id => loaded.packages.some(row => row.id === id)), 'INVALID_BUNDLE_PACKAGE_UPDATE_SELECTION')
  const previousLock = api.readJson(path.join(loaded.directory, 'ofm-packages.lock.json'))
  if (check) {
    api.need(api.canonical(previousLock.sdk) === api.canonical(api.sdkBinding()), 'PROFILE_OR_SDK_LOCK_MISMATCH')
    verifySdkAuthority(api, extensionsRoot, HOST_ROOT)
    for (const id of packageIds) {
      const { descriptor } = api.preparePackage(api.contained(extensionsRoot, `packages/${id}`))
      const locked = loaded.packages.find(row => row.id === id)
      api.need(locked.checked.descriptorBytes.equals(api.jsonBytes(descriptor)), `BUNDLE_PACKAGE_SOURCE_MISMATCH:${id}`)
    }
    return { digest: loaded.digest, packages: loaded.packages.map(row => row.id), status: 'CHECKED', acceptance: 'NOT_RUN' }
  }
  const selected = new Set(packageIds), temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-bundle-update-'))
  try {
    const artifactsRoot = path.join(temporary, 'artifacts'), replacements = new Map()
    for (const row of loaded.packages) {
      if (selected.has(row.id)) {
        const built = api.buildPackage({ sourceDirectory: api.contained(extensionsRoot, `packages/${row.id}`), artifactsRoot })
        replacements.set(row.id, { id: built.id, version: built.version, digest: built.digest })
      } else {
        const target = api.contained(artifactsRoot, api.artifactRelative(row.id, row.checked.descriptor.version))
        fs.mkdirSync(target, { recursive: true })
        fs.writeFileSync(path.join(target, 'artifact.json'), row.checked.descriptorBytes)
        for (const [file, content] of row.checked.resources) {
          const resource = api.contained(target, `files/${file}`)
          fs.mkdirSync(path.dirname(resource), { recursive: true }); fs.writeFileSync(resource, content)
        }
      }
    }
    const profileFile = path.join(loaded.directory, 'builtin-profile.json'), profile = api.readJson(profileFile)
    const lockFile = path.join(temporary, 'lock.json')
    fs.writeFileSync(lockFile, api.jsonBytes({ ...previousLock, packages: previousLock.packages.map(row => replacements.get(row.id) ?? row) }))
    const stagedRoot = path.join(temporary, 'candidate')
    const options = { extensionsRoot, artifactsRoot, profileFile, lockFile, candidate: profile.candidate === true }
    const candidate = await syncBuiltins({ ...options, destination: stagedRoot })
    await syncBuiltins({ ...options, destination: stagedRoot, check: true })
    const activeBytes = api.jsonBytes({ format: 'ofm-native-active/1', bundleDigest: candidate.digest })
    fs.writeFileSync(path.join(stagedRoot, 'active.json'), activeBytes)
    const stagedArchive = writeProductionBundleArchive(stagedRoot)
    const archiveOnly = path.join(temporary, 'archive-check'); fs.mkdirSync(archiveOnly)
    fs.writeFileSync(path.join(archiveOnly, 'active.json'), activeBytes)
    fs.copyFileSync(stagedArchive, path.join(archiveOnly, path.basename(stagedArchive)))
    const checked = readProductionBundle(archiveOnly)
    api.need(checked.packages.length === loaded.packages.length && loaded.packages.every(row => selected.has(row.id) || checked.packages.find(next => next.id === row.id)?.checked.descriptor.digest === row.checked.descriptor.digest), 'UNSELECTED_BUNDLE_PACKAGE_DRIFT')
    api.safeAbsolute(destination); fs.mkdirSync(destination, { recursive: true })
    const archiveFile = api.contained(destination, path.basename(stagedArchive))
    if (fs.existsSync(archiveFile)) api.need(api.readRegular(archiveFile).equals(api.readRegular(stagedArchive)), 'NATIVE_BUNDLE_ARCHIVE_CONFLICT')
    else fs.copyFileSync(stagedArchive, archiveFile, fs.constants.COPYFILE_EXCL)
    const activeFile = api.contained(destination, 'active.json'), next = `${activeFile}.${process.pid}.tmp`
    if (fs.existsSync(activeFile)) {
      api.need(api.readJson(activeFile).format === 'ofm-native-active/1', 'UNKNOWN_NATIVE_BUNDLE_POINTER')
      if (path.resolve(destination) === path.resolve(sourceRoot)) api.need(api.readJson(activeFile).bundleDigest === loaded.digest, 'NATIVE_BUNDLE_ACTIVE_CHANGED')
    }
    try { fs.writeFileSync(next, activeBytes, { flag: 'wx' }); fs.renameSync(next, activeFile) }
    finally { if (fs.existsSync(next)) fs.unlinkSync(next) }
    return { digest: checked.digest, packages: checked.packages.map(row => ({ id: row.id, version: row.checked.descriptor.version, digest: row.checked.descriptor.digest })), updatedPackages: [...selected].sort(), activeFile, archiveFile, acceptance: 'NOT_RUN' }
  } finally {
    api.need(path.dirname(temporary) === path.resolve(os.tmpdir()) && path.basename(temporary).startsWith('ofm-bundle-update-'), 'UNSAFE_BUILD_TEMPORARY')
    fs.rmSync(temporary, { recursive: true, force: true })
  }
}

async function main() {
  const options = {}, argv = process.argv.slice(2)
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]
    if (flag === '--check') options.check = true
    else if (flag === '--production-candidate') options.productionCandidate = true
    else if (flag === '--update-package') {
      if (!argv[index + 1] || argv[index + 1].startsWith('--')) throw new Error(`INVALID_ARGUMENT:${flag}`)
      options.packageIds ??= []
      options.packageIds.push(argv[++index])
    }
    else if (flag === '--help') return { usage: 'node scripts/sync-ofm-native.mjs --profile FILE --lock FILE --artifacts DIR --out DIR [--extensions-root DIR] [--check]',
      update: 'node scripts/sync-ofm-native.mjs --update-package ID [--update-package ID] [--extensions-root DIR] [--out DIR] [--check]; replaces only the selected packages after verifying an archive-only candidate; OFM_EXTENSIONS_ROOT supplies the source root',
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
  if (options.packageIds) return updateProductionBundle(options)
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
