#!/usr/bin/env node
// OFM's extension repository owns the artifact implementation. Ship its exact
// locked bytes to the host; never require a sibling checkout at product runtime.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const hostRoot = fileURLToPath(new URL('../', import.meta.url))
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const serialize = value => Buffer.from(JSON.stringify(value, null, 2) + '\n')
function requireValue(value, code) { if (!value) throw new Error(code) }
function plain(file) {
  const absolute = path.resolve(file), anchor = path.parse(absolute).root
  let cursor = anchor
  for (const part of path.relative(anchor, absolute).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part)
    if (fs.existsSync(cursor)) requireValue(!fs.lstatSync(cursor).isSymbolicLink(), 'VERIFIER_SYMLINK_REFUSED')
  }
  const stat = fs.lstatSync(absolute)
  requireValue(stat.isFile() && stat.nlink === 1 && stat.size <= 4 * 1024 * 1024, 'VERIFIER_FILE_UNSAFE')
  return fs.readFileSync(absolute)
}
function targetPath(root, relative) {
  requireValue(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(relative) && relative.split('/').every(part => !['.', '..'].includes(part)), 'VERIFIER_PATH_UNSAFE')
  return path.join(root, ...relative.split('/'))
}
function preflightOutputs(destination, resources) {
  const directories = new Set()
  const inspect = (target, directory) => {
    const stat = fs.lstatSync(target, { throwIfNoEntry: false })
    if (!stat) return
    requireValue(!stat.isSymbolicLink(), 'VERIFIER_SYMLINK_REFUSED')
    requireValue(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1 && stat.size <= 4 * 1024 * 1024, directory ? 'VERIFIER_DIRECTORY_UNSAFE' : 'VERIFIER_FILE_UNSAFE')
    return stat
  }
  const directory = target => {
    if (directories.has(target)) return
    const parent = path.dirname(target)
    if (parent !== target) directory(parent)
    inspect(target, true)
    directories.add(target)
  }
  const root = path.resolve(destination)
  directory(root)
  for (const relative of resources.keys()) {
    const target = targetPath(root, relative)
    directory(path.dirname(target))
    inspect(target, false)
  }
  const walk = (target, prefix = '') => {
    if (!inspect(target, true)) return []
    return fs.readdirSync(target).flatMap(name => {
      const relative = prefix + name, file = path.join(target, name), stat = fs.lstatSync(file)
      requireValue(!stat.isSymbolicLink(), 'VERIFIER_SYMLINK_REFUSED')
      if (stat.isDirectory()) return walk(file, relative + '/')
      inspect(file, false)
      requireValue(resources.has(relative), 'VERIFIER_UNLOCKED_EXISTING_FILE')
      return [relative]
    })
  }
  return walk(root)
}

export function syncArtifactVerifier({ extensionsRoot = path.resolve(hostRoot, '../ofm-extensions'), destination = path.join(hostRoot, 'src/plugin-platform/artifacts/consumer'), check = false } = {}) {
  const sdkLock = JSON.parse(plain(path.join(extensionsRoot, 'sdk/sdk.lock.json')))
  requireValue(sdkLock.contract === 'ofm-provider-api/3' && Array.isArray(sdkLock.files) && sdkLock.files.length > 0 && sdkLock.artifactDigest === sha256(JSON.stringify(sdkLock.files)), 'VERIFIER_SDK_LOCK_INVALID')
  const paths = ['scripts/artifact-lib/index.mjs', 'scripts/artifact-lib/dependency-archive.mjs', 'sdk/index.mjs', 'sdk/sdk.lock.json']
  for (const item of sdkLock.files) {
    requireValue(/^artifact\/(?:src|generated)\/[A-Za-z0-9.-]+$/.test(item.path), 'VERIFIER_SDK_PATH_UNSAFE')
    const bytes = plain(targetPath(extensionsRoot, 'sdk/' + item.path))
    requireValue(bytes.length === item.bytes && sha256(bytes) === item.sha256, 'VERIFIER_SDK_BYTES_MISMATCH')
    paths.push('sdk/' + item.path)
  }
  requireValue(new Set(paths).size === paths.length, 'VERIFIER_DUPLICATE_FILE')
  const resources = new Map(paths.sort().map(file => [file, plain(targetPath(extensionsRoot, file))]))
  const files = [...resources].map(([file, bytes]) => ({ path: file, bytes: bytes.length, sha256: sha256(bytes) }))
  const core = { format: 'ofm-artifact-verifier/1', source: { repository: 'Ebony-Vinyl/ofm-extensions', authority: 'scripts/artifact-lib', method: 'UNCHANGED_LOCKED_BYTES' }, sdkArtifactDigest: sdkLock.artifactDigest, files }
  const lock = { ...core, digest: sha256(JSON.stringify(core)) }
  resources.set('consumer.lock.json', serialize(lock))
  const existing = preflightOutputs(destination, resources)
  if (check) requireValue(existing.length === resources.size, 'VERIFIER_CONSUMER_MISSING')
  // A generator can only write its declared files; no broad delete or copy tree.
  for (const [file, bytes] of resources) {
    const target = targetPath(destination, file)
    if (check) requireValue(plain(target).equals(bytes), 'VERIFIER_CONSUMER_DRIFT:' + file)
    else if (!fs.existsSync(target) || !plain(target).equals(bytes)) {
      fs.mkdirSync(path.dirname(target), { recursive: true })
      const temporary = target + '.' + crypto.randomUUID() + '.tmp'
      try { fs.writeFileSync(temporary, bytes, { flag: 'wx' }); fs.renameSync(temporary, target) }
      finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) }
    }
  }
  return { status: check ? 'CHECKED' : 'SYNCED', files: resources.size, digest: lock.digest, sdkArtifactDigest: lock.sdkArtifactDigest, destination: path.resolve(destination), check }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = {}, args = process.argv.slice(2)
    for (let index = 0; index < args.length; index++) {
      if (args[index] === '--check') options.check = true
      else if (['--extensions-root', '--out'].includes(args[index]) && args[index + 1] && !args[index + 1].startsWith('--')) options[args[index++] === '--out' ? 'destination' : 'extensionsRoot'] = path.resolve(args[index])
      else throw new Error('INVALID_ARGUMENT')
    }
    console.log(JSON.stringify(syncArtifactVerifier(options), null, 2))
  } catch (error) { console.error(JSON.stringify({ status: 'FAIL', error: error.message })); process.exitCode = 1 }
}
