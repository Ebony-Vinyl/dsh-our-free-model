import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { shared } from 'ofm-shared-client'
import { ChannelBrowser } from './components/channel-browser'
import { ChannelErrorBoundary } from './components/channel-error-boundary'
import { bindT, getLocale, numLocale, providerText } from './i18n.mjs'
import { displayModelName, EAC_STATUS_MAX_AGE_MS, filterEacChannelModels, needsEacModelsAuth } from './eac-models'
import { formatCompact } from './format.mjs'
import { managementTransport } from './management-transport'
import 'ofm-shared-styles.css'

const { EacAuth, useEacLogin, DICT, Tank, usePool, poolReading, capacityText, CHANNEL_PROVIDERS, LedgerPage, LogsPage } = shared
const h = React.createElement
const t = bindT(key => DICT[getLocale()][key] ?? key)
const localizedProviders = CHANNEL_PROVIDERS.map(row => ({ ...row, name: providerText(row, 'name'), org: providerText(row, 'org'), note: providerText(row, 'note') }))
let requestLifetime = new AbortController()
const ctx = {
  connection: { rpc: {
    async call(_base, _method, payload, signal) {
      return managementTransport('/api/management/channels/rpc', {
        body: payload, signal: AbortSignal.any([signal, requestLifetime.signal]),
        timeoutMs: 180000, locale: getLocale(), t, rejectBusinessEnvelope: false,
        onUnauthorized: () => window.dispatchEvent(new CustomEvent('ofm:unauthorized')),
      })
    },
  } },
}
async function rpc(method, payload = {}) {
  const result = await ctx.connection.rpc.call('/api', 'channel-pack', { method, payload }, AbortSignal.timeout(180000))
  if (!result.ok) throw new Error(result.error?.message ?? t('ct.rpcError'))
  return shared.validateChannelResult(method, result.value)
}
const lockedProviders = new Set(['loomy'])

/**
 * TRAE 的上下文上限由渠道包持久化，DSH 插件在模型设置里提供了开关；
 * 独立端/桌面端此前只能通过环境变量或手改文件，这里补上同一个开关。
 * 只影响解析出的模型上下文与请求里的 `context_window_size`，不改账号。
 */
function TraeMaxContext({ disabled, onSaved }) {
  const [preference, setPreference] = React.useState()
  const [saving, setSaving] = React.useState(false)
  const [failure, setFailure] = React.useState('')
  const owner = React.useRef(0)

  React.useEffect(() => {
    const current = ++owner.current
    setPreference(undefined); setFailure('')
    rpc('model.getMaxContext', { provider: 'trae' }).then(value => {
      if (owner.current === current && typeof value?.on === 'boolean') setPreference(value)
    }).catch(() => {
      if (owner.current === current) setFailure('read')
    })
    return () => { owner.current++ }
  }, [])

  const toggle = async () => {
    if (!preference || preference.overriddenByEnv || saving) return
    setSaving(true); setFailure('')
    try {
      const value = await rpc('model.setMaxContext', { provider: 'trae', on: !preference.on })
      if (typeof value?.on === 'boolean') setPreference(value)
      onSaved?.()
    } catch { setFailure('write') } finally { setSaving(false) }
  }

  return h('div', { className: 'ofm_row' },
    h('label', null,
      h('input', {
        type: 'checkbox', checked: preference?.on === true,
        disabled: disabled || saving || !preference || preference.overriddenByEnv,
        onChange: toggle,
      }), ' ' + t('ct.maxContext')),
    h('span', { className: 'ofm_note' }, t('ct.maxContextHint')),
    preference?.overriddenByEnv ? h('span', { className: 'ofm_note' }, t('ct.maxContextEnv')) : null,
    failure ? h('span', { className: 'ofm_note', role: 'alert' },
      failure === 'read' ? t('ct.maxContextReadFailed') : t('ct.maxContextWriteFailed')) : null)
}

/**
 * TRAE 的三个任务通道开关。用户实测可用的组合是
 * Agent v3 开、v5 关、增量发送开；DSH 插件页有同一组开关，这里补齐独立端。
 */
function TraePreference({ method, label, hint, disabled, onSaved }) {
  const [preference, setPreference] = React.useState()
  const [saving, setSaving] = React.useState(false)
  const [failure, setFailure] = React.useState('')
  const owner = React.useRef(0)

  React.useEffect(() => {
    const current = ++owner.current
    setPreference(undefined); setFailure('')
    rpc(method.get, { provider: 'trae' }).then(value => {
      if (owner.current === current && typeof value?.on === 'boolean') setPreference(value)
    }).catch(() => {
      if (owner.current === current) setFailure('read')
    })
    return () => { owner.current++ }
  }, [method.get])

  const toggle = async () => {
    if (!preference || preference.overriddenByEnv || saving) return
    setSaving(true); setFailure('')
    try {
      const value = await rpc(method.set, { provider: 'trae', on: !preference.on })
      if (typeof value?.on === 'boolean') setPreference(value)
      onSaved?.()
    } catch { setFailure('write') } finally { setSaving(false) }
  }

  return h('div', { className: 'ofm_row' },
    h('label', null,
      h('input', {
        type: 'checkbox', checked: preference?.on === true,
        disabled: disabled || saving || !preference || preference.overriddenByEnv,
        onChange: toggle,
      }), ' ' + t(label)),
    h('span', { className: 'ofm_note' }, t(hint)),
    preference?.overriddenByEnv ? h('span', { className: 'ofm_note' }, t('ct.agentEnv')) : null,
    failure ? h('span', { className: 'ofm_note', role: 'alert' },
      failure === 'read' ? t('ct.agentReadFailed') : t('ct.agentWriteFailed')) : null)
}

function ChannelTools({ summary }) {
  const [provider, setProvider] = React.useState('lobsterai')
  const [status, setStatus] = React.useState()
  const [lock, setLock] = React.useState()
  const [busy, setBusy] = React.useState(false)
  const [message, setMessage] = React.useState('')
  const [accounts, setAccounts] = React.useState([])
  const [account, setAccount] = React.useState('')
  const [nickname, setNickname] = React.useState('')
  const file = React.useRef()
  const generation = React.useRef(0)
  const reload = React.useCallback(async () => {
    const started = ++generation.current
    const [statuses, value, nextLock] = await Promise.all([
      rpc('provider.status', { providers: [provider] }),
      rpc('account.list', { provider }),
      lockedProviders.has(provider) ? rpc('credits.permanentLock', { provider }) : undefined,
    ])
    if (started !== generation.current) return
    setStatus(statuses.statuses[provider])
    setAccounts(value.accounts)
    setLock(nextLock)
  }, [provider])
  React.useEffect(() => {
    setStatus(undefined); setLock(undefined); setAccounts([]); setAccount(''); setNickname(''); setMessage('')
    let active = true
    void reload().catch(error => { if (active) setMessage(shared.channelFailure(error, t)) })
    return () => { active = false; generation.current++ }
  }, [reload])
  const run = async action => {
    setBusy(true); setMessage('')
    try {
      await action()
      await reload()
      window.dispatchEvent(new CustomEvent('ofm:channels'))
      summary.reload?.()
      setMessage(t('ct.saved'))
    } catch (error) { setMessage(shared.channelFailure(error, t)) }
    finally { setBusy(false) }
  }
  const backup = async () => {
    const value = await rpc('backup.export')
    const blob = new Blob([JSON.stringify(value.payload, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url; link.download = `ofm-channels-${new Date().toISOString().slice(0, 10)}.json`
    link.click(); setTimeout(() => URL.revokeObjectURL(url), 60000)
  }
  const importFile = async event => {
    const selected = event.target.files[0]
    event.target.value = ''
    if (!selected) return
    if (selected.size > 8 * 1024 * 1024) { setMessage(t('ct.backupTooBig')); return }
    if (!window.confirm(t('ct.importConfirm'))) return
    await run(async () => { await rpc('backup.import', { payload: JSON.parse(await selected.text()) }) })
  }
  return h('section', { className: 'ofm_hero', 'aria-label': t('ct.toolsHeading') },
    h('h3', null, t('ct.toolsHeading')),
    h('div', { className: 'ofm_row' },
      h('label', null, t('ct.provider') + ' ', h('select', { value: provider, disabled: busy, onChange: event => setProvider(event.target.value) },
        localizedProviders.map(row => h('option', { value: row.id, key: row.id }, row.name)))),
      h('button', { className: 'ofm_btn', disabled: busy || !status, onClick: () => run(() => rpc('provider.setEnabled', { provider, enabled: status.closed === true })) },
        status?.closed ? t('ct.enableProvider') : t('ct.disableProvider')),
      lock ? h('label', null, h('input', { type: 'checkbox', checked: lock.locked === true, disabled: busy, onChange: event => run(() => rpc('credits.permanentLock', { provider, locked: event.target.checked })) }), ' ' + t('ct.lockCredits')) : null),
    provider === 'trae' ? h(TraeMaxContext, { disabled: busy, onSaved: () => summary.reload?.() }) : null,
    provider === 'trae' ? h('div', { className: 'ofm_hero', 'aria-label': t('ct.agentTitle') },
      h('h3', null, t('ct.agentTitle')),
      h('p', { className: 'ofm_note' }, t('ct.agentHint')),
      h(TraePreference, { method: { get: 'model.getAgentV3', set: 'model.setAgentV3' }, label: 'ct.agentV3', hint: 'ct.agentV3Hint', disabled: busy, onSaved: () => summary.reload?.() }),
      h(TraePreference, { method: { get: 'model.getAgentV5', set: 'model.setAgentV5' }, label: 'ct.agentV5', hint: 'ct.agentV5Hint', disabled: busy, onSaved: () => summary.reload?.() }),
      h(TraePreference, { method: { get: 'model.getAgentIncremental', set: 'model.setAgentIncremental' }, label: 'ct.agentIncremental', hint: 'ct.agentIncrementalHint', disabled: busy, onSaved: () => summary.reload?.() })) : null,
    lock ? h('p', { className: 'ofm_note' }, lock.windowDays ? t.format('ct.lockWindowed', { days: lock.windowDays }) : t('ct.lockPlain')) : null,
    h('div', { className: 'ofm_row' },
      h('label', null, t('ct.account') + ' ', h('select', { value: account, disabled: busy, onChange: event => { setAccount(event.target.value); setNickname(accounts.find(row => row.id === event.target.value)?.nickname ?? '') } },
        h('option', { value: '' }, t('ct.pickAccount')),
        accounts.map(row => h('option', { value: row.id, key: row.id }, row.nickname ?? row.id)))),
      h('input', { 'aria-label': t('ct.nickname'), value: nickname, placeholder: t('ct.nickname'), disabled: !account || busy, onChange: event => setNickname(event.target.value) }),
      h('button', { className: 'ofm_btn', disabled: !account || busy, onClick: () => run(() => rpc('account.update', { accountId: account, patch: { nickname } })) }, t('ct.saveNickname')),
      h('button', { className: 'ofm_btn', disabled: !account || busy, onClick: () => run(() => rpc('account.reorder', { provider, orderedIds: [account, ...accounts.filter(row => row.id !== account).map(row => row.id)] })) }, t('ct.preferAccount')),
      h('button', { className: 'ofm_btn', disabled: !account || busy, onClick: () => run(() => rpc('account.reset', { accountId: account })) }, t('ct.resetThrottle'))),
    h('div', { className: 'ofm_row ofm_acts' },
      h('button', { className: 'ofm_btn', disabled: busy, onClick: () => run(backup) }, t('ct.exportBackup')),
      h('button', { className: 'ofm_btn', disabled: busy, onClick: () => file.current.click() }, t('ct.importBackup')),
      h('input', { ref: file, type: 'file', hidden: true, accept: '.json,application/json', onChange: importFile })),
    h('p', { className: 'ofm_note' }, t('ct.backupNote')),
    message ? h('div', { role: 'status', className: 'ofm_note' }, message,
      !status ? h('button', { type: 'button', className: 'ofm_btn ghost', disabled: busy, onClick: () => run(async () => {}) }, t('action.retry')) : null) : null)
}

function ChannelConsole({ summary }) {
  const [page, setPage] = React.useState('accounts')
  return h(React.Fragment, null,
    h('header', { className: 'dashboard-heading' },
      h('div', null, h('div', { className: 'heading-eyebrow' }, 'WORKSPACE / CHANNELS'),
        h('h1', null, t('ct.heading')), h('p', null, t('ct.sub')))),
    h('div', { className: 'ofm_seg', role: 'tablist', 'aria-label': t('ct.tabsAria') },
      [['accounts', t('ct.tabAccounts')], ['ledger', t('ct.tabLedger')], ['logs', t('ct.tabLogs')], ['tools', t('ct.tabTools')]].map(([id, name]) =>
        h('button', { key: id, role: 'tab', 'aria-selected': page === id, onClick: () => setPage(id) }, name))),
    page === 'accounts' ? h(ChannelBrowser, { rpc, summary })
      : page === 'ledger' ? h(LedgerPage, { t, ctx, summary })
        : page === 'logs' ? h(LogsPage, { t, ctx, summary })
          : h(ChannelTools, { summary }))
}

function EacPage({ summary }) {
  const [auth, onAuth] = React.useState(summary.eacAuth)
  const [, tick] = React.useState(0)
  const login = useEacLogin({ t, summary, onAuth })
  const { pool } = usePool()
  const reading = pool == null ? null : poolReading(pool)
  const locked = needsEacModelsAuth(auth)
  const checkedAt = auth?.checkedAt
  React.useEffect(() => {
    if (locked || checkedAt === undefined) return
    const timer = window.setTimeout(() => tick(n => n + 1),
      Math.max(1, checkedAt + EAC_STATUS_MAX_AGE_MS + 1 - Date.now()))
    return () => window.clearTimeout(timer)
  }, [checkedAt, locked])
  const eacModels = locked ? [] : filterEacChannelModels(summary.eacCatalog ?? summary.catalog ?? [])
  return h(React.Fragment, null,
    h('header', { className: 'dashboard-heading' },
      h('div', null, h('div', { className: 'heading-eyebrow' }, 'WORKSPACE / EAC'),
        h('h1', null, t('nav.eac')), h('p', null, t('eac.sub')))),
    h(EacAuth, { t, auth, eacLogin: login }),
    h('div', { className: 'ofm_hero' },
      h('h3', null, t('eac.poolTitle')),
      pool == null ? h('p', null, pool === undefined ? t('eac.poolLoading') : t('eac.poolUnavailable'))
        : h(React.Fragment, null,
          h(Tank, { pct: reading.pct, level: reading.level, size: 'xl' }),
          h('p', null, t.format('eac.poolLine', { inflight: pool.inflight, active: reading.active ?? t('eac.poolUnknown'), pool: pool.pool ?? t('eac.poolUnknown') })),
          h('p', null, capacityText(pool, t))))
    , h('div', { className: 'ofm_hero' },
      h('div', { className: 'ofm_row' }, h('h3', null, t('eac.modelsTitle')),
        h('button', { type: 'button', className: 'ofm_btn ghost', onClick: () => { void login.refresh?.(); summary.reload?.() } }, t('eac.modelsRefresh'))),
      eacModels.length === 0
        ? h('p', { className: 'ofm_note' }, t('eac.modelsEmpty'))
        : h('div', { className: 'ofm_directory' }, eacModels.map(model => h('div', { className: 'ofm_card', key: model.id, 'data-model-id': model.id },
          h('strong', null, displayModelName(model.name ?? model.id)), h('div', { className: 'ofm_note' }, displayModelName(model.id, true)),
          model.contextWindow ? h('span', { className: 'ofm_tag' }, `${t('tag.context')} ${formatCompact(model.contextWindow, numLocale())}`) : null)))))
}

let root
export function show(kind, summary) {
  if (!root) {
    requestLifetime = new AbortController()
    root = createRoot(document.getElementById('channel-root'))
  }
  root.render(h(ChannelErrorBoundary, { key: kind }, h(kind === 'eac' ? EacPage : ChannelConsole, { t, ctx, summary })))
}
export function hide() {
  requestLifetime.abort()
  if (root) { root.unmount(); root = undefined }
}
