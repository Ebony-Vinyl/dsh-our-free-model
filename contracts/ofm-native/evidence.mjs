import fs from 'node:fs'
import { canonical, digest, inside, requireValue, sha256, unique } from './common.mjs'
import { excludedIdentity } from './policy.mjs'

const SHA = /^[a-f0-9]{64}$/
const unresolved = /^(?:TO_|TODO|TBD|UNKNOWN|UNSPECIFIED|DYNAMIC|latest$|main$|n\/a$)|[<>*]/i
const fields = ['provider', 'region', 'authMethod', 'accountType', 'model', 'operation', 'capability', 'endpoint', 'entrypoint']
const requiredRecord = ['caseId', 'taskId', 'requirementId', 'sourcePackage', 'sourceVersion', 'sourceSha256', 'scopeSha256', 'candidateDigest', 'capabilityMatrixDigest', 'provider', 'region', 'authMethod', 'accountFingerprint', 'model', 'operation', 'capability', 'entrypoint', 'environmentId', 'referenceVersion', 'referenceBinarySha256', 'realUpstream', 'mocked', 'a1', 'ofm', 'a2', 'oracle', 'status', 'recordedAt', 'evidence', 'freshnessPolicyId']
const optionalRecord = ['reasonCode', 'metrics', 'applicabilityEvidence']

export function evaluateOracle(oracle, actual) {
  if (oracle.kind === 'exact-json') return canonical(oracle.expected) === canonical(actual)
  if (oracle.kind === 'numeric-range') {
    requireValue(Number.isFinite(oracle.expected?.min) && Number.isFinite(oracle.expected?.max) && oracle.expected.min <= oracle.expected.max, 'invalid numeric oracle bounds')
    return Number.isFinite(actual) && actual >= oracle.expected.min && actual <= oracle.expected.max
  }
  throw new Error(`ORACLE_NOT_IMPLEMENTED: ${oracle.kind}`)
}

export function concrete(value, label) {
  requireValue(typeof value === 'string' && value.trim() === value && value.length > 0 && !unresolved.test(value), `${label} must be a concrete frozen identity`)
  return value
}

export function generateCases(matrix) {
  requireValue(matrix?.schemaVersion === 1 && matrix.status === 'FROZEN', 'capability matrix is not frozen')
  concrete(matrix.packageId, 'packageId'); concrete(matrix.taskId, 'taskId')
  const source = matrix.source
  concrete(source?.package, 'source.package'); concrete(source?.version, 'source.version')
  requireValue(/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(source.version), 'source.version must be an exact version')
  requireValue(SHA.test(source.sha256), 'source archive digest is required')
  requireValue(/^[a-f0-9]{40}$/.test(source.commit), 'exact source commit is required')
  requireValue(Number.isSafeInteger(matrix.freshness?.maxAgeMs) && matrix.freshness.maxAgeMs > 0, 'evidence freshness is required')
  requireValue(Number.isSafeInteger(matrix.freshness?.abaWindowMs) && matrix.freshness.abaWindowMs > 0 && matrix.freshness.abaWindowMs <= 900000, 'A/B/A window must be at most 15 minutes')
  concrete(matrix.freshness.id, 'freshness.id')
  requireValue(Array.isArray(matrix.cases) && matrix.cases.length > 0, 'empty capability cases')
  const matrixDigest = digest(matrix)
  const cases = matrix.cases.map(row => {
    for (const field of fields) concrete(row[field], field)
    requireValue(excludedIdentity(row.provider) === null, 'excluded provider in capability matrix')
    requireValue(/^(?:chat|responses|messages|embedding|rerank|decision|image|video|audio|action|tool)(?:\.(?:create|get|watch|cancel|result))?$/.test(row.operation), 'unknown operation kind')
    concrete(row.platform?.os, 'platform.os'); concrete(row.platform?.arch, 'platform.arch')
    concrete(row.oracle?.kind, 'oracle.kind')
    requireValue(Object.hasOwn(row.oracle, 'expected') && row.oracle.expected !== null, 'empty expected oracle')
    // An unimplemented oracle cannot turn a hand-written passed=true into acceptance.
    evaluateOracle(row.oracle, row.oracle.expected)
    concrete(row.requirementId, 'requirementId')
    const identity = [source.package, source.version, row.provider, row.region, row.authMethod, row.accountType, row.model, row.operation, row.capability, row.endpoint, row.platform.os, row.platform.arch, row.entrypoint]
    return {
      caseId: identity.map(encodeURIComponent).join('/'), taskId: matrix.taskId, packageId: matrix.packageId,
      sourcePackage: source.package, sourceVersion: source.version, sourceSha256: source.sha256,
      capabilityMatrixDigest: matrixDigest, requirementId: row.requirementId,
      ...Object.fromEntries(fields.map(field => [field, row[field]])), platform: row.platform,
      oracle: row.oracle, freshness: matrix.freshness,
    }
  })
  unique(cases.map(row => row.caseId), 'expected case identities')
  return cases
}

function date(value, label) {
  requireValue(typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) && Number.isFinite(Date.parse(value)), `invalid ${label}`)
  return Date.parse(value)
}

export function validateEvidenceRecord(record, expected, candidate, evidenceRoot, { now = Date.now() } = {}) {
  requireValue(record && typeof record === 'object' && !Array.isArray(record), 'evidence must be an object')
  for (const key of requiredRecord) requireValue(Object.hasOwn(record, key), `missing evidence field: ${key}`)
  for (const key of Object.keys(record)) requireValue(requiredRecord.includes(key) || optionalRecord.includes(key), `unknown evidence field: ${key}`)
  for (const key of ['sourceSha256', 'scopeSha256', 'candidateDigest', 'capabilityMatrixDigest', 'referenceBinarySha256']) requireValue(SHA.test(record[key]), `invalid evidence digest: ${key}`)
  for (const key of ['caseId', 'taskId', 'requirementId', 'sourcePackage', 'sourceVersion', 'sourceSha256', 'capabilityMatrixDigest', 'provider', 'region', 'authMethod', 'model', 'operation', 'capability', 'entrypoint']) requireValue(record[key] === expected[key], `evidence identity mismatch: ${key}`)
  requireValue(record.candidateDigest === candidate.candidateDigest && record.scopeSha256 === candidate.scopeSha256, 'evidence belongs to another candidate/scope')
  requireValue(record.referenceVersion === candidate.referenceVersion && record.referenceBinarySha256 === candidate.referenceBinarySha256, 'reference baseline changed')
  concrete(record.environmentId, 'environmentId'); concrete(record.accountFingerprint, 'accountFingerprint')
  requireValue(record.freshnessPolicyId === expected.freshness.id, 'freshness policy mismatch')
  requireValue(typeof record.realUpstream === 'boolean' && typeof record.mocked === 'boolean', 'evidence origin flags must be booleans')
  const recorded = date(record.recordedAt, 'recordedAt')
  requireValue(recorded <= now + 1000 && now - recorded <= expected.freshness.maxAgeMs, 'stale or future evidence')
  const spans = ['a1', 'ofm', 'a2'].map(key => {
    const leg = record[key]
    requireValue(leg && typeof leg === 'object' && !Array.isArray(leg), `missing A/B/A leg ${key}`)
    requireValue(Object.keys(leg).sort().join(',') === 'finishedAt,startedAt,status,traceId', `invalid A/B/A fields ${key}`)
    concrete(leg.traceId, `${key}.traceId`)
    const start = date(leg.startedAt, `${key}.startedAt`), end = date(leg.finishedAt, `${key}.finishedAt`)
    requireValue(start <= end && end <= recorded, `invalid A/B/A time order ${key}`)
    return { start, end, traceId: leg.traceId }
  })
  unique(spans.map(row => row.traceId), 'A/B/A traces')
  requireValue(spans[0].end <= spans[1].start && spans[1].end <= spans[2].start && spans[2].end - spans[0].start <= expected.freshness.abaWindowMs, 'A/B/A is out of order or outside its window')
  requireValue(now - spans[0].start <= expected.freshness.maxAgeMs, 'A/B/A execution itself is stale')
  requireValue(record.oracle && record.oracle.kind === expected.oracle.kind && canonical(record.oracle.expected) === canonical(expected.oracle.expected), 'oracle differs from frozen expectation')
  requireValue(Object.hasOwn(record.oracle, 'actual') && record.oracle.actual !== null && typeof record.oracle.passed === 'boolean', 'empty actual oracle')
  requireValue(Array.isArray(record.evidence) && record.evidence.length > 0, 'missing evidence files')
  unique(record.evidence.map(row => row.path), 'evidence paths')
  for (const item of record.evidence) {
    requireValue(Object.keys(item).sort().join(',') === 'path,sha256' && SHA.test(item.sha256), 'invalid evidence attachment')
    const file = inside(evidenceRoot, item.path)
    requireValue(fs.statSync(file).isFile() && fs.statSync(file).size > 0, 'empty/non-file evidence')
    requireValue(sha256(fs.readFileSync(file)) === item.sha256, `evidence digest mismatch: ${item.path}`)
  }
  // N/A needs an applicability specification, not a free-form after-the-fact waiver.
  requireValue(record.status === 'PASS', `required evidence is ${record.status}`)
  requireValue(record.realUpstream === true && record.mocked === false, 'fixture evidence cannot satisfy real acceptance')
  for (const key of ['a1', 'ofm', 'a2']) requireValue(record[key].status === 'PASS', `unsuccessful A/B/A leg ${key}`)
  requireValue(record.oracle.passed === true, 'oracle failed')
  requireValue(evaluateOracle(expected.oracle, record.oracle.actual), 'computed oracle failed')
  return true
}

export function checkEvidenceSet(expected, records, candidate, evidenceRoot, options) {
  requireValue(Array.isArray(expected) && expected.length > 0, 'empty expected evidence set')
  requireValue(Array.isArray(records), 'evidence set must be an array')
  unique(expected.map(row => row.caseId), 'expected case identities')
  unique(records.map(row => row.caseId), 'evidence case identities')
  const byCase = new Map(records.map(row => [row.caseId, row]))
  const expectedIds = new Set(expected.map(row => row.caseId))
  for (const row of records) requireValue(expectedIds.has(row.caseId), `unexpected evidence: ${row.caseId}`)
  const results = expected.map(row => {
    const record = byCase.get(row.caseId)
    if (!record) return { caseId: row.caseId, status: 'NOT_RUN', reason: 'MISSING_REQUIRED_EVIDENCE' }
    try {
      validateEvidenceRecord(record, row, candidate, evidenceRoot, options)
      return { caseId: row.caseId, status: 'PASS' }
    } catch (error) { return { caseId: row.caseId, status: 'FAIL', reason: error.message } }
  })
  return { passed: results.every(row => row.status === 'PASS'), results }
}
