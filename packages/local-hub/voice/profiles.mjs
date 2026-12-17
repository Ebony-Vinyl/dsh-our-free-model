import { isPreviousEngine, normalizeEacId } from '../../../src/eac-compat.js'
import path from 'node:path'
import * as fs from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { boundary, plain, protectDirectory, writeAtomic, managerLock, removeOwned } from '../../../src/plugin-platform/helpers/filesystem.mjs'
import { aborted, assertKeys, date, digest, fail, id, isDigest, language, number, text } from './validation.mjs'
import { validateParameters, validateStyle } from './emotion.mjs'
import { readWav } from './wav.mjs'

const PROFILE_KEYS = ['schema', 'id', 'revision', 'name', 'kind', 'languages', 'bindings', 'references', 'consent', 'tags', 'emotionPresets', 'storage', 'verification']
export function validateConsent(value, { clone = false, cloud = false } = {}) {
  assertKeys(value, ['basis', 'recordId', 'acceptedAt', 'evidenceSha256', 'purpose', 'allowsCloud', 'allowRedistribution', 'revokedAt'])
  if (!['stock-license', 'synthetic', 'self', 'explicit-subject', 'test-public-domain'].includes(value.basis) || !['personal-assistant', 'product-narration', 'evaluation-only'].includes(value.purpose)) fail('LH_INVALID_INPUT')
  text(value.recordId, 100); date(value.acceptedAt)
  if (typeof value.allowsCloud !== 'boolean' || typeof value.allowRedistribution !== 'boolean' || !(value.revokedAt === null || typeof value.revokedAt === 'string')) fail('LH_INVALID_INPUT')
  if (value.revokedAt !== null) { date(value.revokedAt); fail('LH_FORBIDDEN', 403) }
  if (value.evidenceSha256 !== null && !isDigest(value.evidenceSha256)) fail('LH_INVALID_INPUT')
  if (clone && (!isDigest(value.evidenceSha256) || !['self', 'explicit-subject', 'synthetic', 'test-public-domain'].includes(value.basis))) fail('LH_FORBIDDEN', 403)
  if (clone && ['synthetic', 'test-public-domain'].includes(value.basis) && value.purpose !== 'evaluation-only') fail('LH_FORBIDDEN', 403)
  if (cloud && !value.allowsCloud) fail('LH_FORBIDDEN', 403)
  return structuredClone(value)
}
export function validateReference(value) {
  assertKeys(value, ['id', 'file', 'sha256', 'originalSha256', 'transcript', 'transcriptSha256', 'transcriptSource', 'language', 'sampleRate', 'channels', 'durationMs', 'rights', 'provenance', 'quality', 'recipe', 'warnings'])
  id(value.id)
  if (!isDigest(value.sha256) || !isDigest(value.originalSha256) || value.file !== `references/${value.sha256}.wav` || !isDigest(value.transcriptSha256) || digest(text(value.transcript, 4000, true)) !== value.transcriptSha256) fail('LH_INVALID_INPUT')
  language(value.language); number(value.sampleRate, 16000, 96000); number(value.durationMs, 1000, 30000)
  if (value.transcript !== text(value.transcript, 4000, true)) fail('LH_INVALID_INPUT')
  if (value.channels !== 1 || !['self-consented', 'licensed-consented', 'synthetic', 'public-domain-test'].includes(value.rights) || !['user', 'missing', 'local-asr-draft'].includes(value.transcriptSource)) fail('LH_INVALID_INPUT')
  text(value.provenance, 2000, true); text(value.recipe, 200)
  assertKeys(value.quality, ['score', 'clippingFraction', 'speechFraction', 'snrDb', 'reviewed'])
  if (value.quality.score !== null) number(value.quality.score, 0, 100)
  number(value.quality.clippingFraction, 0, 1)
  if (value.quality.speechFraction !== null) number(value.quality.speechFraction, 0, 1)
  if (value.quality.snrDb !== null) number(value.quality.snrDb, -100, 100)
  if (typeof value.quality.reviewed !== 'boolean' || !Array.isArray(value.warnings) || value.warnings.length > 20 || value.warnings.some(v => !/^[a-z_]{1,64}$/.test(v))) fail('LH_INVALID_INPUT')
  return structuredClone(value)
}
export function validateProfile(value, { allowRevoked = false } = {}) {
  assertKeys(value, PROFILE_KEYS)
  if (value.schema !== 'ofm.voice-profile/1' || !Number.isSafeInteger(value.revision) || value.revision < 1 || !['stock', 'designed', 'clone'].includes(value.kind)) fail('LH_INVALID_INPUT')
  id(value.id); text(value.name, 80)
  if (!Array.isArray(value.languages) || !value.languages.length || value.languages.length > 20 || new Set(value.languages).size !== value.languages.length) fail('LH_INVALID_INPUT')
  value.languages.forEach(language)
  if (!Array.isArray(value.bindings) || value.bindings.length > 32 || !Array.isArray(value.references) || value.references.length > 8) fail('LH_INVALID_INPUT')
  value.references.forEach(validateReference)
  if (new Set(value.references.map(r => r.id)).size !== value.references.length) fail('LH_INVALID_INPUT')
  for (const binding of value.bindings) {
    assertKeys(binding, ['engineId', 'modelId', 'modelDigest', 'voiceId', 'referenceId', 'parameters', 'capabilities'])
    text(binding.modelId, 160); text(binding.voiceId, 160)
    if (binding.modelDigest !== null && !isDigest(binding.modelDigest)) fail('LH_INVALID_INPUT')
    validateParameters(binding.engineId, binding.parameters)
    if (!Array.isArray(binding.capabilities) || new Set(binding.capabilities).size !== binding.capabilities.length || binding.capabilities.some(c => !['tts', 'asr', 'streamAudio', 'streamText', 'clone', 'design', 'emotion', 'wordTimestamps'].includes(c))) fail('LH_INVALID_INPUT')
    if (binding.referenceId != null && !value.references.some(r => r.id === binding.referenceId)) fail('LH_INVALID_INPUT')
  }
  const consent = allowRevoked && value.consent?.revokedAt ? { ...value.consent, revokedAt: null } : value.consent
  validateConsent(consent, { clone: value.kind === 'clone' })
  if (allowRevoked && value.consent.revokedAt) date(value.consent.revokedAt)
  if (!Array.isArray(value.tags) || value.tags.length > 32 || new Set(value.tags).size !== value.tags.length) fail('LH_INVALID_INPUT')
  value.tags.forEach(t => text(t, 40))
  assertKeys(value.emotionPresets, Object.keys(value.emotionPresets ?? {}))
  if (Object.keys(value.emotionPresets).length > 32) fail('LH_INVALID_INPUT')
  for (const [name, preset] of Object.entries(value.emotionPresets)) { id(name); validateStyle(preset) }
  assertKeys(value.storage, ['localOnly', 'encrypted', 'retentionDays', 'watermark'])
  if (value.storage.localOnly !== true || value.storage.encrypted !== false || !['engine-required', 'metadata-only', 'none'].includes(value.storage.watermark)) fail('LH_INVALID_INPUT')
  if (value.storage.retentionDays !== null) { number(value.storage.retentionDays, 1, 3650); if (!Number.isInteger(value.storage.retentionDays)) fail('LH_INVALID_INPUT') }
  assertKeys(value.verification, ['implementation', 'realRun', 'evidenceId'])
  if (!['SOURCE', 'BUILT', 'TESTED', 'INTEGRATED'].includes(value.verification.implementation) || value.verification.realRun !== 'UNVERIFIED' || value.verification.evidenceId !== null) fail('LH_INVALID_INPUT')
  return structuredClone(value)
}
export function assertCanClone(profile, { engineId, cloud = false, cloudAuthorized = false } = {}) {
  validateProfile(profile)
  if (profile.kind !== 'clone') fail('LH_INVALID_INPUT')
  validateConsent(profile.consent, { clone: true, cloud })
  if (cloud && !cloudAuthorized) fail('LH_FORBIDDEN', 403)
  const binding = profile.bindings.find(b => b.engineId === engineId && b.capabilities.includes('clone'))
  const reference = profile.references.find(r => r.id === binding?.referenceId)
  if (!binding || !reference || !reference.quality.reviewed || !reference.transcript || reference.durationMs < 3000 || reference.durationMs > 10000) fail('LH_NOT_READY', 409)
  return { binding, reference }
}

export function createProfileStore({ dataDir, signal: shutdown, onInvalidate = () => {}, protect = protectDirectory }) {
  let root, unlock, initializing, closed = false, queue = Promise.resolve()
  const initialize = async () => {
    if (closed) fail('LH_CLOSED', 503)
    if (!initializing) initializing = (async () => {
      await plain(dataDir, { directory: true })
      root = await protect(path.join(dataDir, 'voices')); unlock = await managerLock(root)
      return root
    })()
    return initializing
  }
  const serial = fn => { const current = queue.then(fn); queue = current.catch(() => {}); return current }
  async function directory(profileId, create = false) {
    await initialize(); id(profileId)
    const dir = path.join(root, profileId)
    if (create) await fs.mkdir(dir, { mode: 0o700 }).catch(e => { if (e.code !== 'EEXIST') throw e })
    if (!await plain(dir, { directory: true, missing: !create })) fail('LH_NOT_FOUND', 404)
    return dir
  }
  async function get(profileId) {
    const dir = await directory(profileId)
    const file = await boundary(dir, 'profile.json'), stat = await plain(file, { missing: true })
    if (!stat) fail('LH_NOT_FOUND', 404)
    if (stat.size > 256 * 1024) fail('LH_STORAGE_UNSAFE', 500)
    let profile
    try { profile = JSON.parse(await fs.readFile(file, 'utf8')) } catch (error) { fail(error.code === 'ENOENT' ? 'LH_NOT_FOUND' : 'LH_STORAGE_FAILED', error.code === 'ENOENT' ? 404 : 500) }
    // Preserve the stored revision and consent. The next normal save persists the new ids.
    if (Array.isArray(profile?.bindings)) for (const binding of profile.bindings) {
      if (!isPreviousEngine(binding?.engineId)) continue
      binding.engineId = 'eac-hosted'
      binding.modelId = normalizeEacId(binding.modelId)
    }
    return validateProfile(profile, { allowRevoked: true })
  }
  async function checkReferences(profile, dir) {
    for (const reference of profile.references) {
      const file = await boundary(dir, reference.file), stat = await plain(file)
      if (stat.size > 6 * 1024 * 1024) fail('LH_STORAGE_UNSAFE', 500)
      const bytes = await fs.readFile(file)
      if (digest(bytes) !== reference.sha256) fail('LH_STORAGE_UNSAFE', 500)
      const wav = readWav(bytes, { maxSeconds: 30 })
      if (wav.sampleRate !== reference.sampleRate || wav.channels !== 1 || wav.durationMs !== reference.durationMs) fail('LH_STORAGE_UNSAFE', 500)
    }
  }
  return {
    get,
    async list() {
      await initialize()
      const entries = await fs.readdir(root, { withFileTypes: true })
      const ids = entries.filter(e => e.isDirectory() && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(e.name)).map(e => e.name)
      if (ids.length > 500) fail('LH_STORAGE_UNSAFE', 500)
      return Promise.all(ids.map(get))
    },
    put(profile, { expectedRevision = null, signal } = {}) { return serial(async () => {
      const valid = validateProfile(profile), dir = await directory(valid.id, true)
      let prior
      if (await plain(path.join(dir, 'profile.json'), { missing: true })) prior = await get(valid.id)
      if ((prior?.revision ?? null) !== expectedRevision || valid.revision !== (prior?.revision ?? 0) + 1 || prior?.consent.revokedAt) fail('LH_INVALID_TRANSITION', 409)
      await checkReferences(valid, dir); aborted(signal); aborted(shutdown)
      await writeAtomic(dir, 'profile.json', valid)
      if (prior) onInvalidate(valid.id)
      return valid
    }) },
    addReference(profileId, reference, wav, { expectedRevision, signal } = {}) { return serial(async () => {
      validateReference(reference)
      const profile = await get(profileId), dir = await directory(profileId)
      validateConsent(profile.consent, { clone: profile.kind === 'clone' })
      if (profile.revision !== expectedRevision || profile.references.some(r => r.id === reference.id) || profile.references.length >= 8 || digest(wav) !== reference.sha256) fail('LH_INVALID_TRANSITION', 409)
      const file = await boundary(dir, reference.file, { createParents: true })
      const temp = await boundary(dir, `references/${randomUUID()}.wav`)
      let promoted = false
      try {
        await fs.writeFile(temp, wav, { flag: 'wx', mode: 0o600 }); aborted(signal); aborted(shutdown)
        if (!await plain(file, { missing: true })) { await fs.rename(temp, file); promoted = true }
        profile.references.push(reference); profile.revision++
        await checkReferences(profile, dir); aborted(signal); aborted(shutdown)
        await writeAtomic(dir, 'profile.json', validateProfile(profile)); onInvalidate(profileId)
        return profile
      } catch (error) {
        if (promoted) await fs.unlink(file).catch(() => {})
        throw error
      } finally { await fs.unlink(temp).catch(() => {}) }
    }) },
    async readReference(profileId, referenceId) {
      const profile = await get(profileId)
      validateConsent(profile.consent, { clone: profile.kind === 'clone' })
      const reference = profile.references.find(r => r.id === referenceId)
      if (!reference) fail('LH_NOT_FOUND', 404)
      const dir = await directory(profileId)
      await checkReferences({ references: [reference] }, dir)
      return fs.readFile(await boundary(dir, reference.file))
    },
    revoke(profileId, { signal, at = new Date().toISOString() } = {}) { return serial(async () => {
      const profile = await get(profileId), dir = await directory(profileId)
      date(at); aborted(signal)
      onInvalidate(profileId)
      profile.consent.revokedAt = at; profile.revision++
      profile.references = []; profile.bindings = profile.bindings.map(binding => ({ ...binding, referenceId: null }))
      await writeAtomic(dir, 'profile.json', profile)
      for (const name of ['references', 'derived']) await removeOwned(dir, path.join(dir, name))
      // Tombstone retains audit metadata and hashes; recordings and latents are deleted.
      return profile
    }) },
    remove(profileId, { signal } = {}) { return serial(async () => {
      const dir = await directory(profileId); aborted(signal)
      onInvalidate(profileId); await removeOwned(root, dir)
      return { id: profileId, deleted: true }
    }) },
    async close() {
      if (closed) return
      closed = true; await queue
      if (initializing) await initializing.catch(() => {})
      await unlock?.()
    },
  }
}



