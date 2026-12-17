import { createHash, createPublicKey, verify } from 'node:crypto'
import { fail } from './errors.mjs'

export const OFFICIAL_REPOSITORY = 'https://github.com/yetone/magpie-releases'
export const LATEST_URL = 'https://api.github.com/repos/yetone/magpie-releases/releases/latest'
export const SIGNATURE_SCHEME = 'magpie-release-ed25519-v1'

/**
 * The pinned upstream release-signing public key (#1168).
 *
 * This is exactly the key Magpie itself embeds (`signingKey` in
 * `yetone/magpie` `internal/update/signed.go`, pinned studied revision
 * `3bf298e70a5949c146d18a8f595ed89f5601b68f`): base64 of the raw 32-byte
 * Ed25519 public half, carried here as SPKI DER base64. It signs
 * `magpie release <version>\n || SHA256SUMS` with the `UPDATE_SIGNING_KEY`
 * secret held only by `yetone/magpie-releases` CI. Verified independently
 * against the live `v0.1.6123` release: the published `SHA256SUMS.sig`
 * verifies under this key, and a tampered message does not.
 *
 * Pinning it is what lets the download manager reach VERIFIED and the enable
 * path run at all; with no anchor injected, every enable failed closed with
 * MAGPIE_SIGNATURE_TRUST_MISSING. Only the public half ships -- whoever holds
 * the signing secret remains upstream release CI.
 */
export const PINNED_MAGPIE_RELEASE_PUBLIC_KEY_SPKI = 'MCowBQYDK2VwAyEA3XuYQEohIRDF+zxGQry1iXGZ1cfKYFX3vsST6GSSbYQ='
export const MAGPIE_RELEASE_KEY_ID = 'yetone-magpie-releases-signing'
export const MAGPIE_RELEASE_KEY_SOURCE = 'yetone/magpie internal/update/signed.go signingKey (studied revision 3bf298e70a5949c146d18a8f595ed89f5601b68f); upstream magpie-releases UPDATE_SIGNING_KEY public half'
export const SOURCE_NOTICE = Object.freeze({ name: 'Magpie', author: 'yetone', repository: OFFICIAL_REPOSITORY, sourceRepository: 'https://github.com/yetone/magpie', license: 'MIT', licenseVerification: 'Pinned source license; downloaded official release dependency notices are not independently inventoried.' })
const SHA = /^[a-f0-9]{64}$/, TAG = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/
const osName = { win32: 'windows', linux: 'linux', darwin: 'darwin' }, archName = { x64: 'amd64', arm64: 'arm64' }
export const digest = value => createHash('sha256').update(value).digest('hex')
export const slotId = plan => digest(JSON.stringify([plan.releaseId, plan.tag, plan.platform, plan.asset.id, plan.asset.sha256, plan.asset.size]))
export function assetName(platform) {
  const [os, arch, extra] = String(platform).split('-')
  if (!osName[os] || !archName[arch] || extra) fail('MAGPIE_PLATFORM_UNAVAILABLE')
  return `magpie-cli-${osName[os]}-${archName[arch]}${os === 'win32' ? '.exe' : ''}`
}
function officialUrl(value) {
  let url
  try { url = new URL(value) } catch { fail('MAGPIE_SOURCE_INVALID') }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) fail('MAGPIE_SOURCE_INVALID')
  return url
}
export function assertRequestUrl(value, { kind, initial, redirects = 0 } = {}) {
  const url = officialUrl(value)
  if (kind === 'metadata') { if (url.href !== LATEST_URL) fail('MAGPIE_SOURCE_DENIED'); return url.href }
  const locked = officialUrl(initial)
  if (locked.origin !== 'https://github.com' || !/^\/yetone\/magpie-releases\/releases\/download\/v\d+\.\d+\.\d+\/[A-Za-z0-9._-]+$/.test(locked.pathname) || locked.search) fail('MAGPIE_SOURCE_DENIED')
  if (url.href === locked.href) return url.href
  if (redirects < 1 || !['release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(url.hostname) || !url.pathname.startsWith('/github-production-release-asset/')) fail('MAGPIE_REDIRECT_DENIED')
  return url.href
}
function asset(row, tag, name, maxBytes) {
  if (!row || !Number.isSafeInteger(row.id) || row.id < 1 || row.name !== name || !Number.isSafeInteger(row.size) || row.size < 1 || row.size > maxBytes || !/^sha256:[a-f0-9]{64}$/.test(row.digest ?? '')) fail('MAGPIE_ASSET_INVALID')
  const url = `${OFFICIAL_REPOSITORY}/releases/download/${tag}/${name}`
  if (row.browser_download_url !== url) fail('MAGPIE_SOURCE_DENIED')
  return { id: row.id, name, size: row.size, sha256: row.digest.slice(7), url }
}
export function lockRelease(metadata, { platform = `${process.platform}-${process.arch}`, maxBytes = 256 * 1024 * 1024, capturedAt = new Date().toISOString(), metadataSha256 } = {}) {
  if (!metadata || !TAG.test(metadata.tag_name ?? '') || metadata.draft !== false || metadata.prerelease !== false || !Number.isSafeInteger(metadata.id) || metadata.id < 1 || !Array.isArray(metadata.assets) || metadata.assets.length > 128) fail('MAGPIE_RELEASE_INVALID')
  const names = new Set(), ids = new Set()
  for (const row of metadata.assets) {
    if (!row || typeof row.name !== 'string' || row.name.length > 512 || !Number.isSafeInteger(row.id) || row.id < 1) fail('MAGPIE_ASSET_INVALID')
    if (names.has(row.name) || ids.has(row.id)) fail('MAGPIE_ASSET_AMBIGUOUS')
    names.add(row.name); ids.add(row.id)
  }
  const select = name => metadata.assets.find(row => row.name === name)
  const name = assetName(platform), selected = select(name)
  if (!selected) fail('MAGPIE_PLATFORM_UNAVAILABLE')
  const plan = { format: 'ofm-magpie-plan/1', repository: OFFICIAL_REPOSITORY, selectedBy: LATEST_URL, releaseId: metadata.id, tag: metadata.tag_name, platform, capturedAt, metadataSha256: metadataSha256 ?? digest(JSON.stringify(metadata)), asset: asset(selected, metadata.tag_name, name, maxBytes), checksum: select('SHA256SUMS') ? asset(select('SHA256SUMS'), metadata.tag_name, 'SHA256SUMS', 1024 * 1024) : null, signature: select('SHA256SUMS.sig') ? asset(select('SHA256SUMS.sig'), metadata.tag_name, 'SHA256SUMS.sig', 4096) : null, source: { ...SOURCE_NOTICE } }
  plan.planId = slotId(plan)
  return plan
}
export function validatePlan(plan, maxBytes = 256 * 1024 * 1024) {
  if (plan?.format !== 'ofm-magpie-plan/1' || plan.repository !== OFFICIAL_REPOSITORY || plan.selectedBy !== LATEST_URL || !SHA.test(plan.metadataSha256 ?? '') || !TAG.test(plan.tag ?? '') || !Number.isSafeInteger(plan.releaseId) || plan.releaseId < 1 || typeof plan.capturedAt !== 'string') fail('MAGPIE_PLAN_INVALID')
  for (const [row, name, bound] of [[plan.asset, assetName(plan.platform), maxBytes], [plan.checksum, 'SHA256SUMS', 1024 * 1024], [plan.signature, 'SHA256SUMS.sig', 4096]]) {
    if (row === null && name !== assetName(plan.platform)) continue
    asset({ ...row, digest: `sha256:${row?.sha256}`, browser_download_url: row?.url }, plan.tag, name, bound)
  }
  if (plan.planId !== slotId(plan)) fail('MAGPIE_PLAN_INVALID')
  return plan
}
export function compileTrustedKeys(keys = []) {
  if (!Array.isArray(keys) || keys.length > 16) fail('MAGPIE_TRUST_INVALID')
  const seen = new Set()
  return keys.map(row => {
    if (!row || typeof row.id !== 'string' || !/^[A-Za-z0-9._-]{1,96}$/.test(row.id) || seen.has(row.id) || typeof row.source !== 'string' || !row.source || row.source.length > 2048) fail('MAGPIE_TRUST_INVALID')
    seen.add(row.id)
    let key
    try { key = createPublicKey(row.publicKey) } catch { fail('MAGPIE_TRUST_INVALID') }
    if (key.asymmetricKeyType !== 'ed25519') fail('MAGPIE_TRUST_INVALID')
    return { id: row.id, key, source: row.source, fingerprint: digest(key.export({ format: 'der', type: 'spki' })) }
  })
}
export function verifyReleaseSignature(plan, sums, signature, trustedKeys) {
  if (sums && (!Buffer.isBuffer(sums) || sums.length !== plan.checksum?.size || digest(sums) !== plan.checksum.sha256)) fail('MAGPIE_CHECKSUM_MISMATCH')
  if (signature && (!Buffer.isBuffer(signature) || signature.length !== plan.signature?.size || digest(signature) !== plan.signature.sha256)) fail('MAGPIE_CHECKSUM_MISMATCH')
  if (!sums) return { state: 'NOT_READY', reason: 'MAGPIE_SIGNATURE_MISSING', scheme: SIGNATURE_SCHEME }
  const lines = sums.toString('utf8').split('\n'), entries = new Map()
  for (const line of lines) {
    if (!line.trim()) continue
    const match = /^([a-fA-F0-9]{64})[ \t]+\*?([A-Za-z0-9._-]+)\r?$/.exec(line)
    if (!match || entries.has(match[2])) fail('MAGPIE_CHECKSUM_INVALID')
    entries.set(match[2], match[1].toLowerCase())
  }
  if (entries.get(plan.asset.name) !== plan.asset.sha256) fail('MAGPIE_CHECKSUM_MISMATCH')
  if (!signature) return { state: 'NOT_READY', reason: 'MAGPIE_SIGNATURE_MISSING', scheme: SIGNATURE_SCHEME }
  const encoded = signature.toString('utf8').trim()
  if (!/^[A-Za-z0-9+/]{86}==$/.test(encoded)) fail('MAGPIE_SIGNATURE_INVALID')
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length !== 64 || bytes.toString('base64') !== encoded) fail('MAGPIE_SIGNATURE_INVALID')
  if (!trustedKeys.length) return { state: 'NOT_READY', reason: 'MAGPIE_SIGNATURE_TRUST_MISSING', scheme: SIGNATURE_SCHEME }
  const message = Buffer.concat([Buffer.from(`magpie release ${plan.tag.slice(1)}\n`, 'utf8'), sums])
  const matched = trustedKeys.find(key => verify(null, message, key.key, bytes))
  if (!matched) fail('MAGPIE_SIGNATURE_INVALID')
  return { state: 'VERIFIED', scheme: SIGNATURE_SCHEME, keyId: matched.id, keyFingerprint: matched.fingerprint, keySource: matched.source }
}
