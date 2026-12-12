import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { assertContract, accountKey, excludedIdentity } from '../../packages/plugin-sdk/src/index.mjs'
import { preparePrivateDirectory, acquireAuthorityLock, assertPlainFile, verifyPrivatePaths } from './auth/security.mjs'

const FORMAT = 'ofm-legacy-accounts/1'
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const clone = value => structuredClone(value)
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const fail = code => { throw Object.assign(new Error(code), { code }) }
const safeCode = error => /^(?:LEGACY|AUTH|QODER_LEGACY|TRAE_LEGACY|ZCODE_LEGACY)_[A-Z0-9_]{2,75}$/.test(error?.code) ? error.code : 'LEGACY_OPERATION_FAILED'
const checkedText = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value)
function owner(ctx) { if (ctx?.owner !== true) fail('LEGACY_OWNER_REQUIRED'); if (ctx.signal?.aborted) fail('LEGACY_CANCELLED') }
function targetOf(value) {
  try { assertContract('AccountRef', { ...value, accountId: 'scope' }) } catch { fail('LEGACY_TARGET_INVALID') }
  return { packageId: value.packageId, providerId: value.providerId }
}
function accountRefOf(value) { try { assertContract('AccountRef', value) } catch { fail('LEGACY_ACCOUNT_INVALID') }; return clone(value) }
const sourceRef = (source, id) => hash([source.id, source.kind, id])
const fingerprint = value => hash([value.account, value.credentialRaw, value.configuration ?? {}])
function safeLabel(account, prepared) {
  let label = typeof account.nickname === 'string' ? account.nickname : typeof account.label === 'string' ? account.label : 'Imported OFM account'
  const secrets = []
  const walk = value => { if (typeof value === 'string' && value) secrets.push(value); else if (Array.isArray(value)) value.forEach(walk); else if (record(value)) Object.values(value).forEach(walk) }
  walk(prepared.value)
  for (const secret of secrets.sort((a, b) => b.length - a.length)) label = label.replaceAll(secret, '[redacted]')
  return label.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 128) || 'Imported OFM account'
}

/** Read only the explicitly selected credential through the existing OFM port. */
export function createLegacyAccountSource({ id = 'ofm-accounts', index, credentials, credentialRef = value => value } = {}) {
  if (!checkedText(id) || typeof index?.snapshot !== 'function' || typeof credentials?.resolve !== 'function' || typeof credentialRef !== 'function') fail('LEGACY_SOURCE_INVALID')
  const state = () => {
    const value = index.snapshot()
    if (!record(value) || !Array.isArray(value.accounts) || value.accounts.length > 10000) fail('LEGACY_SOURCE_INVALID')
    return clone(value)
  }
  return {
    id, kind: 'accounts',
    list() { return state().accounts.map((row, order) => ({ id: row.id, provider: row.provider, enabled: row.enabled !== false, order })) },
    async readSelected(selected, { signal } = {}) {
      if (signal?.aborted) fail('LEGACY_CANCELLED')
      const snapshot = state(), order = snapshot.accounts.findIndex(row => row.id === selected), row = snapshot.accounts[order]
      if (!row || !checkedText(row.credentialRef)) fail('LEGACY_SOURCE_SELECTION_REQUIRED')
      let stored
      try { stored = await credentials.resolve(credentialRef(row.credentialRef)) } catch { fail('LEGACY_CREDENTIAL_UNAVAILABLE') }
      if (signal?.aborted) fail('LEGACY_CANCELLED')
      if (!stored || typeof stored.value !== 'string' || !stored.value || Buffer.byteLength(stored.value) > 192 * 1024) fail('LEGACY_CREDENTIAL_UNAVAILABLE')
      return { account: { ...row, order }, credentialRaw: stored.value, configuration: {
        disabledModels: snapshot.disabledModels?.[row.provider] ?? {}, permanentLock: snapshot.permanentLocks?.[row.provider] === true,
        gatewayEnabled: snapshot.gatewayEnabled, providerOrder: snapshot.providerOrder ?? [],
      } }
    },
  }
}

/** Does not use subscriptions.resolve/discover/importLocal: those can refresh,
 * write the old store, or touch home. readSelected is a trusted host-only port. */
export function createLegacySubscriptionSource({ id = 'ofm-subscriptions', subscriptions } = {}) {
  if (!checkedText(id) || typeof subscriptions?.list !== 'function' || typeof subscriptions?.readSelected !== 'function') fail('LEGACY_SOURCE_INVALID')
  return { id, kind: 'subscriptions', list: () => subscriptions.list().map(({ id, provider, enabled }, order) => ({ id, provider, enabled, order })),
    async readSelected(id, options) {
      let raw
      try { raw = await subscriptions.readSelected(id, options) } catch { fail(options?.signal?.aborted ? 'LEGACY_CANCELLED' : 'LEGACY_CREDENTIAL_UNAVAILABLE') }
      if (!record(raw) || !record(raw.credentials)) fail('LEGACY_SOURCE_INVALID')
      const { credentials, ...account } = raw
      return { account, credentialRaw: JSON.stringify(credentials), configuration: { models: clone(account.models ?? []), ...(account.baseUrl ? { baseUrl: account.baseUrl, format: account.format } : {}) } }
    } }
}

async function openJournal(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) fail('LEGACY_DIRECTORY_REQUIRED')
  // The caller chooses a dedicated product data directory, never a discovered home.
  let cursor = path.parse(directory).root
  for (const part of path.relative(cursor, directory).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part)
    const stat = await fs.lstat(cursor).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))
    if (stat?.isSymbolicLink()) fail('LEGACY_JOURNAL_UNSAFE')
  }
  const root = await preparePrivateDirectory(directory), release = await acquireAuthorityLock(root)
  const file = path.join(root, 'receipts.json')
  try {
    const stat = await assertPlainFile(file, { missing: true })
    let state = { format: FORMAT, revision: 0, entries: {} }
    if (stat) {
      if (stat.size > 8 * 1024 * 1024) fail('LEGACY_JOURNAL_INVALID')
      try { state = JSON.parse(await fs.readFile(file, 'utf8')) } catch { fail('LEGACY_JOURNAL_INVALID') }
      if (state.format !== FORMAT || !Number.isSafeInteger(state.revision) || state.revision < 0 || !record(state.entries) || Object.keys(state.entries).length > 4096) fail('LEGACY_JOURNAL_INVALID')
      for (const [key, row] of Object.entries(state.entries)) {
        if (!/^[a-f0-9]{64}$/.test(key) || !record(row) || row.key !== key || !['importing', 'committed', 'uncertain', 'failed', 'rolled-back'].includes(row.status)
          || Object.keys(row).some(key => !['key', 'sourceRef', 'sourceFingerprint', 'target', 'methodId', 'status', 'createdAt', 'updatedAt', 'before', 'accountRef', 'revision', 'metadataApplied', 'code', 'configurationState'].includes(key))
          || !/^[a-f0-9]{64}$/.test(row.sourceRef) || !/^[a-f0-9]{64}$/.test(row.sourceFingerprint) || !Array.isArray(row.before) || row.before.length > 4096
          || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(row.methodId ?? '') || !Number.isSafeInteger(row.createdAt) || row.createdAt < 0 || !Number.isSafeInteger(row.updatedAt) || row.updatedAt < 0
          || typeof row.metadataApplied !== 'boolean' || row.configurationState !== 'original-configuration-retained-in-source' || row.code != null && !/^[A-Z][A-Z0-9_]{2,95}$/.test(row.code)) fail('LEGACY_JOURNAL_INVALID')
        targetOf(row.target); row.before.forEach(accountRefOf)
        if (['committed', 'rolled-back'].includes(row.status) && !row.accountRef) fail('LEGACY_JOURNAL_INVALID')
        if (row.accountRef) {
          accountRefOf(row.accountRef)
          if (row.accountRef.packageId !== row.target.packageId || row.accountRef.providerId !== row.target.providerId || !Number.isSafeInteger(row.revision) || row.revision < 1) fail('LEGACY_JOURNAL_INVALID')
        }
      }
    }
    return { state, async write(value) {
      const bytes = JSON.stringify(value)
      if (Buffer.byteLength(bytes) > 8 * 1024 * 1024 || Object.keys(value.entries).length > 4096) fail('LEGACY_JOURNAL_LIMIT')
      const temporary = path.join(root, `.receipts-${randomUUID()}.next`)
      let handle
      try {
        await assertPlainFile(root, { directory: true }); await assertPlainFile(file, { missing: true })
        handle = await fs.open(temporary, 'wx', 0o600); await handle.writeFile(bytes); await handle.sync(); await handle.close(); handle = null
        await verifyPrivatePaths([temporary]); await fs.rename(temporary, file)
        if (process.platform !== 'win32') { const dir = await fs.open(root, 'r'); try { await dir.sync() } finally { await dir.close() } }
      } catch { fail('LEGACY_JOURNAL_WRITE_FAILED') }
      finally { await handle?.close().catch(() => {}); await fs.unlink(temporary).catch(() => {}) }
    }, close: release }
  } catch (error) { await release(); throw error }
}

/** Generic migration orchestration. Provider mappings and credential translation
 * are supplied by the selected installed package's private host factory. */
export async function openLegacyAccountMigration({ directory, sources = [], mappings = [], candidate, prepareLegacyImport, clock = () => Date.now() } = {}) {
  if (typeof candidate?.dispatch !== 'function' || typeof prepareLegacyImport !== 'function' || !Array.isArray(sources) || !Array.isArray(mappings)) fail('LEGACY_PORT_REQUIRED')
  const sourceMap = new Map()
  for (const source of sources) {
    if (!checkedText(source.id) || !checkedText(source.kind) || sourceMap.has(source.id) || typeof source.list !== 'function' || typeof source.readSelected !== 'function') fail('LEGACY_SOURCE_INVALID')
    sourceMap.set(source.id, source)
  }
  const rules = mappings.map(row => ({ ...clone(row), ...targetOf({ packageId: row.packageId, providerId: row.providerId }) }))
  const journal = await openJournal(directory), plans = new Map()
  let state = journal.state, tail = Promise.resolve(), closed = false
  const check = ctx => { owner(ctx); if (closed) fail('LEGACY_CLOSED') }
  const call = (target, method, params, ctx) => candidate.dispatch({ ...target, method, params }, { signal: ctx.signal })
  const list = async (target, ctx) => { const rows = await call(target, 'accounts.list', {}, ctx); if (!Array.isArray(rows)) fail('LEGACY_TARGET_INVALID'); return rows }
  const persist = async operation => { const next = clone(state); operation(next); next.revision++; await journal.write(next); state = next }
  const exclusive = operation => { const result = tail.then(operation); tail = result.catch(() => {}); return result }
  const publicEntry = row => ({ key: row.key, target: clone(row.target), status: row.status, ...(row.accountRef ? { accountRef: clone(row.accountRef), revision: row.revision } : {}), metadataApplied: row.metadataApplied === true, code: row.code ?? null, configurationState: row.configurationState, updatedAt: row.updatedAt })
  async function prepare(selection, ctx) {
    if (!record(selection) || Object.keys(selection).some(key => !['sourceId', 'accountId', 'target'].includes(key)) || !checkedText(selection.sourceId) || !checkedText(selection.accountId)) fail('LEGACY_SELECTION_INVALID')
    const source = sourceMap.get(selection.sourceId)
    if (!source) fail('LEGACY_SOURCE_SELECTION_REQUIRED')
    const rows = await source.list(), row = Array.isArray(rows) ? rows.find(row => row.id === selection.accountId) : null
    if (!row || !checkedText(row.provider)) fail('LEGACY_SOURCE_SELECTION_REQUIRED')
    if (excludedIdentity({ providerId: row.provider }) !== null) return { selection: clone(selection), status: 'excluded', code: 'LEGACY_IDENTITY_EXCLUDED' }
    const matches = rules.filter(rule => rule.sourceKind === source.kind && rule.provider === row.provider)
    const rule = selection.target ? matches.find(rule => rule.packageId === selection.target.packageId && rule.providerId === selection.target.providerId) : matches.length === 1 ? matches[0] : null
    if (!rule) return { selection: clone(selection), status: 'unsupported', code: 'LEGACY_PACKAGE_IMPORT_UNAVAILABLE' }
    const target = targetOf({ packageId: rule.packageId, providerId: rule.providerId })
    if (excludedIdentity({ ...target, aliases: rule.aliases ?? [] }) !== null) return { selection: clone(selection), status: 'excluded', code: 'LEGACY_IDENTITY_EXCLUDED' }
    const raw = await source.readSelected(selection.accountId, { signal: ctx.signal })
    if (!record(raw) || !record(raw.account) || raw.account.id !== selection.accountId || raw.account.provider !== row.provider || typeof raw.credentialRaw !== 'string' || Buffer.byteLength(raw.credentialRaw) > 192 * 1024) fail('LEGACY_SOURCE_INVALID')
    const prepared = await prepareLegacyImport(target, { sourceKind: source.kind, provider: row.provider, account: clone(raw.account), credentialRaw: raw.credentialRaw }, { signal: ctx.signal })
    if (!record(prepared) || !['auth-input', 'desktop', 'cli'].includes(prepared.kind) || !record(prepared.value) || !/^[a-f0-9]{64}$/.test(prepared.identity) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(prepared.methodId ?? '') || Buffer.byteLength(JSON.stringify(prepared.value)) > 192 * 1024) fail('LEGACY_PACKAGE_IMPORT_INVALID')
    const methods = await call(target, 'auth.methods', {}, ctx)
    if (!Array.isArray(methods) || !methods.some(row => row.available === true && row.method?.id === prepared.methodId && ['manual', 'form', 'api-key'].includes(row.method.kind))) fail('LEGACY_IMPORT_METHOD_UNAVAILABLE')
    const key = hash([target.packageId, target.providerId, prepared.identity])
    const existing = state.entries[key]
    return { selection: clone(selection), status: existing?.status === 'committed' ? existing.metadataApplied ? 'already-imported' : 'metadata-pending' : ['importing', 'uncertain'].includes(existing?.status) ? 'recovery-required' : 'ready', key, target,
      sourceRef: sourceRef(source, selection.accountId), sourceFingerprint: fingerprint(raw), label: safeLabel(raw.account, prepared), enabled: raw.account.enabled !== false && raw.configuration?.permanentLock !== true,
      order: Number.isSafeInteger(raw.account.order) && raw.account.order >= 0 ? raw.account.order : 0, identityKind: prepared.identityKind === 'credential' ? 'credential' : 'account', prepared,
      configurationState: 'original-configuration-retained-in-source', retainedConfiguration: Object.keys(raw.configuration ?? {}),
    }
  }
  const preview = row => ({ selection: clone(row.selection), status: row.status, code: row.code ?? null, ...(row.key ? { key: row.key, target: clone(row.target), label: row.label, enabled: row.enabled, order: row.order, identityKind: row.identityKind, retainedConfiguration: row.retainedConfiguration, migratedFields: ['label', 'enabled', 'order'] } : {}) })
  async function dryRun({ selections }, ctx) {
    check(ctx)
    if (!Array.isArray(selections) || !selections.length || selections.length > 100) fail('LEGACY_SELECTION_INVALID')
    const items = []
    for (const selection of selections) {
      check(ctx)
      try { const item = await prepare(selection, ctx); const { prepared, ...saved } = item; items.push(saved) }
      catch (error) { items.push({ selection: clone(selection), status: 'blocked', code: safeCode(error) }) }
    }
    for (const [id, plan] of plans) if (plan.expiresAt <= clock()) plans.delete(id)
    if (plans.size >= 32) fail('LEGACY_PLAN_LIMIT')
    const planId = randomUUID(), expiresAt = clock() + 15 * 60 * 1000
    plans.set(planId, { items, expiresAt })
    return { planId, expiresAt, dryRun: true, sourceUnchanged: true, items: items.map(preview) }
  }
  async function migrate({ planId }, ctx) {
    check(ctx)
    return exclusive(async () => {
      check(ctx)
      const plan = plans.get(planId)
      if (!plan || plan.expiresAt <= clock()) fail('LEGACY_PLAN_EXPIRED')
      plans.delete(planId)
      const results = []
      for (const planned of plan.items) {
        check(ctx)
        if (!['ready', 'already-imported', 'metadata-pending'].includes(planned.status)) { results.push(preview(planned)); continue }
        let item
        try { item = await prepare(planned.selection, ctx) } catch (error) { results.push({ status: 'blocked', key: planned.key, code: safeCode(error) }); continue }
        if (item.key !== planned.key || item.sourceFingerprint !== planned.sourceFingerprint) { results.push({ status: 'blocked', key: planned.key, code: 'LEGACY_SOURCE_CHANGED' }); continue }
        const previous = state.entries[item.key]
        if (previous?.status === 'committed') {
          const current = (await list(item.target, ctx)).find(row => accountKey(row.accountRef) === accountKey(previous.accountRef))
          if (!current) { results.push({ ...publicEntry(previous), status: 'target-missing', code: 'LEGACY_IMPORTED_ACCOUNT_MISSING' }); continue }
          if (!previous.metadataApplied) {
            if (current.revision !== previous.revision) { results.push({ ...publicEntry(previous), status: 'metadata-pending', code: 'LEGACY_TARGET_CHANGED' }); continue }
            try {
              const updated = await call(item.target, 'accounts.update', { accountRef: previous.accountRef, patch: { expectedRevision: previous.revision, label: item.label, enabled: item.enabled, order: item.order } }, ctx)
              await persist(next => { Object.assign(next.entries[item.key], { revision: updated.revision, metadataApplied: true, code: null, updatedAt: clock() }) })
              results.push(publicEntry(state.entries[item.key]))
            } catch (error) { results.push({ ...publicEntry(previous), status: 'metadata-pending', code: safeCode(error) }) }
          } else results.push({ ...publicEntry(previous), status: 'already-imported' })
          item.prepared = null
          continue
        }
        if (previous && ['importing', 'uncertain'].includes(previous.status)) { results.push({ ...publicEntry(previous), status: 'recovery-required' }); continue }
        const before = (await list(item.target, ctx)).map(row => accountRefOf(row.accountRef))
        const intent = { key: item.key, sourceRef: item.sourceRef, sourceFingerprint: item.sourceFingerprint, target: item.target, methodId: item.prepared.methodId, status: 'importing', createdAt: clock(), updatedAt: clock(), before, metadataApplied: false, configurationState: item.configurationState }
        await persist(next => { next.entries[item.key] = intent })
        let session, created
        try {
          let input = item.prepared.value
          if (item.prepared.kind !== 'auth-input') {
            const selected = await call(item.target, 'imports.select', { kind: item.prepared.kind, value: input }, ctx)
            input = { ...(item.prepared.input ?? {}), selection: selected.selection }
          }
          session = await call(item.target, 'auth.begin', { methodId: item.prepared.methodId, input }, ctx)
          if (session.state !== 'completed' || !session.accountRef) {
            if (session.transactionId && session.nonce) await call(item.target, 'auth.cancel', { transactionId: session.transactionId, nonce: session.nonce, ...(session.callbackUri ? { callbackUri: session.callbackUri } : {}) }, { owner: true })
            fail('LEGACY_IMPORT_NOT_COMPLETED')
          }
          const ref = accountRefOf(session.accountRef)
          if (ref.packageId !== item.target.packageId || ref.providerId !== item.target.providerId || before.some(old => accountKey(old) === accountKey(ref))) fail('LEGACY_EXISTING_ACCOUNT_PROTECTED')
          created = (await list(item.target, { owner: true })).find(row => accountKey(row.accountRef) === accountKey(ref))
          if (!created) fail('LEGACY_IMPORT_COMMIT_UNCERTAIN')
          await persist(next => { Object.assign(next.entries[item.key], { status: 'committed', accountRef: ref, revision: created.revision, updatedAt: clock() }) })
          const updated = await call(item.target, 'accounts.update', { accountRef: ref, patch: { expectedRevision: created.revision, label: item.label, enabled: item.enabled, order: item.order } }, ctx)
          await persist(next => { Object.assign(next.entries[item.key], { revision: updated.revision, metadataApplied: true, updatedAt: clock() }) })
          results.push(publicEntry(state.entries[item.key]))
        } catch (error) {
          const code = safeCode(error)
          if (state.entries[item.key]?.status === 'committed') {
            await persist(next => { Object.assign(next.entries[item.key], { code, updatedAt: clock() }) })
          } else {
            let safeFailure = false
            try { const after = await list(item.target, { owner: true }); safeFailure = !after.some(row => !before.some(ref => accountKey(ref) === accountKey(row.accountRef))) } catch {}
            await persist(next => { Object.assign(next.entries[item.key], { status: safeFailure ? 'failed' : 'uncertain', code, updatedAt: clock() }) })
          }
          results.push(publicEntry(state.entries[item.key]))
        } finally { item.prepared = null }
      }
      return { sourceUnchanged: true, entries: results }
    })
  }
  async function rollback({ keys }, ctx) {
    check(ctx)
    if (!Array.isArray(keys) || !keys.length || keys.length > 100 || keys.some(key => !/^[a-f0-9]{64}$/.test(key))) fail('LEGACY_RECEIPT_INVALID')
    return exclusive(async () => {
      const results = []
      for (const key of [...new Set(keys)]) {
        check(ctx)
        const row = state.entries[key]
        if (!row) { results.push({ key, status: 'missing' }); continue }
        if (row.status === 'rolled-back') { results.push(publicEntry(row)); continue }
        if (row.status !== 'committed' || !row.accountRef || row.before.some(ref => accountKey(ref) === accountKey(row.accountRef))) { results.push({ ...publicEntry(row), code: 'LEGACY_ROLLBACK_RECONCILIATION_REQUIRED' }); continue }
        const current = (await list(row.target, ctx)).find(account => accountKey(account.accountRef) === accountKey(row.accountRef))
        if (current && current.revision !== row.revision) { results.push({ ...publicEntry(row), code: 'LEGACY_TARGET_CHANGED' }); continue }
        if (current) await call(row.target, 'accounts.remove', { accountRef: row.accountRef, expectedRevision: row.revision }, ctx)
        await persist(next => { Object.assign(next.entries[key], { status: 'rolled-back', updatedAt: clock(), code: null }) })
        results.push(publicEntry(state.entries[key]))
      }
      return { sourceUnchanged: true, entries: results }
    })
  }
  async function reconcile({ key, accountRef }, ctx) {
    check(ctx)
    return exclusive(async () => {
      const row = state.entries[key]
      if (!row || !['importing', 'uncertain'].includes(row.status) && !(row.status === 'committed' && !row.metadataApplied)) fail('LEGACY_RECONCILIATION_NOT_REQUIRED')
      const candidates = (await list(row.target, ctx)).filter(account => !row.before.some(ref => accountKey(ref) === accountKey(account.accountRef)))
      if (accountRef === null) {
        if (candidates.length) fail('LEGACY_RECONCILIATION_ACCOUNT_REQUIRED')
        await persist(next => { Object.assign(next.entries[key], { status: 'failed', code: 'LEGACY_NO_COMMITTED_ACCOUNT', updatedAt: clock() }) })
      } else {
        const ref = accountRefOf(accountRef), selected = candidates.find(account => accountKey(account.accountRef) === accountKey(ref))
        if (!selected || ref.packageId !== row.target.packageId || ref.providerId !== row.target.providerId || row.accountRef && accountKey(row.accountRef) !== accountKey(ref)) fail('LEGACY_RECONCILIATION_SCOPE_DENIED')
        // Owner explicitly selects an existing committed account after reviewing
        // candidates. Never guess identity or re-import on ambiguous recovery.
        await persist(next => { Object.assign(next.entries[key], { status: 'committed', accountRef: ref, revision: selected.revision, code: 'LEGACY_OWNER_RECONCILED', updatedAt: clock() }) })
      }
      return publicEntry(state.entries[key])
    })
  }
  return { dryRun, migrate, rollback, reconcile,
    receipts(ctx) { check(ctx); return { revision: state.revision, entries: Object.values(state.entries).map(publicEntry) } },
    async close() { if (closed) return; closed = true; plans.clear(); await tail; await journal.close() },
  }
}
