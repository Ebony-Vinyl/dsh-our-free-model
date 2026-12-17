import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { openAuthAuthority } from '../src/plugin-platform/auth/index.mjs'
import { AccountIndexStore } from '../src/accounts/core/index-store.js'
import { createSubscriptions } from '../src/subscriptions.js'
import { openLegacyAccountMigration, createLegacyAccountSource, createLegacySubscriptionSource } from '../src/plugin-platform/legacy-accounts.mjs'
import { createQoderHostServices } from '../../ofm-extensions/packages/qoder/host.mjs'
import { createTraeHostServices } from '../../ofm-extensions/packages/trae/host.mjs'
import { createZcodeHostServices } from '../../ofm-extensions/packages/zcode/host.mjs'
import { descriptor as qoderDescriptor } from '../../ofm-extensions/packages/qoder/protocol.mjs'
import { descriptor as traeDescriptor } from '../../ofm-extensions/packages/trae/protocol.mjs'
import { authMethods as zcodeMethods } from '../../ofm-extensions/packages/zcode/descriptors.mjs'

const evidenceRoot = fileURLToPath(new URL('../../.verify/ofm-legacy-accounts/', import.meta.url))
const owner = { owner: true }
const legacy = {
  qoder: { access_token: 'fixture-old-qoder-access', refresh_token: 'fixture-old-qoder-refresh', uid: 'qoder-user', machine_id: 'fixture-stable-machine', expire_time: Date.now() + 600000 },
  trae: { access_token: 'fixture-old-trae-access', refresh_token: 'fixture-old-trae-refresh', uid: 'trae-user', machine_id: 'fixture-old-machine', device_id: 'fixture-old-device', enterprise_id: '' },
  zcode: { zcode_jwt: 'fixture-old-zcode-jwt', device_mid: 'fixture-stable-zcode-mid', user_id: 'zcode-user', account_label: 'ZCode old account' },
}
const raw = Object.fromEntries(Object.entries(legacy).map(([id, value]) => [id, JSON.stringify(value, null, 2) + '\n']))
const oldRows = () => ['qoder', 'trae', 'zcode'].map((provider, order) => ({ id: `${provider}-old`, provider, nickname: `${provider} old label`, enabled: true, credentialRef: `${provider}-selected`, createdAt: 1, order, customPreserved: { original: true } }))
const selected = (...providers) => providers.map(provider => ({ sourceId: 'ofm-accounts', accountId: `${provider}-old` }))
async function fixture(t, { rows = oldRows(), readOverride, failAfterCommit = false, failMetadata = false } = {}) {
  await fs.mkdir(evidenceRoot, { recursive: true })
  const directory = await fs.mkdtemp(path.join(evidenceRoot, 'fixture-')), readRefs = [], calls = [], old = { accounts: rows, disabledModels: { qoder: { 'old-disabled-model': true } }, providerOrder: ['zcode', 'qoder', 'trae'], gatewayEnabled: false, permanentLocks: {} }
  const original = JSON.stringify(old), values = new Map(Object.entries(raw).map(([provider, value]) => [`wrapped:${provider}-selected`, value]))
  const index = new AccountIndexStore({ load: () => structuredClone(old), save: async () => { throw new Error('old store must remain read-only') } })
  const source = createLegacyAccountSource({ index, credentials: { async resolve(ref) { readRefs.push(ref); return { value: values.get(ref) } } }, credentialRef: ref => `wrapped:${ref}` })
  const authDirectory = path.join(directory, 'native-auth'), migrationDirectory = path.join(directory, 'migration')
  let authority = await openAuthAuthority({ directory: authDirectory, policy: () => true }), migration, failOnce = failAfterCommit
  const hosts = {
    qoder: createQoderHostServices({ authPorts: { async bootstrapJson(plan) { calls.push(plan); if (readOverride) return readOverride(plan); return { id: 'qoder-user', email: 'fixture@example.invalid' } } } }),
    trae: createTraeHostServices({ authPorts: { async bootstrapJson(plan) { calls.push(plan); return { Token: 'fixture-renewed-trae', RefreshToken: 'fixture-renewed-trae-refresh', TokenExpireAt: Math.floor(Date.now() / 1000) + 3600, UserInfo: { UserID: 'trae-user', AIRegion: 'CN' } } } } }),
    zcode: createZcodeHostServices({ random: randomBytes }),
  }
  const register = () => {
    for (const [packageId, providerId, methods] of [['qoder', 'qoder', qoderDescriptor('qoder').authMethods], ['qoder', 'qoder-cn', qoderDescriptor('qoder-cn').authMethods], ['trae', 'trae-cn', traeDescriptor('trae-cn').authMethods], ['zcode', 'zcode', zcodeMethods]]) authority.registerProvider({ packageId, providerId, methods, adapter: hosts[packageId].adapter })
  }
  register()
  const candidate = { async dispatch({ packageId, providerId, method, params }, options) {
    const scope = { packageId, providerId }
    if (method === 'auth.methods') return authority.auth.methods(scope)
    if (method === 'accounts.list') return authority.accounts.list(scope)
    if (method === 'accounts.update') { if (failMetadata) { failMetadata = false; throw new Error('private metadata transport failure') }; return authority.accounts.update(params.accountRef, params.patch) }
    if (method === 'accounts.remove') return authority.accounts.remove(params.accountRef, { expectedRevision: params.expectedRevision })
    if (method === 'auth.cancel') return authority.auth.cancel(params)
    if (method === 'auth.begin') { const result = await authority.auth.begin({ ...scope, ...params }, options); if (failOnce) { failOnce = false; throw new Error('fixture-private-transport-failure') }; return result }
    throw new Error('unexpected method')
  } }
  const options = { directory: migrationDirectory, sources: [source], mappings: Object.values(hosts).flatMap(host => host.legacyImports.mappings), candidate,
    prepareLegacyImport: (scope, input, options) => hosts[scope.packageId].legacyImports.prepare(input, { ...options, scope }),
  }
  migration = await openLegacyAccountMigration(options)
  t.after(async () => { await migration?.close(); await authority.close(); for (const host of Object.values(hosts)) await host.close?.() })
  return { directory, migrationDirectory, authDirectory, source, readRefs, calls, values, index, get authority() { return authority }, get migration() { return migration },
    assertSourceUnchanged() { assert.equal(JSON.stringify(old), original); for (const [provider, value] of Object.entries(raw)) assert.equal(values.get(`wrapped:${provider}-selected`), value) },
    async reopen() { await migration.close(); await authority.close(); authority = await openAuthAuthority({ directory: authDirectory, policy: () => true }); register(); migration = await openLegacyAccountMigration(options); return migration },
  }
}
test('selected source is read-only; dry-run validates package mappings and excluded identities without reading their credential', async t => {
  const f = await fixture(t, { rows: [...oldRows(), { id: 'denied-old', provider: 'workbuddy', credentialRef: 'denied' }, { id: 'unsupported-old', provider: 'codex', credentialRef: 'unsupported' }] })
  await assert.rejects(f.migration.dryRun({ selections: selected('qoder') }, {}), { code: 'LEGACY_OWNER_REQUIRED' })
  const result = await f.migration.dryRun({ selections: [...selected('qoder', 'trae', 'zcode'), { sourceId: 'ofm-accounts', accountId: 'denied-old' }, { sourceId: 'ofm-accounts', accountId: 'unsupported-old' }] }, owner)
  assert.deepEqual(result.items.map(row => row.status), ['ready', 'ready', 'ready', 'excluded', 'unsupported'])
  assert.deepEqual(result.items.slice(0, 3).map(row => row.target), [{ packageId: 'qoder', providerId: 'qoder' }, { packageId: 'trae', providerId: 'trae-cn' }, { packageId: 'zcode', providerId: 'zcode' }])
  assert.equal(f.readRefs.length, 3); assert.equal(f.calls.length, 0); assert.equal(f.authority.accounts.list().length, 0)
  assert.doesNotMatch(JSON.stringify(result), /fixture-old|refresh_token|zcode_jwt|credentialRaw/); f.assertSourceUnchanged()
})
test('actual three package imports commit to real encrypted authority, retain settings and are idempotent after restart', async t => {
  const f = await fixture(t)
  const plan = await f.migration.dryRun({ selections: selected('qoder', 'trae', 'zcode') }, owner)
  const result = await f.migration.migrate({ planId: plan.planId }, owner)
  assert.deepEqual(result.entries.map(row => row.status), ['committed', 'committed', 'committed'])
  assert.equal(f.authority.accounts.list().length, 3)
  for (const entry of result.entries) {
    const account = f.authority.accounts.get(entry.accountRef)
    assert.equal(account.label, `${entry.target.packageId} old label`); assert.equal(account.enabled, true); assert.equal(entry.metadataApplied, true)
  }
  const zcode = result.entries.find(row => row.target.packageId === 'zcode')
  const preserved = await f.authority.withCredential(zcode.accountRef, ({ credential }) => credential)
  assert.equal(preserved.secrets.zcodeToken, legacy.zcode.zcode_jwt); assert.equal(preserved.secrets.deviceMid, legacy.zcode.device_mid)
  const disk = await fs.readFile(path.join(f.authDirectory, 'vault.json'), 'utf8'), receipts = await fs.readFile(path.join(f.migrationDirectory, 'receipts.json'), 'utf8')
  assert.doesNotMatch(disk + receipts, /fixture-old-qoder-access|fixture-old-zcode-jwt|fixture-old-trae-refresh|credentialRaw|refresh_token/)
  await f.reopen()
  const again = await f.migration.dryRun({ selections: selected('qoder', 'trae', 'zcode') }, owner)
  const repeated = await f.migration.migrate({ planId: again.planId }, owner)
  assert.deepEqual(repeated.entries.map(row => row.status), ['already-imported', 'already-imported', 'already-imported'])
  assert.equal(f.authority.accounts.list().length, 3); f.assertSourceUnchanged()
})
test('duplicate legacy rows with same provider identity do not overwrite newly imported credentials; source drift is blocked', async t => {
  const rows = oldRows(); rows.push({ ...rows[0], id: 'qoder-duplicate', credentialRef: 'duplicate-selected' })
  const f = await fixture(t, { rows }); f.values.set('wrapped:duplicate-selected', JSON.stringify({ ...legacy.qoder, access_token: 'different-private-access' }))
  const plan = await f.migration.dryRun({ selections: [...selected('qoder'), { sourceId: 'ofm-accounts', accountId: 'qoder-duplicate' }] }, owner)
  const imported = await f.migration.migrate({ planId: plan.planId }, owner)
  assert.deepEqual(imported.entries.map(row => row.status), ['committed', 'already-imported']); assert.equal(f.authority.accounts.list().length, 1)
  const qoder = imported.entries[0]
  assert.equal(await f.authority.withCredential(qoder.accountRef, ({ credential }) => credential.secrets.accessToken), legacy.qoder.access_token)
  const changed = await f.migration.dryRun({ selections: selected('zcode') }, owner)
  f.values.set('wrapped:zcode-selected', JSON.stringify({ ...legacy.zcode, zcode_jwt: 'rotated-private-zcode' }))
  const blocked = await f.migration.migrate({ planId: changed.planId }, owner)
  assert.equal(blocked.entries[0].code, 'LEGACY_SOURCE_CHANGED'); assert.equal(f.authority.accounts.list().length, 1)
})
test('rollback removes only receipt-created unchanged accounts and refuses a subsequently changed native account', async t => {
  const f = await fixture(t)
  const plan = await f.migration.dryRun({ selections: selected('qoder', 'trae') }, owner), result = await f.migration.migrate({ planId: plan.planId }, owner)
  const [first, second] = result.entries
  await f.authority.accounts.update(first.accountRef, { expectedRevision: first.revision, label: 'Changed by owner' })
  const rolled = await f.migration.rollback({ keys: result.entries.map(row => row.key) }, owner)
  assert.equal(rolled.entries[0].code, 'LEGACY_TARGET_CHANGED'); assert.equal(rolled.entries[1].status, 'rolled-back')
  assert.equal(f.authority.accounts.list().length, 1); assert.equal(f.authority.accounts.get(first.accountRef).label, 'Changed by owner')
  const twice = await f.migration.rollback({ keys: [second.key] }, owner); assert.equal(twice.entries[0].status, 'rolled-back'); f.assertSourceUnchanged()
})
test('ambiguous delivery after a real vault commit persists recovery receipt and never automatically duplicates or deletes', async t => {
  const f = await fixture(t, { failAfterCommit: true }), plan = await f.migration.dryRun({ selections: selected('qoder') }, owner)
  const result = await f.migration.migrate({ planId: plan.planId }, owner), entry = result.entries[0]
  assert.equal(entry.status, 'uncertain'); assert.equal(f.authority.accounts.list().length, 1)
  await f.reopen()
  const retry = await f.migration.dryRun({ selections: selected('qoder') }, owner)
  assert.equal(retry.items[0].status, 'recovery-required')
  const retained = await f.migration.migrate({ planId: retry.planId }, owner)
  assert.equal(retained.entries[0].status, 'recovery-required'); assert.equal(f.authority.accounts.list().length, 1)
  const selectedAccount = f.authority.accounts.list()[0]
  const reconciled = await f.migration.reconcile({ key: entry.key, accountRef: selectedAccount.accountRef }, owner)
  assert.equal(reconciled.code, 'LEGACY_OWNER_RECONCILED')
  const rollback = await f.migration.rollback({ keys: [entry.key] }, owner)
  assert.equal(rollback.entries[0].status, 'rolled-back'); assert.equal(f.authority.accounts.list().length, 0); f.assertSourceUnchanged()
})
test('a journal write failure prevents authentication and leaves both original source and target untouched', async t => {
  const f = await fixture(t), plan = await f.migration.dryRun({ selections: selected('qoder') }, owner)
  await fs.mkdir(path.join(f.migrationDirectory, 'receipts.json'))
  await assert.rejects(f.migration.migrate({ planId: plan.planId }, owner), { code: 'LEGACY_JOURNAL_WRITE_FAILED' })
  assert.equal(f.calls.length, 0); assert.equal(f.authority.accounts.list().length, 0); f.assertSourceUnchanged()
})
test('metadata retry completes a partially committed receipt without importing credentials again', async t => {
  const f = await fixture(t, { failMetadata: true }), plan = await f.migration.dryRun({ selections: selected('qoder') }, owner)
  const result = await f.migration.migrate({ planId: plan.planId }, owner)
  assert.equal(result.entries[0].status, 'committed'); assert.equal(result.entries[0].metadataApplied, false)
  const calls = f.calls.length, retry = await f.migration.dryRun({ selections: selected('qoder') }, owner)
  assert.equal(retry.items[0].status, 'metadata-pending')
  const repaired = await f.migration.migrate({ planId: retry.planId }, owner)
  assert.equal(repaired.entries[0].metadataApplied, true); assert.equal(f.calls.length, calls); assert.equal(f.authority.accounts.list().length, 1)
  assert.equal(f.authority.accounts.list()[0].label, 'qoder old label'); f.assertSourceUnchanged()
  const created = repaired.entries[0]
  await f.authority.accounts.remove(created.accountRef, { expectedRevision: created.revision })
  const afterDeletion = await f.migration.dryRun({ selections: selected('qoder') }, owner)
  const retained = await f.migration.migrate({ planId: afterDeletion.planId }, owner)
  assert.equal(retained.entries[0].code, 'LEGACY_IMPORTED_ACCOUNT_MISSING'); assert.equal(f.authority.accounts.list().length, 0); assert.equal(f.calls.length, calls)
})
test('pre-cancellation makes no writes and disabled sources remain disabled after migration', async t => {
  const rows = oldRows(); rows[0].enabled = false
  const f = await fixture(t, { rows }), controller = new AbortController(); controller.abort()
  await assert.rejects(f.migration.dryRun({ selections: selected('qoder') }, { owner: true, signal: controller.signal }), { code: 'LEGACY_CANCELLED' })
  const plan = await f.migration.dryRun({ selections: selected('qoder') }, owner), result = await f.migration.migrate({ planId: plan.planId }, owner)
  assert.equal(result.entries[0].status, 'committed'); assert.equal(f.authority.accounts.list()[0].enabled, false); f.assertSourceUnchanged()
})
test('trusted subscription selection returns a detached existing row without reading home, networking, refreshing or changing its file', async t => {
  await fs.mkdir(evidenceRoot, { recursive: true })
  const root = await fs.mkdtemp(path.join(evidenceRoot, 'subscription-'))
  const subscriptions = createSubscriptions({ dataDir: root, home: path.join(root, 'must-not-read-home'), fetchImpl: async () => { throw new Error('must not network') } })
  const added = subscriptions.import({ provider: 'api', label: 'Private subscription', baseUrl: 'https://fixture.invalid/v1', credentials: { apiKey: 'fixture-private-subscription-key' }, models: ['fixture-model'] })
  const file = path.join(root, 'subscriptions/credentials.json'), before = await fs.readFile(file, 'utf8')
  const source = createLegacySubscriptionSource({ subscriptions })
  assert.equal(source.list().length, 1)
  const selected = await source.readSelected(added.id)
  assert.equal(JSON.parse(selected.credentialRaw).apiKey, 'fixture-private-subscription-key')
  selected.account.label = 'Mutated detached copy'
  assert.equal(subscriptions.list()[0].label, 'Private subscription'); assert.equal(await fs.readFile(file, 'utf8'), before)
  const controller = new AbortController(); controller.abort()
  assert.throws(() => subscriptions.readSelected(added.id, { signal: controller.signal }), error => error.code === 'ABORTED')
  assert.throws(() => subscriptions.readSelected(randomUUID()), error => error.code === 'NOT_FOUND')
})
