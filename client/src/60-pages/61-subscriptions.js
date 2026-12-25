    const SUBSCRIPTION_PROVIDERS = {
      codex: 'Codex / ChatGPT', claude: 'Claude', gemini: 'Gemini', api: 'API',
    }

    function SubscriptionImport(props) {
      const { t, localProvider, busy, onImport, onCancel } = props
      const [provider, setProvider] = useState(localProvider ?? 'codex')
      const [label, setLabel] = useState('')
      const [modelText, setModelText] = useState('')
      const [mode, setMode] = useState('paste')
      const [json, setJson] = useState('')
      const [apiKey, setApiKey] = useState('')
      const [baseUrl, setBaseUrl] = useState('')
      const [format, setFormat] = useState('openai-chat')
      const [error, setError] = useState('')
      const [reading, setReading] = useState(false)
      const fileRef = useRef(null)
      const readEpoch = useRef(0)
      useEffect(() => () => { readEpoch.current++ }, [])
      const clearCredentials = () => {
        readEpoch.current++
        setJson(''); setApiKey(''); setError(''); setReading(false)
        if (fileRef.current) fileRef.current.value = ''
      }
      const readFile = async event => {
        const file = event.target.files?.[0]
        const epoch = ++readEpoch.current
        setError(''); setJson(''); setReading(false)
        if (!file) return
        if (file.size > 1024 * 1024) { setError(t('sub.fileTooLarge')); return }
        setReading(true)
        try {
          const contents = await file.text()
          if (epoch === readEpoch.current) setJson(contents)
        } catch {
          if (epoch === readEpoch.current) setError(t('sub.fileFailed'))
        } finally {
          if (epoch === readEpoch.current) setReading(false)
        }
      }
      const submit = async event => {
        event.preventDefault()
        if (busy || reading) return
        setError('')
        const models = [...new Set(parseModelIds(modelText))]
        if (models.length === 0 || models.length > 200 || models.some(id =>
          id.length > 240 || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(id) || id.startsWith('subscription:'))) {
          setError(t('sub.invalidModels')); return
        }
        const body = { provider, models, ...(label.trim() ? { label: label.trim() } : {}) }
        if (!localProvider && provider === 'api') {
          if (!apiKey.trim()) { setError(t('sub.keyRequired')); return }
          let endpoint
          try { endpoint = new URL(baseUrl) } catch { setError(t('sub.invalidEndpoint')); return }
          if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
            setError(t('sub.invalidEndpoint')); return
          }
          body.credentials = { apiKey: apiKey.trim() }
          body.baseUrl = endpoint.href.replace(/\/$/, '')
          body.format = format
        } else if (!localProvider) {
          let credentials
          try { credentials = JSON.parse(json.replace(/^\uFEFF/, '')) } catch { setError(t('sub.invalidJson')); return }
          if (credentials === null || typeof credentials !== 'object' || Array.isArray(credentials)) {
            setError(t('sub.invalidJson')); return
          }
          body.credentials = credentials
        }
        if (await onImport(localProvider ? 'import-local' : 'import', body)) {
          clearCredentials()
          onCancel()
        }
      }
      const disabled = busy || reading
      return h('form', { className: 'ofm_subform', onSubmit: submit, 'aria-label': t('sub.add'), 'aria-busy': disabled },
        h('div', { className: 'ofm_duo' },
          h('label', null, t('sub.provider'),
            h('select', {
              className: 'ofm_input', 'aria-label': t('sub.provider'), value: provider, disabled: disabled || !!localProvider,
              onChange: event => { clearCredentials(); setProvider(event.target.value) },
            }, Object.entries(SUBSCRIPTION_PROVIDERS).map(([id, name]) => h('option', { key: id, value: id }, name)))),
          h('label', null, t('sub.label'),
            h('input', { className: 'ofm_input', value: label, maxLength: 120, disabled,
              onChange: event => setLabel(event.target.value), autoComplete: 'off' }))),
        h('label', null, t('sub.models'),
          h('textarea', { className: 'ofm_input', value: modelText, rows: 3, disabled, spellCheck: false,
            onChange: event => setModelText(event.target.value) })),
        localProvider ? null : provider === 'api'
          ? h(Fragment, null,
            h('div', { className: 'ofm_duo' },
              h('label', null, t('sub.baseUrl'),
                h('input', { className: 'ofm_input', value: baseUrl, disabled, inputMode: 'url', autoComplete: 'off',
                  onChange: event => setBaseUrl(event.target.value) })),
              h('label', null, t('sub.format'),
                h('select', { className: 'ofm_input', 'aria-label': t('sub.format'), value: format, disabled, onChange: event => setFormat(event.target.value) },
                  ['openai-chat', 'openai-responses', 'anthropic-messages'].map(id => h('option', { key: id, value: id }, id))))),
            h('label', null, t('sub.key'),
              h('input', { className: 'ofm_input', type: 'password', value: apiKey, disabled, autoComplete: 'new-password',
                spellCheck: false, onChange: event => setApiKey(event.target.value) })))
          : h(Fragment, null,
            h('div', { className: 'ofm_seg', role: 'group', 'aria-label': t('sub.credentials') },
              h('button', { type: 'button', disabled, 'aria-pressed': mode === 'paste',
                onClick: () => { clearCredentials(); setMode('paste') } }, t('sub.paste')),
              h('button', { type: 'button', disabled, 'aria-pressed': mode === 'file',
                onClick: () => { clearCredentials(); setMode('file') } }, t('sub.upload'))),
            mode === 'paste'
              ? h('label', null, t('sub.credentials'),
                h('textarea', { className: 'ofm_input', value: json, rows: 5, disabled, autoComplete: 'off', spellCheck: false,
                  onChange: event => setJson(event.target.value) }))
              : h('label', null, t('sub.file'),
                h('input', { className: 'ofm_input', ref: fileRef, type: 'file', accept: '.json,application/json',
                  disabled: busy, onChange: readFile }))),
        error ? h('div', { className: 'ofm_callout ofm_error', role: 'alert' }, error) : null,
        h('div', { className: 'ofm_row' },
          h('button', { type: 'submit', className: 'ofm_btn primary', disabled }, disabled ? t('sub.working') : t('sub.import')),
          h(Button, { kind: 'ghost', disabled: busy, onClick: () => { clearCredentials(); onCancel() } }, t('sub.cancel'))))
    }

    function SubscriptionWindow({ t, window, fallback }) {
      const numeric = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
      const used = numeric(window?.usedPercent) ? window.usedPercent : null
      const remaining = numeric(window?.remainingPercent) ? window.remainingPercent : null
      const id = window?.id ?? window?.name ?? ''
      const label = fallback ?? (window?.kind === 'five_hour' || id === 'five_hour' ? t('sub.fiveHour')
        : window?.kind === 'weekly' || id === 'weekly' || id.startsWith('seven_day')
          ? t('sub.weekly') + (id.startsWith('seven_day_') ? ` · ${id.slice(10)}` : '')
          : window?.model ?? window?.name ?? id)
      const reset = typeof window?.resetsAt === 'string' ? Date.parse(window.resetsAt) : NaN
      return h('div', { className: 'ofm_subwindow' },
        h('span', null, label),
        h('strong', null, used !== null ? t('sub.used').replace('{n}', String(Math.round(used * 10) / 10))
          : remaining !== null ? t('sub.remaining').replace('{n}', String(Math.round(remaining * 10) / 10)) : t('sub.unknown')),
        used === null && remaining === null ? null : h('progress', {
          max: 100, value: used ?? 100 - remaining, 'aria-label': label,
        }),
        Number.isFinite(reset) ? h('span', { className: 'ofm_note' }, `${t('sub.resets')} `,
          h('time', { dateTime: window.resetsAt }, new Date(reset).toLocaleString(t.locale === 'zh' ? 'zh-CN' : t.locale === 'ru' ? 'ru-RU' : String(t.locale).toLowerCase().startsWith('id') ? 'id-ID' : 'en-US'))) : null)
    }

    function SubscriptionAccount({ t, account, busy, mutate }) {
      const [confirm, setConfirm] = useState(false)
      const quota = account.quota ?? {}
      const windows = Array.isArray(quota.windows) ? quota.windows : []
      const fiveHour = quota.fiveHour ?? windows.find(row => row.kind === 'five_hour' || row.id === 'five_hour' || row.name === 'five_hour')
      const weekly = quota.weekly ?? windows.find(row => row.id === 'seven_day' || row.id === 'weekly'
        || row.name === 'seven_day' || row.name === 'weekly')
      const sameWindow = (row, other) => other && (row === other || (row.id ?? row.name) === (other.id ?? other.name))
      const extra = windows.filter(row => row !== fiveHour && row !== weekly
        && !sameWindow(row, fiveHour) && !sameWindow(row, weekly))
      const checked = typeof quota.checkedAt === 'string' ? Date.parse(quota.checkedAt) : NaN
      const modelIds = (Array.isArray(account.models) ? account.models : []).map(model => typeof model === 'string' ? model : model.id)
      return h('article', { className: 'ofm_subaccount', 'data-subscription': account.id },
        h('div', { className: 'ofm_directoryactions' },
          h('div', null,
            h('h3', null, account.label ?? SUBSCRIPTION_PROVIDERS[account.provider]),
            h('span', { className: 'ofm_note' }, SUBSCRIPTION_PROVIDERS[account.provider] ?? account.provider)),
          h(Switch, { checked: account.enabled !== false, label: t('sub.enabled'), disabled: !!busy,
            onChange: () => mutate('enabled', { id: account.id, enabled: account.enabled === false }) })),
        h('div', { className: 'ofm_submeta' },
          h('span', null, `${t('sub.plan')}: ${quota.plan ?? t('sub.unknown')}`),
          h('span', null, `${t('sub.balance')}: `, quota.balance?.unlimited === true ? t('sub.unlimited')
            : typeof quota.balance?.amount === 'number' && Number.isFinite(quota.balance.amount)
              ? `${quota.balance.amount} ${quota.balance.unit === 'credits' ? t('sub.credits') : quota.balance.unit ?? ''}`
              : t('sub.unknown')),
          Number.isFinite(checked) ? h('span', null, `${t('sub.checked')}: `,
            h('time', { dateTime: quota.checkedAt }, new Date(checked).toLocaleString(t.locale === 'zh' ? 'zh-CN' : t.locale === 'ru' ? 'ru-RU' : String(t.locale).toLowerCase().startsWith('id') ? 'id-ID' : 'en-US'))) : null),
        quota.status === 'error' ? h('div', { className: 'ofm_callout ofm_error', role: 'alert' },
          h('b', null, t('sub.quotaFailed')), quota.error?.message ? h('span', null, quota.error.message) : null) : null,
        h('div', { className: 'ofm_subwindows' },
          h(SubscriptionWindow, { t, window: fiveHour, fallback: t('sub.fiveHour') }),
          h(SubscriptionWindow, { t, window: weekly, fallback: t('sub.weekly') }),
          extra.map((window, index) => h(SubscriptionWindow, { key: window.id ?? index, t, window }))),
        modelIds.length ? h('ul', { className: 'ofm_submodels', 'aria-label': t('sub.models') },
          modelIds.map(id => h('li', { key: id }, id))) : h('span', { className: 'ofm_note' }, t('sub.noModels')),
        h('div', { className: 'ofm_row' },
          h(Button, { disabled: !!busy, onClick: () => mutate('quota', { id: account.id }) },
            busy === `quota:${account.id}` ? t('sub.working') : t('sub.refreshQuota')),
          h(Button, { kind: 'ghost', disabled: !!busy, onClick: () => setConfirm(value => !value) }, confirm ? t('sub.cancel') : t('sub.remove'))),
        confirm ? h('div', { className: 'ofm_row' },
          h('span', null, t('sub.removeQuestion')),
          h(Button, { disabled: !!busy, onClick: () => mutate('remove', { id: account.id }) }, t('sub.confirmRemove'))) : null)
    }

    function SubscriptionsPage({ t, summary }) {
      const panel = usePanel(() => api('/subscriptions'), [])
      const [editor, setEditor] = useState(null)
      const [candidates, setCandidates] = useState(null)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const pending = useRef(false)
      const mutate = async (action, body) => {
        if (pending.current) return false
        pending.current = true
        setBusy(`${action}:${body.id ?? ''}`); setError('')
        try {
          const result = await post(`/subscriptions/${action}`, body, action === 'quota' ? 120_000 : 15_000)
          if (!Array.isArray(result.accounts)) throw new Error()
          panel.patch({ accounts: result.accounts })
          if (action !== 'quota') summary?.reload?.()
          return true
        } catch {
          // Never render a parse or transport error that might quote an import.
          setError(t('sub.operationFailed'))
          return false
        } finally { pending.current = false; setBusy('') }
      }
      const discover = async () => {
        if (pending.current) return
        pending.current = true
        setBusy('discover'); setError('')
        try {
          const result = await api('/subscriptions/discover', { timeout: 15_000 })
          const rows = result.accounts ?? result.candidates
          if (!Array.isArray(rows)) throw new Error()
          setCandidates(rows.filter(row => ['codex', 'claude', 'gemini'].includes(row.provider))
            .map(row => ({ id: row.id, provider: row.provider })))
        } catch { setError(t('sub.operationFailed')) }
        finally { pending.current = false; setBusy('') }
      }
      const accounts = panel.data?.accounts ?? []
      return h('div', { className: 'ofm_page ofm_subscriptions' },
        h('header', { className: 'ofm_directoryhero' },
          h('div', { className: 'ofm_pagehead' },
            h('div', { className: 'ofm_pagetitle' }, h('h2', null, t('sub.title'))),
            h(Pill, null, t('sub.accounts').replace('{n}', String(accounts.length)))),
          h('div', { className: 'ofm_row' },
            h(Button, { kind: 'primary', disabled: !!busy || panel.status !== 'ready',
              onClick: () => { setEditor({}); setError('') } }, t('sub.add')),
            h(Button, { disabled: !!busy || panel.status !== 'ready', onClick: discover },
              busy === 'discover' ? t('sub.working') : t('sub.discover')))),
        panel.status === 'loading' ? h(PanelSkeleton) : null,
        panel.error ? h(PanelError, { t, title: t('sub.loadFailed'), message: t('sub.operationFailed'), onRetry: panel.reload }) : null,
        error ? h('div', { className: 'ofm_callout ofm_error', role: 'alert' }, error) : null,
        editor ? h(SubscriptionImport, {
          key: editor.provider ?? 'manual', t, localProvider: editor.provider, busy: !!busy,
          onImport: mutate, onCancel: () => setEditor(null),
        }) : null,
        candidates !== null ? h('section', { className: 'ofm_subcandidates', 'aria-label': t('sub.candidates') },
          h('b', null, t('sub.candidates')),
          candidates.length === 0 ? h('span', { className: 'ofm_note' }, t('sub.noCandidates'))
            : candidates.map(row => h('div', { key: row.id, className: 'ofm_directoryactions' },
              h('span', null, SUBSCRIPTION_PROVIDERS[row.provider]),
              h(Button, { disabled: !!busy, onClick: () => { setEditor({ provider: row.provider }); setError('') } }, t('sub.review'))))) : null,
        panel.status === 'ready' ? accounts.length
          ? accounts.map(account => h(SubscriptionAccount, { key: account.id, t, account, busy, mutate }))
          : h('p', { className: 'ofm_note' }, t('sub.empty')) : null)
    }

    /** The segmented level picker the two prompt savers share. */
