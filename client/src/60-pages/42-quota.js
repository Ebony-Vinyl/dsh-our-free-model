    // ── 额度中心 ──────────────────────────────────────────────────────────────
    // 插件端与独立端读取同一份 /quota DTO。官方额度、历史采样和本地账本
    // 分开标注；查询失败保留上次有效值，不把未知画成 0。
    const QUOTA_SOURCE_LABEL = source => source === 'official' ? '官方额度'
      : source === 'local-ledger' ? '本地用量' : source === 'estimated' ? '估算' : '未知'
    const QUOTA_STATE_LABEL = state => state === 'ready' ? '正常' : state === 'error' ? '异常'
      : state === 'disabled' ? '停用' : state === 'expired' ? '已过期' : '未知'
    const quotaTime = value => value ? new Date(value).toLocaleString() : '—'
    const quotaNumber = value => Number.isFinite(value) ? new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(value) : '—'
    const quotaPercent = value => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null

    function QuotaRing({ value, label }) {
      const pct = quotaPercent(value)
      return h('div', { className: 'ofm_quota_ring', style: { '--quota-pct': pct === null ? '0%' : `${pct}%` }, 'aria-label': `${label} ${pct === null ? '未知' : `${Math.round(pct)}%`}` },
        h('span', null, h('strong', null, pct === null ? '—' : `${Math.round(pct)}%`), h('small', null, label)))
    }

    function QuotaMeter({ window, ring }) {
      const pct = quotaPercent(window.remainingPercent)
      return h('div', { className: 'ofm_quota_window' },
        h('div', { className: 'ofm_quota_windowhead' }, h('span', null, window.label ?? window.id), h('span', { className: 'ofm_note' }, window.unit ?? '')),
        ring ? h(QuotaRing, { value: pct, label: window.label ?? window.id })
          : h('div', { className: 'ofm_quota_bar' },
            h('div', { className: 'ofm_quota_track' }, h('span', { style: { width: `${pct ?? 0}%` }, 'data-known': pct !== null })),
            h('div', { className: 'ofm_quota_barlabels' },
              h('span', null, pct === null ? '剩余未知' : `剩余 ${Math.round(pct)}%`),
              h('span', null, window.remaining !== null && window.remaining !== undefined ? quotaNumber(window.remaining) : window.used !== null && window.used !== undefined ? `已用 ${quotaNumber(window.used)}` : '—'))),
        h('div', { className: 'ofm_quota_windowmeta' },
          h('span', null, window.resetsAt ? `重置 ${quotaTime(window.resetsAt)}` : '无重置时间'),
          h('span', null, window.state === 'known' ? '已知' : window.state ?? '未知')))
    }

    function QuotaAccountTile({ account, ring, selected, onSelect }) {
      return h('article', { className: `ofm_card ofm_quota_card ${selected ? 'is-selected' : ''}` },
        h('button', { type: 'button', className: 'ofm_quota_cardbutton', 'aria-pressed': selected, onClick: onSelect },
          h('div', { className: 'ofm_quota_cardhead' },
            h('div', null, h('strong', null, account.account?.name ?? account.account?.id), h('span', { className: 'ofm_note' }, account.account?.plan ?? account.account?.id)),
            h('span', { className: 'ofm_note' }, account.source?.stale ? '数据过期' : QUOTA_SOURCE_LABEL(account.source?.kind))),
          h('div', { className: 'ofm_quota_state' }, h('span', { className: `ofm_statusdot ${account.account?.state === 'ready' && account.source?.stale !== true ? 'ok' : 'warn'}` }), QUOTA_STATE_LABEL(account.account?.state), h('span', { className: 'ofm_note' }, account.observedAt ? quotaTime(account.observedAt) : '尚未刷新')),
          h('div', { className: 'ofm_quota_windows' }, account.windows?.length
            ? account.windows.slice(0, 3).map(window => h(QuotaMeter, { key: window.id, window, ring }))
            : h('p', { className: 'ofm_note' }, '该账号未返回额度窗口')),
          account.windows?.length > 3 ? h('p', { className: 'ofm_note' }, `+${account.windows.length - 3} 个额度窗口`) : null,
          h('div', { className: 'ofm_quota_cardfoot' }, h('span', { className: 'ofm_note' }, account.usage ? `本地 ${quotaNumber(account.usage.calls)} 次 · ${quotaNumber(account.usage.total)} tokens` : '本地用量未知'))))
    }

    function QuotaProviderCard({ provider, ring, selected, onSelect }) {
      const worst = provider.accounts.flatMap(account => (account.windows ?? []).map(window => ({ account, window })))
        .filter(row => typeof row.window.remainingPercent === 'number')
        .sort((left, right) => left.window.remainingPercent - right.window.remainingPercent)[0]
      return h('section', { className: 'ofm_card ofm_quota_provider', 'data-quota-provider': provider.key },
        h('header', { className: 'ofm_quota_providerhead' },
          h('div', null, h('h3', null, provider.name), h('span', { className: 'ofm_note' }, `${provider.kind === 'native' ? '原生供应商' : provider.kind === 'channel' ? '经典渠道' : '订阅账户'} · ${provider.accounts.length} 个账号`)),
          h('div', { className: 'ofm_quota_providerbadges' },
            h('span', { className: 'ofm_note' }, provider.abnormal > 0 ? `${provider.abnormal} 个异常` : '状态正常'),
            provider.nearExhaustion > 0 ? h('span', { className: 'ofm_note' }, `${provider.nearExhaustion} 个临近耗尽`) : null)),
        worst ? h('div', { className: 'ofm_quota_worst' }, h('span', null, `最紧张：${worst.account.account?.name ?? worst.account.account?.id} · ${worst.window.label ?? worst.window.id}`), h('strong', null, `${Math.round(worst.window.remainingPercent)}%`)) : null,
        h('div', { className: 'ofm_quota_accounts' }, provider.accounts.map(account => h(QuotaAccountTile, {
          key: account.key, account, ring, selected: selected === account.key, onSelect: () => onSelect(account.key),
        }))))
    }

    function legacyQuotaRow(provider, row, windowDays) {
      const accountId = row?.accountId ?? row?.id
      if (!accountId) return null
      const balance = row?.balance && typeof row.balance === 'object' ? row.balance : null
      const windows = (Array.isArray(balance?.packages) ? balance.packages : []).filter(item => item?.active !== false).map((item, index) => ({
        id: `credits:${item.name ?? index}`, label: item.name ?? '积分', unit: item.unit ?? 'credits',
        used: Number.isFinite(Number(item.used)) ? Number(item.used) : null,
        limit: Number.isFinite(Number(item.total)) ? Number(item.total) : null,
        remaining: Number.isFinite(Number(item.remaining)) ? Number(item.remaining) : null,
        remainingPercent: Number.isFinite(Number(item.remaining)) && Number(item.total) > 0
          ? Math.max(0, Math.min(100, Number(item.remaining) / Number(item.total) * 100)) : null,
        resetsAt: item.deductionEndTime ?? null, state: 'known',
      }))
      return {
        key: `channel:${provider}:${accountId}`,
        provider: { id: provider, name: provider, kind: 'channel' },
        account: { id: accountId, name: row.nickname ?? accountId, plan: row?.extra?.accountTier?.label ?? null, state: row.error ? 'error' : 'ready' },
        source: { kind: balance ? 'official' : 'unknown', label: balance ? '经典渠道官方余额' : '经典渠道未返回额度', fetchedAt: Date.now(), stale: Boolean(row.error), ...(row.error ? { error: { code: 'QUOTA_UNAVAILABLE', message: String(row.error) } } : {}) },
        windows,
        credits: balance && Number.isFinite(Number(balance.total)) ? { amount: Number(balance.total), unit: 'credits', source: 'official', ...(windowDays ? { windowDays } : {}) } : null,
        usage: null, observedAt: balance ? Date.now() : null, lastAttemptAt: Date.now(), history: [],
      }
    }

    function QuotaPage({ t, ctx }) {
      const { available, rpc } = useChannelRpc(ctx)
      const [data, setData] = useState(undefined)
      const [error, setError] = useState('')
      const [refreshing, setRefreshing] = useState(false)
      const [ring, setRing] = useState(false)
      const [query, setQuery] = useState('')
      const [selected, setSelected] = useState(undefined)
      const [message, setMessage] = useState('')
      const [thresholds, setThresholds] = useState([50, 20, 10])
      const [legacy, setLegacy] = useState([])
      const owner = useRef(0)
      const load = useCallback(async (force = false) => {
        const started = ++owner.current
        try {
          const value = force ? await post('/quota/refresh', {}, 180000) : await api('/quota', { timeout: 20000 })
          if (started === owner.current) { setData(value); setThresholds(value?.settings?.thresholds ?? [50, 20, 10]); setError('') }
          return true
        } catch (failure) {
          if (started === owner.current) setError(String(failure?.message ?? failure))
          return false
        }
      }, [])
      useEffect(() => {
        void load()
        const timer = setInterval(() => { if (!document.hidden) void load() }, 30000)
        return () => { owner.current++; clearInterval(timer) }
      }, [load])
      useEffect(() => {
        if (!available) { setLegacy([]); return }
        let live = true
        void Promise.allSettled(CHANNEL_PROVIDERS.map(async provider => {
          const value = await rpc('credits.balances', { provider }, 25000)
          const rows = (Array.isArray(value?.accounts) ? value.accounts : []).map(row => legacyQuotaRow(provider, row, value?.windowDays)).filter(Boolean)
          if (!rows.length) return null
          return {
            key: `channel:${provider}`, id: provider, name: provider, kind: 'channel',
            accounts: rows, healthy: rows.filter(row => row.account.state === 'ready').length,
            abnormal: rows.filter(row => row.account.state !== 'ready').length,
            nearExhaustion: rows.filter(row => row.windows.some(window => window.remainingPercent !== null && window.remainingPercent <= 20)).length,
            upcomingResets: 0, lastObservedAt: Date.now(),
          }
        })).then(results => { if (live) setLegacy(results.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : [])) })
        return () => { live = false }
      }, [available, rpc])
      const refresh = async () => {
        if (refreshing) return
        setRefreshing(true); setMessage(''); setError('')
        try {
          const ok = await load(true)
          setMessage(ok ? '额度已刷新' : '')
        } finally { setRefreshing(false) }
      }
      const setAuto = async minutes => {
        try {
          const value = await post('/quota/settings', { autoRefreshMinutes: minutes }, 20000)
          setData(value); setMessage(minutes > 0 ? `已开启自动刷新：每 ${minutes} 分钟` : '已关闭自动刷新')
        } catch (failure) { setError(String(failure?.message ?? failure)) }
      }
      const toggleThreshold = async value => {
        const next = thresholds.includes(value) ? thresholds.filter(item => item !== value) : [...thresholds, value].sort((a, b) => b - a)
        const previous = thresholds
        setThresholds(next)
        try { setData(await post('/quota/settings', { thresholds: next }, 20000)); setMessage('额度提醒阈值已保存') }
        catch (failure) { setThresholds(previous); setError(String(failure?.message ?? failure)) }
      }
      const needle = query.trim().toLowerCase()
      const mergedProviders = new Map()
      for (const provider of [...(data?.providers ?? []), ...legacy]) {
        if (!provider?.key) continue
        const existing = mergedProviders.get(provider.key)
        if (!existing) {
          mergedProviders.set(provider.key, { ...provider, accounts: [...(provider.accounts ?? [])] })
          continue
        }
        const accounts = new Map(existing.accounts.map(account => [account.key, account]))
        for (const account of provider.accounts ?? []) if (!accounts.has(account.key)) accounts.set(account.key, account)
        existing.accounts = [...accounts.values()]
      }
      const providers = [...mergedProviders.values()].map(provider => {
        const accounts = (provider.accounts ?? []).filter(account => needle === ''
          || `${provider.name} ${provider.id} ${account.account?.name} ${account.account?.id}`.toLowerCase().includes(needle))
        return {
          ...provider,
          accounts,
          healthy: accounts.filter(account => account.account?.state === 'ready' && account.source?.stale !== true
            && !(account.windows ?? []).some(window => window.remainingPercent !== null && window.remainingPercent !== undefined && window.remainingPercent <= 0)).length,
          abnormal: accounts.filter(account => ['error', 'disabled', 'dead'].includes(account.account?.state) || account.source?.error).length,
          nearExhaustion: accounts.filter(account => (account.windows ?? []).some(window => window.remainingPercent !== null && window.remainingPercent !== undefined && window.remainingPercent <= 20 && window.remainingPercent > 0)).length,
          upcomingResets: accounts.reduce((total, account) => total + (account.windows ?? []).filter(window => window.resetsAt
            && window.resetsAt > Date.now() && window.resetsAt - Date.now() <= 86400000).length, 0),
        }
      }).filter(provider => provider.accounts.length > 0)
      const accountCount = providers.reduce((total, provider) => total + provider.accounts.length, 0)
      const detail = providers.flatMap(provider => provider.accounts).find(account => account.key === selected)
      const allAccounts = [...mergedProviders.values()].flatMap(provider => provider.accounts ?? [])
      const summary = data ? {
        ...data.summary,
        providers: mergedProviders.size,
        accounts: allAccounts.length,
        healthy: allAccounts.filter(account => account.account?.state === 'ready' && account.source?.stale !== true
          && !(account.windows ?? []).some(window => window.remainingPercent !== null && window.remainingPercent !== undefined && window.remainingPercent <= 0)).length,
        abnormal: allAccounts.filter(account => ['error', 'disabled', 'dead'].includes(account.account?.state) || account.source?.error).length,
        nearExhaustion: allAccounts.filter(account => (account.windows ?? []).some(window => window.remainingPercent !== null && window.remainingPercent !== undefined && window.remainingPercent <= 20 && window.remainingPercent > 0)).length,
        upcomingResets: allAccounts.reduce((total, account) => total + (account.windows ?? []).filter(window => window.resetsAt
          && window.resetsAt > Date.now() && window.resetsAt - Date.now() <= 86400000).length, 0),
      } : undefined
      return h('div', { className: 'ofm_page ofm_quota' },
        h('header', { className: 'ofm_directoryhero' },
          h('div', { className: 'ofm_pagehead' },
            h('div', { className: 'ofm_pagetitle' }, h('h2', null, t('quota.title')), h('p', { className: 'ofm_pagesub' }, t('quota.sub'))),
            h('div', { className: 'ofm_row' },
              h('select', { className: 'ofm_input', 'aria-label': t('quota.auto'), value: data?.settings?.autoRefreshMinutes ?? 0, onChange: event => void setAuto(Number(event.target.value)) },
                h('option', { value: 0 }, t('quota.autoOff')), h('option', { value: 5 }, t('quota.auto5')), h('option', { value: 15 }, t('quota.auto15')), h('option', { value: 30 }, t('quota.auto30')), h('option', { value: 60 }, t('quota.auto60'))),
              h('button', { type: 'button', className: 'ofm_btn', disabled: refreshing, onClick: () => void refresh() }, refreshing ? t('quota.refreshing') : t('quota.refresh')))),
          h('div', { className: 'ofm_quota_metrics' },
            [
              { key: 'providers', label: t('quota.providers'), value: summary?.providers, detail: `${summary?.accounts ?? 0} 个账号` },
              { key: 'healthy', label: t('quota.healthy'), value: summary?.healthy, detail: `异常 ${summary?.abnormal ?? 0}` },
              { key: 'near', label: t('quota.near'), value: summary?.nearExhaustion, detail: '阈值 20%' },
              { key: 'resets', label: t('quota.resets'), value: summary?.upcomingResets, detail: '24 小时内' },
              { key: 'credits', label: t('quota.credits'), value: summary?.credits?.length ? summary.credits.map(row => `${quotaNumber(row.amount)} ${row.unit}`).join(' · ') : '—', detail: '按单位分组' },
              { key: 'local', label: t('quota.local'), value: summary?.localUsage ? quotaNumber(summary.localUsage.total) : '—', detail: `7 天 ${quotaNumber(summary?.localUsage?.week)} · 30 天 ${quotaNumber(summary?.localUsage?.month)}` },
            ].map(metric =>
              h('div', { className: 'ofm_card ofm_quota_metric', key: metric.key }, h('span', null, metric.label), h('strong', null, metric.value ?? '—'), h('small', null, metric.detail))))),
        error !== '' ? h('div', { className: 'ofm_callout ofm_error', role: 'alert' }, h('span', null, error), h('button', { type: 'button', className: 'ofm_btn ghost', onClick: () => void load() }, t('retry'))) : null,
        message !== '' ? h('div', { className: 'ofm_note', role: 'status' }, message) : null,
        h('div', { className: 'ofm_row' }, h('span', { className: 'ofm_note' }, '提醒阈值'),
          [50, 20, 10].map(value => h('button', { key: value, type: 'button', className: 'ofm_btn ghost', 'aria-pressed': thresholds.includes(value), onClick: () => void toggleThreshold(value) }, `${value}%`))),
        h('div', { className: 'ofm_directorytools' },
          h('label', null, t('quota.search'), h('input', { className: 'ofm_input', type: 'search', value: query, placeholder: t('quota.search'), onChange: event => setQuery(event.target.value) })),
          h('div', { className: 'ofm_seg', role: 'group', 'aria-label': t('quota.view') },
            h('button', { type: 'button', 'aria-pressed': !ring, onClick: () => setRing(false) }, t('quota.bars')),
            h('button', { type: 'button', 'aria-pressed': ring, onClick: () => setRing(true) }, t('quota.rings'))),
          h('span', { className: 'ofm_note' }, `${providers.length} 个供应商 · ${accountCount} 个账号`)),
        data?.alerts?.length ? h('section', { className: 'ofm_quota_alerts', 'aria-label': t('quota.alerts') },
          h('div', { className: 'ofm_quota_sectionhead' }, h('h3', null, t('quota.alerts')), h('span', { className: 'ofm_note' }, `${data.alerts.length} 条`)),
          h('div', { className: 'ofm_row ofm_quota_alertlist' }, data.alerts.slice(0, 12).map(alert => h('div', { className: 'ofm_quota_alert', key: alert.id },
            h('span', { className: 'ofm_note' }, alert.kind), h('span', null, alert.message))))) : null,
        h('div', { className: 'ofm_quota_layout' },
          h('div', { className: 'ofm_quota_grid' }, providers.map(provider => h(QuotaProviderCard, {
            key: provider.key, provider, ring, selected,
            onSelect: key => setSelected(key === selected ? undefined : key),
          }))),
          detail ? h('aside', { className: 'ofm_card ofm_quota_detail' },
            h('div', { className: 'ofm_quota_sectionhead' }, h('div', null, h('h3', null, detail.account?.name ?? detail.account?.id), h('span', { className: 'ofm_note' }, `${detail.provider?.name ?? detail.provider?.id} · ${detail.provider?.id}`)), h('span', { className: 'ofm_note' }, QUOTA_SOURCE_LABEL(detail.source?.kind))),
            detail.source?.error ? h('p', { className: 'ofm_callout ofm_error', role: 'alert' }, detail.source.error.message) : null,
            h('dl', { className: 'ofm_quota_facts' }, [['账号状态', QUOTA_STATE_LABEL(detail.account?.state)], ['套餐', detail.account?.plan ?? '未知'], ['最后刷新', quotaTime(detail.observedAt)], ['额度来源', detail.source?.label ?? '未知'], ['本地请求', detail.usage ? quotaNumber(detail.usage.calls) : '—'], ['本地 Token', detail.usage ? quotaNumber(detail.usage.total) : '—']].map(([label, value]) => h('div', { key: label }, h('dt', null, label), h('dd', null, value)))),
            h('h4', null, '额度窗口'), h('div', { className: 'ofm_quota_windows' }, detail.windows?.length ? detail.windows.map(window => h(QuotaMeter, { key: window.id, window, ring: false })) : h('p', { className: 'ofm_note' }, '供应商没有返回可识别的额度窗口。')),
            h('h4', null, '历史变化'), detail.history?.length ? h('div', { className: 'ofm_quota_history' }, detail.history.slice(-20).map((point, index) => h('div', { key: `${point.at}-${index}`, className: 'ofm_quota_historyrow' },
              h('span', null, quotaTime(point.at)), h('span', null, Object.entries(point.windows ?? {}).map(([id, value]) => `${id} ${Math.round(Number(value))}`).join(' · ') || '无窗口读数'), h('span', null, point.credits === null ? '—' : quotaNumber(point.credits))))) : h('p', { className: 'ofm_note' }, '还没有历史采样。刷新后保留最近 720 条小时级快照。'))
            : null),
        h('footer', { className: 'ofm_note ofm_quota_foot' }, h('span', null, '官方额度、历史快照与本地日志分开标注；查询失败保留上次有效值。'), h('span', null, data ? `更新于 ${quotaTime(data.generatedAt)}` : '')))
    }
