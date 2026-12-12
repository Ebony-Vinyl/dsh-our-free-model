import fs from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { canonical, inside, requireValue } from './common.mjs'

function object(value) {
  requireValue(value && typeof value === 'object' && !Array.isArray(value), 'SOURCE_SNAPSHOT_OBJECT_REQUIRED')
  return value
}

function grouped(rows, key) {
  requireValue(Array.isArray(rows), 'SOURCE_SNAPSHOT_ROWS_REQUIRED')
  const groups = new Map()
  for (const row of rows) {
    object(row)
    const identity = key(row)
    requireValue(typeof identity === 'string' && identity !== '', 'SOURCE_SNAPSHOT_IDENTITY_REQUIRED')
    if (!groups.has(identity)) groups.set(identity, [])
    groups.get(identity).push(row)
  }
  return new Map([...groups].map(([identity, values]) => [identity, values.map(canonical).sort()]))
}

function entries(kind, data) {
  object(data)
  if (kind === 'registry') return grouped(data.plugins, row => row.package)
  if (kind === 'discovery') return grouped(data.plugins, row => typeof row.repo === 'string' && typeof row.package === 'string' ? `${row.repo}::${row.package}` : '')
  if (kind === 'partners') return grouped(data.partners, row => row.id)
  if (kind === 'models') return new Map(Object.entries(data))
  if (kind === 'stats') {
    // Counts change without changing capabilities. Preserve discovery of newly
    // observed package/server identities; do not treat popularity as behavior.
    return new Map(['plugins', 'servers'].flatMap(section => Object.keys(object(data[section])).map(id => [`${section}:${id}`, { identity: id }])))
  }
  throw new Error(`UNSUPPORTED_SNAPSHOT_KIND: ${kind}`)
}

export function snapshotDifference(kind, before, after) {
  const original = entries(kind, before), current = entries(kind, after)
  return {
    added: [...current.keys()].filter(key => !original.has(key)).sort(),
    removed: [...original.keys()].filter(key => !current.has(key)).sort(),
    changed: [...current.keys()].filter(key => original.has(key) && canonical(original.get(key)) !== canonical(current.get(key))).sort(),
    ...(kind === 'stats' ? { metricChanges: 'observational-only; counts excluded from capability identity comparison' } : {}),
  }
}

const referenceFiles = {
  registry: 'upstream-registry.json', discovery: 'upstream-tagged-dist.json.gz',
  models: 'upstream-models-dev.json.gz', partners: 'upstream-partners.json', stats: 'upstream-stats.json',
}

export function compareSnapshotWithPlan(plan, kind, data) {
  const filename = referenceFiles[kind]
  requireValue(filename, `NO_PLANNED_SNAPSHOT_BASELINE: ${kind}`)
  const bytes = fs.readFileSync(inside(plan.root, `references/${filename}`))
  const original = JSON.parse(filename.endsWith('.gz') ? gunzipSync(bytes, { maxOutputLength: 64 * 1024 * 1024 }) : bytes)
  return snapshotDifference(kind, original, data)
}
