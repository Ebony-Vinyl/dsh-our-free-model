// Optional local tar.gz byte/member verification. No extraction or code execution.
import crypto from 'node:crypto'
import { gunzipSync } from 'node:zlib'

const MAX_EXPANDED_BYTES = 64 * 1024 * 1024
const fail = message => { throw new Error(message) }
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
function memberPath(value) {
  if (typeof value !== 'string' || !value || value.length > 200 || value.includes('\\') || value.startsWith('/') || /^[A-Za-z]:/.test(value) || value.split('/').some(part => !part || part === '.' || part === '..') || value.includes('\0')) fail('UNSAFE_DEPENDENCY_ARCHIVE_MEMBER')
  return value
}
function readMembers(archive) {
  const tar = gunzipSync(archive, { maxOutputLength: MAX_EXPANDED_BYTES })
  const members = new Map(), paths = new Set()
  let offset = 0, count = 0
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    if (++count > 4096) fail('DEPENDENCY_ARCHIVE_MEMBER_LIMIT')
    const text = (start, size) => header.subarray(start, start + size).toString('utf8').split('\0')[0]
    const checksum = parseInt(text(148, 8).trim(), 8)
    const actual = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0)
    if (checksum !== actual) fail('DEPENDENCY_ARCHIVE_CHECKSUM_MISMATCH')
    const sizeText = text(124, 12).trim(), size = parseInt(sizeText || '0', 8)
    if (!/^[0-7]*$/.test(sizeText) || !Number.isSafeInteger(size) || size < 0 || size > MAX_EXPANDED_BYTES) fail('DEPENDENCY_ARCHIVE_SIZE_INVALID')
    const type = text(156, 1), name = memberPath([text(345, 155), text(0, 100)].filter(Boolean).join('/').replace(/\/$/, ''))
    const folded = name.toLowerCase()
    if (paths.has(folded)) fail('DEPENDENCY_ARCHIVE_DUPLICATE_MEMBER')
    paths.add(folded); offset += 512
    if (offset + size > tar.length) fail('DEPENDENCY_ARCHIVE_TRUNCATED')
    if (type === '' || type === '0') members.set(name, tar.subarray(offset, offset + size))
    else if (type !== '5' || size !== 0) fail('DEPENDENCY_ARCHIVE_UNSUPPORTED_ENTRY_TYPE')
    offset += Math.ceil(size / 512) * 512
  }
  if (!members.size) fail('DEPENDENCY_ARCHIVE_EMPTY')
  return members
}

export function verifyDependencyArchive(node, resources) {
  if (!node.source.archivePath) return { status: 'STRUCTURAL_LOCK_AND_VENDORED_BYTES_ONLY', upstreamProvenance: 'NOT_VERIFIED' }
  const archive = resources.get(node.source.archivePath)
  if (!archive) fail('DEPENDENCY_ARCHIVE_NOT_IN_RESOURCE_CLOSURE')
  if (!node.source.sha256 && !node.source.integrity) fail('DEPENDENCY_ARCHIVE_INTEGRITY_REQUIRED')
  if (node.source.sha256 && sha256(archive) !== node.source.sha256) fail('DEPENDENCY_ARCHIVE_SHA256_MISMATCH')
  if (node.source.integrity) {
    const match = /^sha(256|384|512)-([A-Za-z0-9+/=]+)$/.exec(node.source.integrity)
    if (!match || crypto.createHash(`sha${match[1]}`).update(archive).digest('base64') !== match[2]) fail('DEPENDENCY_ARCHIVE_SRI_MISMATCH')
  }
  const members = readMembers(archive)
  for (const entry of node.inventory) {
    const member = members.get(memberPath(entry.archiveMember)), vendored = resources.get(entry.path)
    if (!member || !vendored || !member.equals(vendored)) fail(`DEPENDENCY_ARCHIVE_VENDOR_CORRESPONDENCE_MISMATCH:${entry.path}`)
  }
  return { status: 'ARCHIVE_BYTES_AND_VENDORED_MEMBERS_VERIFIED', archiveSha256: sha256(archive), archivePath: node.source.archivePath, mappedMembers: node.inventory.length, upstreamProvenance: 'NOT_VERIFIED' }
}
