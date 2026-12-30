/**
 * Proves the speed panel cannot be poisoned by tokens it never saw.
 *
 * Measured live (scripts/probes/decode-window.mjs): one call reported 422 output
 * tokens of which 291 were reasoning, and not a single reasoning frame arrived —
 * those tokens were produced during the 5.2 s before the first observed frame,
 * so dividing them by the 1.2 s the answer took published 349 tok/s for a 108
 * tok/s answer. A worse recorded sample divided 63 tokens by a 1 ms window and
 * published 63 000 tok/s; averaged over 26 calls that one point dragged the
 * whole card to 2 493 while the lane was doing ~40. The gateway is not at fault:
 * a raw-read probe (batch-delivery.mjs) shows 64 frames spread over 5.6 s.
 *
 * Run: node scripts/speed-stat-test.mjs
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const { dayKey, decodeWindow, migrateStats, pruneDays, recordTurn, recordUsage, JsonStore, STATS_INITIAL } = await import('../src/store.js')
const { windowTokens } = await import('../src/stream.js')
const { buildStats } = await import('../index.js')
const { createRuntimeStores } = await import('../src/core.js')

let failures = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` — got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`}`)
}

// Each import order must start in a fresh module graph. In the HTTP-first
// order the storage module used to read an uninitialized export from HTTP.
for (const [first, second] of [['store', 'http'], ['http', 'store']]) {
  const imports = [first, second].map(name =>
    `await import(${JSON.stringify(new URL(`../src/${name}.js`, import.meta.url).href)})`).join('\n')
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', imports], { encoding: 'utf8' })
  check(`a fresh process imports ${first}.js before ${second}.js`,
    child.status === 0 ? 'loaded' : child.error?.message ?? (child.stderr.trim() || child.signal), 'loaded')
}

/** The smallest thing recordUsage needs: a get/edit pair over a plain object. */
const store = value => ({
  value,
  get() { return this.value },
  edit(mutate) { this.value = mutate(structuredClone(this.value)); return this.value },
})

check('unstreamed reasoning leaves the numerator', windowTokens({ outputTokens: 422, reasoningTokens: 291 }, false), 131)
check('streamed reasoning stays in it', windowTokens({ outputTokens: 135, reasoningTokens: 23 }, true), 135)
check('a model that reports no reasoning is unaffected', windowTokens({ outputTokens: 50 }, false), 50)
check('no usage is no tokens', windowTokens(undefined, false), 0)

check('131 tokens in 1.2 s is a real 108 tok/s', decodeWindow(1209, 131, true), { measurable: true, decodeMs: 1209, tps: 108 })
check('a 1 ms window is not a measurement', decodeWindow(1, 3, true), { measurable: false, decodeMs: 0, tps: null })
check('561 tok/s is coalesced frames, not speed', decodeWindow(358, 201, true), { measurable: false, decodeMs: 0, tps: null })
check('a failed call has no rate', decodeWindow(0, 0, false), { measurable: false, decodeMs: 0, tps: null })
check('no numerator, no rate', decodeWindow(4000, 0, true), { measurable: false, decodeMs: 0, tps: null })

const call = over => ({ at: 1, model: 'mimo-v2.6-flash-free', input: 100, output: 100, reasoning: 0, cacheRead: 0, effort: 'balanced', ...over })
const stats = store(structuredClone(STATS_INITIAL))
for (const record of [
  call({ ok: true, output: 146, decodeTokens: 146, ttftMs: 1649, decodeMs: 2704 }),
  call({ ok: true, output: 51, decodeTokens: 51, ttftMs: 4431, decodeMs: 1750 }),
  call({ ok: true, output: 63, decodeTokens: 3, ttftMs: 2977, decodeMs: 1 }),
  call({ ok: false, output: 0, decodeTokens: 0, ttftMs: 10732, decodeMs: 0 }),
]) recordUsage(stats, record)

const row = Object.values(stats.get().days)[0].models['mimo-v2.6-flash-free']
check('unmeasurable windows add to neither sum', [row.decodeMs, row.decodeTokens], [4454, 197])
check('the failed call is not a first-frame sample', [row.ttftMs, row.ttftSamples], [9057, 3])

const named = buildStats(stats.get(), [{ id: 'mimo-v2.6-flash-free', name: 'Mimo' }]).models[0]
check('the reported rate is token-weighted', named.tps, 44)
check('an unweighted mean of the same calls would read', Math.round((54 + 29 + 3000) / 3), 1028)
check('mean first frame covers successes only', named.avgTtftMs, 3019)
check('every call still counts', [named.calls, named.failed], [4, 1])
check('physical failures are lifetime accounting', stats.get().failedRequests, 1)

const recoveredStats = store(structuredClone(STATS_INITIAL))
recordUsage(recoveredStats, call({ ok: false, recoveryId: 'turn-1', attempt: 0, recoveryScheduled: true, output: 0, decodeTokens: 0, decodeMs: 0 }))
recordUsage(recoveredStats, call({ ok: true, recoveryId: 'turn-1', attempt: 1, recoveryAttempt: true, recovered: true, output: 80, decodeTokens: 80, decodeMs: 1000 }))
recordTurn(recoveredStats, { at: 1, model: 'mimo-v2.6-flash-free', ok: true, recovered: true, attempts: 2 })
const recovered = buildStats(recoveredStats.get(), [{ id: 'mimo-v2.6-flash-free', name: 'Mimo' }])
check('a recovered turn keeps both accounting layers', [recovered.requests, recovered.requestFailures, recovered.turns, recovered.failedTurns, recovered.recoveredTurns], [2, 1, 1, 0, 1])
check('the model row exposes turn accounting separately', [recovered.models[0].calls, recovered.models[0].failed, recovered.models[0].turns, recovered.models[0].failedTurns, recovered.models[0].recoveredTurns], [2, 1, 1, 0, 1])
check('a logical row does not fall back to physical attempts', [recovered.models[0].turns, recovered.models[0].failedTurns], [1, 0])

const exactNoTurn = store(structuredClone(STATS_INITIAL))
recordUsage(exactNoTurn, call({ ok: true }))
const noTurnStats = buildStats(exactNoTurn.get(), [{ id: 'mimo-v2.6-flash-free', name: 'Mimo' }])
check('a new physical call without a final turn is not counted as a turn', [noTurnStats.turns, noTurnStats.failedTurns, noTurnStats.logicalEstimated], [0, 0, false])

const retainedWindow = store(structuredClone(STATS_INITIAL))
recordUsage(retainedWindow, call({ at: Date.UTC(2025, 0, 1), output: 10, ok: true }))
recordTurn(retainedWindow, { at: Date.UTC(2025, 0, 1), model: 'mimo-v2.6-flash-free', ok: true })
recordUsage(retainedWindow, call({ at: Date.UTC(2026, 0, 1), output: 5, ok: true }))
recordTurn(retainedWindow, { at: Date.UTC(2026, 0, 1), model: 'mimo-v2.6-flash-free', ok: true })
retainedWindow.value = pruneDays(retainedWindow.get(), 1)
const retainedSummary = buildStats(retainedWindow.get(), [{ id: 'mimo-v2.6-flash-free', name: 'Mimo' }])
check('model totals remain lifetime when the speed window is pruned', [retainedSummary.days.length, retainedSummary.requests, retainedSummary.turns, retainedSummary.models[0].calls, retainedSummary.models[0].output], [1, 2, 2, 2, 15])

// A day bucket the plugin cannot read must not take the loader down with it.
// `migrateStats` runs while the stores are being opened, so a throw there fails
// the plugin's whole load on every start — with the damaged file left in place,
// so the next start fails identically. `buildStats` reads the same file for the
// panel, where one bad day used to blank every chart, history included.
const damagedDays = {
  '2026-09-29': null,
  '2026-09-30': 'not a bucket',
  '2026-10-01': [1, 2],
  '2026-10-02': { total: 42, models: { broken: null, 'mimo-v2.6-flash-free': { input: 10, output: 5, reasoning: 0, cacheRead: 0, calls: 1, failed: 0 } } },
}
// Reported rather than thrown: the failure being guarded against is the call
// aborting, so a crashing suite would prove it less clearly than three FAILs.
const survives = (run, fallback) => { try { return run() } catch { return fallback } }
const repaired = survives(() => migrateStats({ version: 2, days: damagedDays, models: {}, samples: [] }), { days: {} })
check('an unreadable day bucket is dropped, the readable one survives', Object.keys(repaired.days), ['2026-10-02'])
check('the surviving day keeps its counters and loses only the broken row',
  [repaired.days['2026-10-02']?.total, Object.keys(repaired.days['2026-10-02']?.models ?? {}), repaired.days['2026-10-02']?.models['mimo-v2.6-flash-free']?.calls],
  [42, ['mimo-v2.6-flash-free'], 1])
const damagedPanel = survives(() => buildStats({ ...structuredClone(STATS_INITIAL), days: damagedDays }, []), { days: [], grand: {} })
check('the panel draws the days it can read and nothing else',
  [damagedPanel.days.length, damagedPanel.days[0]?.day, damagedPanel.grand.output], [1, '2026-10-02', 5])
const partialPanel = buildStats({ ...structuredClone(STATS_INITIAL), days: { '2026-10-02': { total: 0, models: { 'glm-5.3-flash-free': { calls: 2 } } } } }, [])
check('a row that lost its token fields is not NaN', [partialPanel.models[0].input, partialPanel.models[0].calls], [0, 2])

const poisoned = store({ ...structuredClone(STATS_INITIAL), days: { [dayKey(1)]: 'not a bucket' } })
recordUsage(poisoned, call({ ok: true, output: 7 }))
const repairedDay = poisoned.get().days[dayKey(1)]
check('a call onto an unreadable bucket starts its counters at zero',
  [repairedDay.total, repairedDay.models['mimo-v2.6-flash-free'].calls, repairedDay.models['mimo-v2.6-flash-free'].output], [107, 1, 7])

const partialDay = store({ ...structuredClone(STATS_INITIAL), days: {
  [dayKey(1)]: { total: 'bad', models: { 'mimo-v2.6-flash-free': { input: Infinity, output: 2, calls: 1, failed: 'bad' } } },
} })
recordUsage(partialDay, call({ ok: true, output: 7 }))
const partialBucket = partialDay.get().days[dayKey(1)]
const updatedModel = partialBucket.models['mimo-v2.6-flash-free']
check('writing a partial day keeps valid counts and replaces invalid counters',
  [partialBucket.total, updatedModel.input, updatedModel.output, updatedModel.calls, updatedModel.failed], [107, 100, 9, 2, 0])
check('every updated daily counter stays numeric when serialized',
  Object.values(JSON.parse(JSON.stringify(updatedModel))).every(Number.isFinite), true)

const silent = store(structuredClone(STATS_INITIAL))
recordUsage(silent, call({ model: 'space-bunny-free', ok: true, output: 63, decodeTokens: 3, ttftMs: 2977, decodeMs: 1 }))
check('a model nobody timed shows no rate, not zero', buildStats(silent.get(), []).models[0].tps, null)

const legacy = {
  version: 1,
  requests: 3,
  days: { '2026-09-24': { total: 500, models: { 'space-bunny-free': {
    input: 100, output: 65, reasoning: 0, cacheRead: 0, calls: 2, failed: 1,
    ttftMs: 13709, decodeMs: 2, decodeTokens: 65,
  } } } },
  models: {},
  samples: [
    { at: 1, model: 'space-bunny-free', ok: true, input: 100, output: 63, ttftMs: 2977, tps: 63000 },
    { at: 2, model: 'space-bunny-free', ok: false, input: 0, output: 0, ttftMs: 10732, tps: 0 },
  ],
}
const migrated = migrateStats(legacy)
const legacyRow = migrated.days['2026-09-24'].models['space-bunny-free']
check('migration clears the poisoned speed totals', [legacyRow.decodeMs, legacyRow.decodeTokens, legacyRow.ttftMs, legacyRow.ttftSamples], [0, 0, 0, 0])
check('migration keeps what was really measured', [migrated.samples[0].ttftMs, migrated.samples[0].tps, migrated.samples[0].decodeMs], [2977, null, 0])
check('a failure is not promoted to a latency sample', [migrated.samples[1].ttftMs, migrated.samples[1].tps], [null, null])
check('token totals survive', [legacyRow.input, legacyRow.output, migrated.requests], [100, 65, 3])
check('migration is idempotent', migrateStats(migrated), migrated)

const v2 = { ...legacy, version: 2, logical: undefined }
const migratedV2 = migrateStats(v2)
check('v2 migration keeps already-correct speed totals',
  [migratedV2.days['2026-09-24'].models['space-bunny-free'].decodeMs, migratedV2.samples[0].tps], [2, 63000])
check('v2 migration baselines logical turns from physical history',
  [migratedV2.logical.turns, migratedV2.logical.failed, migratedV2.logical.recovered], [2, 1, 0])
check('legacy logical baseline is explicitly estimated', [migratedV2.logical.estimated, migratedV2.failedRequests, migratedV2.failedRequestsEstimated], [true, 1, true])
const mergedV2 = migrateStats({ ...v2, failedRequests: 0, logical: structuredClone(STATS_INITIAL.logical) })
check('migration ignores default-filled v3 counters on old files', [mergedV2.failedRequests, mergedV2.failedRequestsEstimated, mergedV2.logical.turns], [1, true, 2])
const migratedStore = store(migratedV2)
recordTurn(migratedStore, { at: 3, model: 'space-bunny-free', ok: true })
check('new exact turns preserve the historical estimate marker', migratedStore.get().logical.estimated, true)

const retained = store(structuredClone(STATS_INITIAL))
for (let index = 0; index < 405; index += 1) recordUsage(retained, call({ at: index + 1, ok: true }))
check('physical samples retain a bounded audit window', retained.get().samples.length, 400)

// ── why a failed call failed (issue #747) ────────────────────────────────────
const classified = store(structuredClone(STATS_INITIAL))
const sampleOf = record => { recordUsage(classified, call(record)); return classified.get().samples.at(-1) }
const failureKeys = sample => ['code', 'status', 'detail', 'upstreamCode'].filter(key => Object.hasOwn(sample, key))
const providerText = 'Private fixture context supplied by a provider'
const unlistedCode = 'UNLISTED_PROVIDER_REASON'
const refused = sampleOf({ ok: false, output: 0, failure: {
  code: 'REGION_BLOCKED', status: 403, message: providerText,
} })
check('a failed sample has a controlled classification and fixed detail',
  [refused.code, refused.status, refused.detail], ['REGION_BLOCKED', 403, 'The model is unavailable in this region.'])
check('different provider prose never changes the fixed description',
  sampleOf({ ok: false, failure: { code: 'REGION_BLOCKED', message: 'Another fixture response' } }).detail, refused.detail)
for (const code of [unlistedCode, 'constructor', 'bad code!', undefined]) {
  const sample = sampleOf({ ok: false, failure: { code, status: '403', message: providerText } })
  check('an unknown or missing code is classified as UNKNOWN, with no invalid status',
    [sample.code, sample.status, sample.detail], ['UNKNOWN', undefined, 'The request failed without a recognized classification.'])
}
check('a failure without a classification keeps the old shape', failureKeys(sampleOf({ ok: false })), [])
check('a status outside HTTP range is dropped', failureKeys(sampleOf({ ok: false, failure: { code: 'TRANSPORT', status: 0 } })), ['code', 'detail'])
check('a successful sample gains no failure fields, even when handed some',
  failureKeys(sampleOf({ ok: true, failure: { code: 'REGION_BLOCKED', status: 403, message: providerText }, upstreamCode: 'RATE_LIMIT' })), [])
const continued = sampleOf({ ok: false, failure: { code: 'STREAM_CUT', status: 429, message: providerText }, upstreamCode: 'RATE_LIMIT' })
check('the fixed terminal explanation and useful upstream classification coexist',
  [continued.code, continued.status, continued.detail, continued.upstreamCode],
  ['STREAM_CUT', 429, 'The stream ended before the answer was complete.', 'RATE_LIMIT'])
for (const upstreamCode of [unlistedCode, 'constructor', 'STREAM_CUT', 'UNKNOWN', undefined]) {
  check('an unlisted, repeated, or unknown upstream classification is omitted',
    Object.hasOwn(sampleOf({ ok: false, failure: { code: 'STREAM_CUT' }, upstreamCode }), 'upstreamCode'), false)
}
check('the stats payload retains a known upstream code',
  buildStats(classified.get(), []).samples.find(row => row.status === 429)?.upstreamCode, 'RATE_LIMIT')
check('the stats payload (the /stats route) serves the controlled classification',
  buildStats(classified.get(), []).samples.filter(row => row.status === 403).map(row => [row.code, row.detail]),
  [['REGION_BLOCKED', refused.detail]])
check('an older file migrates with the failure fields intact',
  migrateStats({ version: 2, samples: [{ at: 1, model: 'm', ok: false, code: 'REGION_BLOCKED', status: 403, detail: 'historical text' }] }).samples[0],
  { at: 1, model: 'm', ok: false, code: 'REGION_BLOCKED', status: 403, detail: 'historical text' })

const persistedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-stats-'))
const persistedPath = path.join(persistedDir, 'stats.json')
const historicalSamples = [
  { at: 1, model: 'm', ok: false },
  { at: 2, model: 'm', ok: false, code: 'HISTORICAL', status: 503, detail: 'historical text' },
]
fs.writeFileSync(persistedPath, JSON.stringify({ ...STATS_INITIAL, samples: historicalSamples }))
const persisted = new JsonStore(persistedPath, structuredClone(STATS_INITIAL))
recordUsage(persisted, call({ ok: false, failure: { code: unlistedCode, status: 503, message: providerText } }))
recordTurn(persisted, { at: 1, model: 'mimo-v2.6-flash-free', ok: false })
persisted.flush()
const reloaded = new JsonStore(persistedPath, structuredClone(STATS_INITIAL))
check('physical and logical counters survive reload', [reloaded.get().requests, reloaded.get().failedRequests, reloaded.get().logical.turns, reloaded.get().logical.failed], [1, 1, 1, 1])
check('old v3 rows round-trip as written, with or without optional failure fields',
  reloaded.get().samples.slice(0, 2), historicalSamples)
const newSample = reloaded.get().samples[2]
check('only the controlled classification, numeric status and fixed detail reach disk',
  [newSample.code, newSample.status, newSample.detail], ['UNKNOWN', 503, 'The request failed without a recognized classification.'])
const storedText = fs.readFileSync(persistedPath, 'utf8')
check('disk contains none of the newly supplied unlisted code or provider detail',
  [storedText.includes(unlistedCode), storedText.includes(providerText)], [false, false])
persisted.dispose()
reloaded.dispose()
fs.rmSync(persistedDir, { recursive: true, force: true })

const repairDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-stats-repair-'))
const repairFile = path.join(repairDir, 'stats.json')
const model = 'mimo-v2.6-flash-free'
const today = dayKey(1)
const accountRef = { packageId: 'fixture-pack', providerId: 'fixture-provider', accountId: 'fixture-account' }
const accountKey = JSON.stringify(accountRef)
const damagedStats = {
  ...structuredClone(STATS_INITIAL),
  requests: 10, failedRequests: 2,
  models: { [model]: { input: 200, output: 130, calls: 10, failed: 2 } },
  logical: { turns: 8, failed: 2, recovered: 1, models: { [model]: { turns: 8, failed: 2, recovered: 1 } } },
  days: {
    ...damagedDays,
    [today]: {
      total: 12, models: { [model]: { input: 'invalid', output: 2, calls: 1, failed: 1 } },
      accountModels: { [accountKey]: { accountRef, models: null }, corruptAccount: null },
    },
  },
  samples: historicalSamples,
}
const damagedBytes = JSON.stringify(damagedStats, null, 1) + '\r\n'
fs.writeFileSync(repairFile, damagedBytes)
let repairedStores
try {
  repairedStores = createRuntimeStores({ dataDir: repairDir, logger: { warn() {} } })
  const state = repairedStores.stats.get()
  const view = buildStats(state, [])
  check('a damaged v3 file loads with only its usable days', Object.keys(state.days).sort(), [today, '2026-10-02'].sort())
  check('discarding damaged days leaves exact lifetime attempts and turns intact',
    [view.requests, view.requestFailures, view.turns, view.failedTurns, view.recoveredTurns, view.grand.input, view.grand.output],
    [10, 2, 8, 2, 1, 200, 130])

  const copyFileSync = fs.copyFileSync
  fs.copyFileSync = (source, ...args) => {
    if (source === repairFile) throw Object.assign(new Error('fixture backup denied'), { code: 'EACCES' })
    return copyFileSync(source, ...args)
  }
  try {
    repairedStores.stats.flush()
    check('a failed backup leaves the original file in place, keeps the repaired view in memory and preserves the error code',
      [fs.readFileSync(repairFile, 'utf8') === damagedBytes, repairedStores.stats.writeFailed,
        repairedStores.stats.writeErrorCode, Object.keys(repairedStores.stats.get().days).length],
      [true, true, 'EACCES', 2])
  } finally {
    fs.copyFileSync = copyFileSync
  }

  recordUsage(repairedStores.stats, call({
    accountRef, ok: false, output: 0, failure: { code: 'STREAM_CUT', status: 429, message: providerText }, upstreamCode: 'RATE_LIMIT',
  }))
  repairedStores.stats.flush()
  check('a successful flush clears the preserved write error code', repairedStores.stats.writeErrorCode, undefined)
  const backups = () => fs.readdirSync(repairDir).filter(file => file.startsWith('stats.json.corrupt-'))
  check('repair backs up the complete original before replacing it',
    backups().map(file => fs.readFileSync(path.join(repairDir, file), 'utf8')), [damagedBytes])
  if (process.platform !== 'win32' && backups().length === 1) {
    check('the repair backup is private', fs.statSync(path.join(repairDir, backups()[0])).mode & 0o777, 0o600)
  }
  const repairedText = fs.readFileSync(repairFile, 'utf8')
  const onDisk = JSON.parse(repairedText)
  const accountRows = onDisk.days[today].accountModels
  check('new usage is written to a repaired account without corrupt neighbors',
    [Object.keys(accountRows), accountRows[accountKey].models[model].calls, accountRows[accountKey].models[model].failed],
    [[accountKey], 1, 1])
  check('the repair preserves historical failure samples and still classifies new failures',
    [onDisk.samples.slice(0, 2), onDisk.samples.at(-1).code, onDisk.samples.at(-1).status, onDisk.samples.at(-1).upstreamCode],
    [historicalSamples, 'STREAM_CUT', 429, 'RATE_LIMIT'])
  check('later calls accumulate on top of retained lifetime history',
    [onDisk.requests, onDisk.failedRequests, onDisk.models[model].output, onDisk.models[model].failed], [11, 3, 130, 3])
  createRuntimeStores({ dataDir: repairDir, logger: { warn() {} } }).dispose()
  check('a subsequent healthy boot keeps the repaired file and one backup',
    [fs.readFileSync(repairFile, 'utf8') === repairedText, backups().length], [true, 1])
} finally {
  repairedStores?.dispose()
  fs.rmSync(repairDir, { recursive: true, force: true })
}

// ── the file itself ──────────────────────────────────────────────────────────
// A half-written store file is the one failure the plugin used to answer by
// quietly starting over: `load()` swallowed the parse error, kept the defaults,
// and the first scheduled flush renamed them over the top of whatever was there —
// the forward key and the acknowledged announcements gone with nothing on disk to
// recover and nothing in the log to explain it.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-store-'))
const damaged = path.join(scratch, 'settings.json')
const original = '{"forwardKey":"ofm-was-here","probeIntervalMinutes":'
fs.writeFileSync(damaged, original)
const store2 = new JsonStore(damaged, { forwardKey: '', probeIntervalMinutes: 15 })
check('a file that will not parse falls back to the defaults', [store2.get().forwardKey, store2.get().probeIntervalMinutes], ['', 15])
store2.update({ forwardKey: 'ofm-new' })
store2.flush()
check('the damaged bytes survive the write that replaces them',
  fs.readdirSync(scratch).some(name => name.startsWith('settings.json.corrupt-')
    && fs.readFileSync(path.join(scratch, name), 'utf8') === original), true)
check('and the replacement is readable by the next load', new JsonStore(damaged, { forwardKey: '' }).get().forwardKey, 'ofm-new')
for (const [shape, contents] of Object.entries({ array: '[]', string: '"text"', empty: 'null' })) {
  const file = path.join(scratch, shape + '.json')
  fs.writeFileSync(file, contents)
  const copy = fs.copyFileSync
  let settings
  try {
    fs.copyFileSync = (source, ...args) => {
      if (source === file) throw Object.assign(new Error('backup denied'), { code: 'EACCES' })
      return copy(source, ...args)
    }
    settings = new JsonStore(file, { enabled: true })
    settings.update({ enabled: false })
    settings.flush()
    check('a denied backup protects the original ' + contents, fs.readFileSync(file, 'utf8'), contents)
  } finally {
    fs.copyFileSync = copy
  }
  settings.dispose()
  const backups = fs.readdirSync(scratch).filter(name => name.startsWith(path.basename(file) + '.corrupt-'))
  check('retry backs up the original ' + contents + ' once before replacing it',
    backups.map(name => fs.readFileSync(path.join(scratch, name), 'utf8')), [contents])
  check('retry saves the pending change after backup', JSON.parse(fs.readFileSync(file, 'utf8')), { enabled: false })
}
fs.rmSync(scratch, { recursive: true, force: true })

console.log(failures === 0 ? '\nspeed-stat: the panel can no longer be averaged into nonsense' : `\nspeed-stat: ${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
