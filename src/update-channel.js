// Stable discovery has a different signature domain from the release manifest.
// There is no URL in the signed data. Only the fixed transports in updater.js
// can turn an authenticated commit into a file request.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { stableStringify } from './canonical-json.js'
import { compareVersions, parseVersion } from './semver.js'

export function stableMessage({ version, tag, commit, manifestSha256, sequence }) {
  const parts = parseVersion(version)
  if (!parts || parts.pre !== null || ![parts.major, parts.minor, parts.patch].every(Number.isSafeInteger)
    || version !== [parts.major, parts.minor, parts.patch].join('.') || tag !== 'v' + version
    || typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)
    || typeof manifestSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(manifestSha256)
    || !Number.isSafeInteger(sequence) || sequence < 1) throw new Error('invalid stable pointer fields')
  return Buffer.from('OFM stable release v1\n' + stableStringify({ version, tag, commit, manifestSha256, sequence }))
}

export function verifyStablePointer(value, verifyKey) {
  if (!value || Object.keys(value).sort().join() !== 'commit,manifestSha256,sequence,signature,tag,version'
    || typeof value.signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(value.signature)) {
    throw new Error('invalid stable pointer')
  }
  const key = crypto.createPublicKey({ key: Buffer.from(verifyKey, 'base64'), format: 'der', type: 'spki' })
  if (!crypto.verify(null, stableMessage(value), key, Buffer.from(value.signature, 'base64'))) {
    throw new Error('invalid stable pointer signature')
  }
  return value
}

export function assertAdvance(last, next) {
  if (!last) return
  if (next.sequence < last.sequence) throw new Error('stable pointer replay')
  if (next.sequence === last.sequence) {
    if (!stableMessage(next).equals(stableMessage(last))) throw new Error('stable pointer conflict')
  } else if (compareVersions(next.version, last.version) <= 0) {
    throw new Error('stable version must strictly increase')
  }
}

// One small signed record per observed release, never per poll. Atomically link
// the next record under its predecessor's sequence. Two hosts racing to advance
// the same high-water mark cannot overwrite each other or move it backwards.
// Only a completely written record becomes visible. Partial temps are ignored.
export function rememberStable(dataDir, next, verifyKey, installed) {
  if (installed && compareVersions(next.version, installed) < 0) throw new Error('stable release older than installed version')
  const dir = path.join(dataDir, 'stable-releases')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('invalid stable release directory')
  for (let attempt = 0; attempt < 8; attempt++) {
    let latest = -1
    for (const name of fs.readdirSync(dir)) {
      // Ignore incidental OS metadata and partial writes. A record name still
      // commits us to validating that record, never to skipping a damaged one.
      if (!/^(0|[1-9]\d*)\.json$/.test(name)) continue
      latest = Math.max(latest, Number(name.slice(0, -5)))
    }
    let previous = 0
    if (latest >= 0) {
      const file = path.join(dir, latest + '.json')
      const stat = fs.lstatSync(file)
      if (!stat.isFile() || stat.size > 4096) throw new Error('invalid stable release record')
      const last = verifyStablePointer(JSON.parse(fs.readFileSync(file, 'utf8')), verifyKey)
      if (last.sequence <= latest) throw new Error('invalid stable release sequence')
      assertAdvance(last, next)
      if (last.sequence === next.sequence) return
      previous = last.sequence
    }
    const temp = path.join(dir, crypto.randomUUID() + '.tmp')
    fs.writeFileSync(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true })
    try {
      fs.linkSync(temp, path.join(dir, previous + '.json'))
      if (process.platform !== 'win32') {
        const fd = fs.openSync(dir, 'r')
        try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      }
      return
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    } finally { fs.unlinkSync(temp) }
  }
  throw new Error('concurrent stable release changes, retry the check')
}
