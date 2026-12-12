import { HfError, repoId, hfUrl, HF_ORIGINS, README_BYTES } from './hf.mjs'

const text = (value, max = 160) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max) : null
const strings = (value, max = 60) => [...new Set((Array.isArray(value) ? value : typeof value === 'string' ? [value] : []).filter(v => typeof v === 'string').map(v => text(v, 100)).filter(Boolean))].slice(0, max)
const number = value => Number.isFinite(value) && value >= 0 ? value : null
const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null
const invalid = () => { throw new HfError('HF_INVALID_INPUT', 400) }
export function licenseInfo(value, tags = []) {
  const candidates = strings(value, 10)
  const values = candidates.length ? candidates : strings(tags).filter(t => t.startsWith('license:')).map(t => t.slice(8))
  const declared = values.length === 1 ? values[0].toLowerCase() : values.length ? values.join(', ').toLowerCase() : 'unknown'
  const commercialOk = /(?:^|[- ,])nc(?:$|[- ,])|non[- ]?commercial/.test(declared) ? false
    : /^(?:apache-2\.0|mit|bsd(?:-[234]-clause)?|cc0(?:-1\.0)?|cc-by(?:-[234]\.0)?)$/.test(declared) ? true : null
  return { license: declared, commercialOk }
}
export function normalizeModel(row) {
  if (!row || typeof row !== 'object') throw new HfError('HF_RESPONSE_INVALID')
  const id = repoId(row.id ?? row.modelId), [author, name] = id.split('/'), tags = strings(row.tags)
  const license = licenseInfo(row.cardData?.license, tags)
  const safetensors = row.safetensors && typeof row.safetensors === 'object' ? { total: number(row.safetensors.total), parameters: Object.fromEntries(Object.entries(row.safetensors.parameters ?? {}).filter(([key, n]) => /^[A-Z0-9_]{1,20}$/.test(key) && number(n) !== null).slice(0, 24)) } : null
  return { id, author: text(row.author) ?? author, name, downloads: number(row.downloads), likes: number(row.likes), trendingScore: number(row.trendingScore),
    pipelineTag: text(row.pipeline_tag, 100), library: text(row.library_name, 100), tags, ...license,
    gated: [true, false, 'auto', 'manual'].includes(row.gated) ? row.gated : null,
    lastModified: date(row.lastModified), createdAt: date(row.createdAt), usedStorage: number(row.usedStorage), ...(safetensors ? { safetensors } : {}) }
}
export function quantOf(name) {
  const quant = name.match(/(?:^|[.\/_-])((?:IQ\d(?:_[A-Z0-9]+)*|Q[2-8]_(?:K(?:_[SML])?|[01])|BF16|FP?16|FP?32))(?=[.\/_-]|$)/i)?.[1]
  return quant?.toUpperCase().replace(/^FP/, 'F') ?? null
}
export function filePath(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 400 || /[\\:\u0000-\u001f\u007f%?#]/.test(value)
    || value.startsWith('/') || value.split('/').some(segment => !segment || segment === '.' || segment === '..' || segment.endsWith('.') || segment.endsWith(' ') || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(segment))) invalid()
  return value
}
export function normalizeFiles(rows) {
  if (!Array.isArray(rows) || rows.length > 1000) throw new HfError('HF_RESPONSE_INVALID')
  const result = rows.map(row => {
    const name = filePath(row.path), leaf = name.split('/').at(-1), isLfs = !!row.lfs
    const size = Number.isSafeInteger(row.lfs?.size ?? row.size) && (row.lfs?.size ?? row.size) >= 0 ? row.lfs?.size ?? row.size : null
    const sha256 = isLfs && /^[a-f0-9]{64}$/.test(row.lfs?.oid) ? row.lfs.oid : null
    const kind = /mmproj/i.test(leaf) ? 'mmproj' : /\.(gguf|safetensors|bin|pt|pth|onnx)$/i.test(leaf) ? 'weights'
      : /^(?:readme|license|notice)(?:\.|$)/i.test(leaf) ? 'readme' : /\.(json|ya?ml|toml|txt|model)$/i.test(leaf) ? 'config' : 'other'
    return { path: name, size, sha256, type: row.type === 'directory' ? 'directory' : row.type === 'file' ? 'file' : 'unknown', isLfs, quant: quantOf(name), kind }
  })
  if (new Set(result.map(row => row.path.toLowerCase())).size !== result.length) throw new HfError('HF_RESPONSE_INVALID')
  if (Buffer.byteLength(JSON.stringify(result)) > 220 * 1024) throw new HfError('HF_RESPONSE_TOO_LARGE')
  return result
}
export function normalizeDetail(raw, { readme = '', truncated = false } = {}) {
  if (!/^[a-f0-9]{40}$/.test(raw?.sha)) throw new HfError('HF_RESPONSE_INVALID')
  const card = raw.cardData ?? {}
  const markdown = Buffer.from(typeof readme === 'string' ? readme : '').subarray(0, README_BYTES).toString('utf8').slice(0, 12000)
  return { ...normalizeModel(raw), revision: raw.sha, disabled: raw.disabled === true,
    cardData: { license: strings(card.license, 10), language: strings(card.language, 30), datasets: strings(card.datasets, 30), base_model: strings(card.base_model, 30) },
    readme: markdown, readmeTruncated: truncated || markdown.length < readme.length }
}
export function facets(rows) {
  const count = values => { const counts = new Map(); for (const value of values.flat().filter(Boolean)) counts.set(value, (counts.get(value) ?? 0) + 1); return [...counts].map(([id, count]) => ({ id, count })).sort((a, b) => b.count - a.count || a.id.localeCompare(b.id)).slice(0, 100) }
  return { tasks: count(rows.map(row => row.pipelineTag)), libraries: count(rows.map(row => row.library)), licenses: count(rows.map(row => row.license)), tags: count(rows.map(row => row.tags)) }
}
export const MARKET_REDIRECT_HOSTS = Object.freeze(['hf-mirror.com', 'huggingface.co', 'cdn-lfs.hf.co', 'cdn-lfs-us-1.hf.co', 'cdn-lfs-eu-1.hf.co', 'cdn-lfs.hf-mirror.com', 'cdn-lfs-cn-1.hf-mirror.com', 'cdn-lfs-cn-2.hf-mirror.com', 'cdn-lfs-cn-3.hf-mirror.com', 'us.aws.cdn.hf.co', 'cas-bridge.xethub.hf.co', 'transfer.xethub.hf.co'])
export function downloadPlan(model, tree, { fileNames, quant } = {}) {
  repoId(model.id)
  if (!/^[a-f0-9]{40}$/.test(model.revision) || model.disabled) invalid()
  if (fileNames !== undefined && (!Array.isArray(fileNames) || !fileNames.length || fileNames.length > 128 || new Set(fileNames).size !== fileNames.length || fileNames.some(name => !tree.some(row => row.path === name)))) invalid()
  if (quant !== undefined && (typeof quant !== 'string' || quantOf(`model-${quant}.gguf`) !== quant.toUpperCase())) invalid()
  let selected = tree.filter(row => row.type === 'file' && (fileNames ? fileNames.includes(row.path) : row.kind === 'weights' && (!quant || row.quant === quant.toUpperCase())))
  if (!selected.length || fileNames && selected.length !== fileNames.length) invalid()
  const shards = new Set(selected.map(row => row.path.replace(/-\d{5}-of-\d{5}(?=\.gguf$)/i, '-SHARD')))
  for (const row of tree) if (/-\d{5}-of-\d{5}\.gguf$/i.test(row.path) && shards.has(row.path.replace(/-\d{5}-of-\d{5}(?=\.gguf$)/i, '-SHARD')) && !selected.includes(row)) selected.push(row)
  for (const row of selected) {
    const split = row.path.match(/-(\d{5})-of-(\d{5})\.gguf$/i)
    if (split && selected.filter(file => file.path.replace(/-\d{5}-of-\d{5}(?=\.gguf$)/i, '-SHARD') === row.path.replace(/-\d{5}-of-\d{5}(?=\.gguf$)/i, '-SHARD')).length !== Number(split[2])) invalid()
  }
  const weightsSelected = selected.some(row => row.kind === 'weights' && /\.gguf$/i.test(row.path)), warnings = ['MARKET_UNTRUSTED', 'LICENSE_NOT_VERIFIED']
  if (!fileNames && !quant) warnings.push('SELECTION_REQUIRED')
  const projectors = tree.filter(row => row.type === 'file' && row.kind === 'mmproj')
  if (weightsSelected && !selected.some(row => row.kind === 'mmproj')) {
    if (projectors.length === 1) selected.push(projectors[0])
    else if (projectors.length > 1) warnings.push('PROJECTOR_SELECTION_REQUIRED')
  }
  if (selected.length > 128) invalid()
  selected = selected.sort((a, b) => a.path.localeCompare(b.path))
  if (selected.some(row => /-\d{5}-of-\d{5}\.gguf$/i.test(row.path))) warnings.push('SHARD_LAYOUT_REQUIRES_EXTRA_DISK')
  let totalBytes = 0
  const files = selected.map(row => {
    if (row.size === null || row.size <= 0 || row.isLfs && !row.sha256) invalid()
    totalBytes += row.size; if (!Number.isSafeInteger(totalBytes)) invalid()
    if (!row.isLfs) warnings.push('UPSTREAM_SHA256_UNAVAILABLE')
    const urls = HF_ORIGINS.map(origin => hfUrl(`${origin}/${model.id}/resolve/${model.revision}/${filePath(row.path).split('/').map(encodeURIComponent).join('/')}`).href)
    return { name: row.path, size: row.size, sha256: row.sha256, isLfs: row.isLfs, quant: row.quant, kind: row.kind, urls, redirectHosts: [...MARKET_REDIRECT_HOSTS] }
  })
  if (model.commercialOk !== true) warnings.push(model.commercialOk === false ? 'NONCOMMERCIAL_LICENSE' : 'UNKNOWN_COMMERCIAL_PERMISSION')
  if (model.gated !== false) warnings.push('GATED_ACCESS_MAY_REQUIRE_TOKEN')
  return { id: model.id, revision: model.revision, files, totalBytes, warnings: [...new Set(warnings)], license: model.license, commercialOk: model.commercialOk, gated: model.gated }
}
