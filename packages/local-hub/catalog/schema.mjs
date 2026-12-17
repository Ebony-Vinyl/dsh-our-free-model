import { isRecord, assertKeys, assertId, fail, validateModelEntry as validateCoreModel, validateEvidence } from '../contracts.mjs'
import { resourcePath } from '../../../src/plugin-platform/sources/security.mjs'

export const MODEL_HOSTS = Object.freeze(['huggingface.co', 'hf-mirror.com', 'modelscope.cn'])
export const REDIRECT_HOSTS = Object.freeze(['cdn-lfs.huggingface.co', 'cdn-lfs.hf.co', 'cdn-lfs-us-1.hf.co', 'cdn-lfs-eu-1.hf.co',
  'cas-bridge.xethub.hf.co', 'us.aws.cdn.hf.co', 'cdn-lfs.hf-mirror.com', 'cdn-lfs-us-1.hf-mirror.com', 'cdn-lfs-eu-1.hf-mirror.com',
  'cdn-lfs-cn-1.hf-mirror.com', 'cdn-lfs-cn-2.hf-mirror.com', 'cdn-lfs-cn-3.hf-mirror.com',
  'cdn-lfs.huggingface.co', 'modelscope.cn', 'www.modelscope.cn', 'cdn.modelscope.cn',
  'release-assets.githubusercontent.com', 'objects.githubusercontent.com'])
const text = (value, max = 500) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f]/.test(value)
export const normalizeEngineId = value => ['llama.cpp', 'llama-cpp', 'llamacpp'].includes(value) ? 'llamacpp' : value
export function validatePublicUrl(value, { hosts = [...MODEL_HOSTS, 'github.com'], signedQuery = false } = {}) {
  let url
  try { url = new URL(value) } catch { fail('LH_INVALID_INPUT') }
  if (!text(value, signedQuery ? 8000 : 1600) || url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || (!signedQuery && url.search)
    || !hosts.includes(url.hostname) || /%(?:2f|5c|00|2e)/i.test(url.pathname) || url.pathname.split('/').includes('..')) fail('LH_INVALID_INPUT')
  return url
}
export function validateLicense(value) {
  assertKeys(value, ['code', 'weights', 'commercialOk', 'noticesUrl', 'weightsLicenseUrl', 'weightsLicenseSha256'])
  if (!text(value.code, 100) || !text(value.weights, 100) || ![true, false, null].includes(value.commercialOk)) fail('LH_INVALID_INPUT')
  validatePublicUrl(value.noticesUrl)
  if (value.commercialOk === true && /^(unknown|none|n\/a|unverified)$/i.test(value.weights)) fail('LH_INVALID_INPUT')
  if (value.commercialOk === true && /(?:non[- ]?commercial|(?:^|[-/])nc(?:$|[-/])|cc-by-nc)/i.test(value.weights)) fail('LH_INVALID_INPUT')
  if (value.weightsLicenseUrl !== undefined) validatePublicUrl(value.weightsLicenseUrl)
  if (value.weightsLicenseSha256 !== undefined && !/^[a-f0-9]{64}$/.test(value.weightsLicenseSha256)) fail('LH_INVALID_INPUT')
  return value
}
export function validateCatalogFile(file) {
  assertKeys(file, ['name', 'size', 'sha256', 'urls', 'url', 'redirectHosts', 'role'])
  if (!text(file.name, 180) || /[\/:]/.test(file.name)) fail('LH_INVALID_INPUT')
  try { resourcePath(file.name) } catch { fail('LH_INVALID_INPUT') }
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || !/^[a-f0-9]{64}$/.test(file.sha256)) fail('LH_INVALID_INPUT')
  const urls = file.urls ?? file.url
  if (!Array.isArray(urls) || !urls.length || urls.length > 12) fail('LH_INVALID_INPUT')
  if (file.urls && file.url && JSON.stringify(file.urls) !== JSON.stringify(file.url)) fail('LH_INVALID_INPUT')
  for (const value of urls) validatePublicUrl(value)
  if (file.role === 'projector' && !/\.gguf$/i.test(file.name)) fail('LH_INVALID_INPUT')
  if (file.redirectHosts !== undefined && (!Array.isArray(file.redirectHosts) || file.redirectHosts.some(host => !REDIRECT_HOSTS.includes(host)))) fail('LH_INVALID_INPUT')
  if (file.role !== undefined && !['weights', 'projector', 'engine', 'runtime', 'auxiliary'].includes(file.role)) fail('LH_INVALID_INPUT')
  return { ...structuredClone(file), urls: [...urls] }
}
const extras = ['displayName', 'kind', 'modelKind', 'bindings', 'source', 'version', 'release', 'experimental', 'platforms', 'backends', 'metadataStatus', 'reviewed']
export function validateModelEntry(value) {
  if (!isRecord(value)) fail('LH_INVALID_INPUT')
  if (value.kind !== 'model') fail('LH_INVALID_INPUT')
  if (!['llm', 'vlm', 'embedding', 'rerank', 'image', 'video', 'tts', 'asr'].includes(value.modelKind)) fail('LH_INVALID_INPUT')
  const core = Object.fromEntries(Object.entries(value).filter(([key]) => !extras.includes(key)))
  core.files = value.files?.map(file => {
    const valid = validateCatalogFile(file)
    return { name: valid.name, size: valid.size, sha256: valid.sha256, url: valid.urls }
  })
  validateLicense(core.license)
  core.license = { code: core.license.code, weights: core.license.weights, commercialOk: core.license.commercialOk }
  validateCoreModel(core)
  validateCommon(value)
  if (value.activeParams !== undefined && value.activeParams > value.params) fail('LH_INVALID_INPUT')
  if (value.mmproj !== undefined && !value.files.some(file => file.name === value.mmproj)) fail('LH_INVALID_INPUT')
  if (value.bindings !== undefined) {
    if (!Array.isArray(value.bindings) || value.bindings.length > 16) fail('LH_INVALID_INPUT')
    for (const binding of value.bindings) {
      assertKeys(binding, ['engineId', 'component', 'params']); assertId(binding.engineId); assertId(binding.component)
      if (!isRecord(binding.params) || Object.keys(binding.params).length > 32) fail('LH_INVALID_INPUT')
      for (const [key, param] of Object.entries(binding.params)) {
        assertId(key)
        if (!(param === null || typeof param === 'boolean' || (typeof param === 'number' && Number.isFinite(param)) || text(param, 180))) fail('LH_INVALID_INPUT')
        if (typeof param === 'string' && (/^[a-z]:|^\/|[\\\u0000-\u001f]/i.test(param) || param.split('/').includes('..'))) fail('LH_INVALID_INPUT')
      }
    }
  }
  return { ...structuredClone(value), files: value.files.map(validateCatalogFile), ...(value.bindings ? {
    bindings: value.bindings.map(binding => ({ ...structuredClone(binding), engineId: normalizeEngineId(binding.engineId) })),
  } : {}) }
}
function validateCommon(value) {
  if (value.experimental !== true && value.experimental !== false) fail('LH_INVALID_INPUT')
  if (!text(value.displayName, 150) || !text(value.version, 100) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value.version) || value.version.includes('..')
    || !Array.isArray(value.platforms) || !Array.isArray(value.backends)) fail('LH_INVALID_INPUT')
  for (const platform of value.platforms) if (!['win32', 'linux', 'darwin'].includes(platform)) fail('LH_INVALID_INPUT')
  for (const backend of value.backends) if (!['cpu', 'cuda', 'vulkan', 'metal', 'sycl', 'rocm', 'openvino'].includes(backend)) fail('LH_INVALID_INPUT')
  if (!isRecord(value.source)) fail('LH_INVALID_INPUT')
  assertKeys(value.source, ['repo', 'revision', 'url'])
  if (!text(value.source.repo, 200) || !/^[a-f0-9]{40}$/.test(value.source.revision)) fail('LH_INVALID_INPUT')
  validatePublicUrl(value.source.url)
  if (!['SOURCE', 'published-hash'].includes(value.metadataStatus)) fail('LH_INVALID_INPUT')
  if (value.reviewed !== undefined && typeof value.reviewed !== 'boolean') fail('LH_INVALID_INPUT')
  const names = value.files.map(file => file.name.toLowerCase())
  if (new Set(names).size !== names.length) fail('LH_INVALID_INPUT')
  if (value.release !== undefined && (!text(value.release, 100) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value.release) || value.release.includes('..') || /^(latest|main|master)$/i.test(value.release))) fail('LH_INVALID_INPUT')
}
export function validateEngineEntry(value) {
  assertKeys(value, ['id', 'kind', 'displayName', 'family', 'version', 'release', 'source', 'files', 'executables', 'platforms', 'arch', 'backends', 'license', 'capabilities', 'tiers', 'experimental', 'metadataStatus', 'evidence', 'reviewed'])
  assertId(value.id)
  if (value.kind !== 'engine' || !text(value.family) || !['x64', 'arm64'].includes(value.arch) || !Array.isArray(value.files) || !value.files.length) fail('LH_INVALID_INPUT')
  validateLicense(value.license); validateCommon(value)
  for (const field of ['capabilities', 'tiers']) if (!Array.isArray(value[field]) || value[field].some(id => { try { assertId(id); return false } catch { return true } })) fail('LH_INVALID_INPUT')
  if (value.evidence) validateEvidence(value.evidence)
  if (value.executables !== undefined) {
    if (!Array.isArray(value.executables) || value.executables.length > 128) fail('LH_INVALID_INPUT')
    for (const executable of value.executables) {
      assertKeys(executable, ['path', 'sha256', 'size', 'reviewed', 'evidence'])
      try { resourcePath(executable.path) } catch { fail('LH_INVALID_INPUT') }
      if (!Number.isSafeInteger(executable.size) || executable.size <= 0 || !/^[a-f0-9]{64}$/.test(executable.sha256)) fail('LH_INVALID_INPUT')
      if (executable.reviewed !== true && executable.reviewed !== false) fail('LH_INVALID_INPUT')
      if (executable.evidence !== undefined) {
        if (!text(executable.evidence, 300)) fail('LH_INVALID_INPUT')
        try { resourcePath(executable.evidence) } catch { fail('LH_INVALID_INPUT') }
      }
    }
    if (new Set(value.executables.map(row => row.path.toLowerCase())).size !== value.executables.length) fail('LH_INVALID_INPUT')
  }
  return { ...structuredClone(value), family: normalizeEngineId(value.family), files: value.files.map(validateCatalogFile) }
}
export function validateDocument(document) {
  assertKeys(document, ['schemaVersion', 'generatedAt', 'models', 'engines'])
  if (document.schemaVersion !== 1 || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(document.generatedAt) || !Number.isFinite(Date.parse(document.generatedAt))
    || !Array.isArray(document.models) || !Array.isArray(document.engines) || document.models.length + document.engines.length > 1000) fail('LH_INVALID_INPUT')
  const models = document.models.map(validateModelEntry), engines = document.engines.map(validateEngineEntry)
  if (new Set([...models, ...engines].map(row => row.id)).size !== models.length + engines.length) fail('LH_DUPLICATE_ID')
  const files = new Map()
  for (const entry of [...models, ...engines]) for (const file of entry.files) {
    if (files.has(file.sha256) && files.get(file.sha256) !== file.size) fail('LH_INVALID_INPUT')
    files.set(file.sha256, file.size)
  }
  return { ...document, models, engines }
}
