    function isFreePoolModel(model) {
      return !model.channel || model.channel === 'anonymous' || model.channel === 'kilo' || model.channel === 'extension'
    }

    function freePoolView(data) {
      const rows = (data.catalog ?? []).filter(isFreePoolModel)
      const counts = { available: 0, 'region-blocked': 0, unavailable: 0, throttled: 0, unknown: 0 }
      for (const model of rows) {
        const state = model.availabilitySource === 'listing' ? 'unknown' : model.availability
        counts[Object.hasOwn(counts, state) ? state : 'unknown']++
      }
      // 选择器可能保留暂时限流的模型；这些已知受阻模型不应抬高水位。
      const blocked = new Set(['throttled', 'unavailable', 'region-blocked'])
      const selectable = data.settings?.enabled === false ? 0 : rows.filter(model => {
        const state = model.availabilitySource === 'listing' ? 'unknown' : model.availability
        return !blocked.has(state) && !model.hiddenByUser && !model.hiddenByGroup && !model.hiddenByLane && !model.hiddenByAllowlist &&
          (model.route === 'our-free-model' ||
            (model.route === 'our-free-model-region' && data.settings?.exposeRegionModels !== false))
      }).length
      return { rows, counts, total: rows.length, selectable,
        anonymous: rows.filter(model => model.channel !== 'kilo').length,
        kilo: rows.filter(model => model.channel === 'kilo').length }
    }

    /** Keep the same freshness window as freshNvidiaAuthorization in src/aggregate.js. */
    function discoveryAccessStatus(auth, now = Date.now()) {
      if (auth?.verificationFailure === 'gateway-unreachable' || auth?.network?.gateway === 'unreachable') return 'unreachable'
      if (!auth || auth.unverified || auth.verificationFailure != null) return 'unverified'
      if (auth.available === false || auth.mode === null || auth.mode === 'direct') return 'noLane'
      if (auth.reason === 'unstarred') return 'needStar'
      if (auth.authorized === false && (!auth.local || auth.reason)) return 'loginRequired'
      if (auth.starred === false && (auth.local || auth.authorized === true)) return 'needStar'
      if (auth.authorized === false) return 'loginRequired'
      const age = now - auth.checkedAt
      if (auth.available === true && auth.mode === 'worker' && auth.authorized === true && auth.starred === true
          && Number.isFinite(auth.checkedAt) && age >= 0 && age <= 30_000) return 'verified'
      return 'unverified'
    }

    function isNvidiaNimModel(model) {
      return model.providerId === 'nvidia_nim' || (typeof model.id === 'string' && model.id.startsWith('nvidia_nim/'))
    }

    function modelTestBlocked(model, auth, settings) {
      if (settings?.enabled === false || model.needsReauth === true || model.available === false || model.kind === 'embedding') return true
      if (model.routable === false && !model.hiddenByUser && !model.hiddenByGroup && !model.hiddenByLane && !model.hiddenByAllowlist) return true
      if (isNvidiaNimModel(model)) return discoveryAccessStatus(auth) !== 'verified'
      if (model.channel !== 'eac' || auth?.mode === 'direct') return false
      return !auth?.authorized || auth.unverified === true || !!auth.verificationFailure || auth.starred === false || auth.regionUnavailable === true
    }

    /** Provider discovery stays separate from the routable model catalog. */
    function ProviderDiscovery(props) {
      const { t, summary, auth, eacLogin, go, goStudio, reloadSummary } = props
      const [state, setState] = useState({ status: 'loading', registry: [], configured: {} })
      const [query, setQuery] = useState('')
      const [attempt, setAttempt] = useState(0)
      const [access, setAccess] = useState('')
      const checking = access === 'checking'
      const current = discoveryAccessStatus(auth)
      useEffect(() => {
        if (current !== 'verified') return
        setAccess(previous => previous && previous !== 'checking' ? current : previous)
        const timer = setTimeout(() => setAccess(previous => !previous || previous === 'verified' ? 'unverified' : previous), auth.checkedAt + 30_001 - Date.now())
        return () => clearTimeout(timer)
      }, [current, auth?.checkedAt])
      const checkAccess = async () => {
        if (checking || eacLogin.busy) return
        setAccess('checking')
        try {
          const result = await eacLogin.refresh()
          setAccess(discoveryAccessStatus(result))
          if (result) reloadSummary()
        } catch {
          setAccess('unreachable')
        }
      }
      useEffect(() => {
        let alive = true
        api('/providers').then(value => {
          if (!alive) return
          setState({ status: 'ready', registry: Array.isArray(value?.registry) ? value.registry : [], configured: value?.configured?.providers ?? {} })
        }).catch(() => { if (alive) setState(current => ({ ...current, status: 'error' })) })
        return () => { alive = false }
      }, [attempt])
      if (state.status !== 'ready') return h('section', { className: 'ofm_provider_discovery ofm_panel', 'aria-busy': state.status === 'loading' ? 'true' : undefined },
        h('div', { className: 'ofm_paneltitle' }, t('agg.configuredTitle')),
        h('p', { className: 'ofm_note' }, state.status === 'loading' ? t('loading') : t('agg.loadFailed')),
        state.status === 'error' ? h('button', { type: 'button', className: 'ofm_btn ghost', onClick: () => { setState({ status: 'loading', registry: [], configured: {} }); setAttempt(value => value + 1) } }, t('retry')) : null)
      const rows = state.registry
      const outcome = access === 'verified' ? current : access
      const nimReady = current === 'verified' && (!outcome || outcome === 'verified')
      const contributions = new Map()
      for (const model of summary.catalog) {
        if (summary.settings.enabled === false || model.channel !== 'aggregate' || model.hiddenByUser || model.hiddenByGroup || model.hiddenByLane || model.hiddenByAllowlist) continue
        if (model.route !== 'our-free-model' && !(model.route === 'our-free-model-region' && summary.settings.exposeRegionModels !== false)) continue
        const id = model.providerId ?? model.id.split('/')[0]
        contributions.set(id, (contributions.get(id) ?? 0) + 1)
      }
      const needle = query.trim().toLocaleLowerCase()
      const matching = rows.map(provider => {
        const models = (provider.modelCatalog ?? provider.models ?? []).map(model => typeof model === 'string' ? { id: model, name: model } : model)
        const providerText = `${provider.name} ${provider.id} ${provider.category} ${provider.format}`.toLocaleLowerCase()
        const modelRows = models.filter(model => `${model.name ?? ''} ${model.id ?? ''}`.toLocaleLowerCase().includes(needle))
        return { provider, models: needle && !providerText.includes(needle) ? modelRows : models, matchesProvider: !needle || providerText.includes(needle) }
      }).filter(row => !needle || row.matchesProvider || row.models.length > 0)
      return h('section', { className: 'ofm_provider_discovery ofm_panel', 'aria-labelledby': 'ofm-provider-discovery-title' },
        h('div', { className: 'ofm_paneltitle', style: { flexWrap: 'wrap' } },
          h('span', { id: 'ofm-provider-discovery-title' }, t('mdl.discovery.title')),
          h('span', { className: 'ofm_sec_hint', role: 'status' }, t('mdl.discovery.count').replace('{shown}', String(matching.length)).replace('{total}', String(rows.length)))),
        h('p', { className: 'ofm_note' }, t('mdl.discovery.catalogNote')),
        h('div', { className: 'ofm_directoryactions' },
          goStudio ? h('button', { type: 'button', className: 'ofm_btn ghost', onClick: () => goStudio('overview') }, t('mdl.discovery.studio')) : null,
          !nimReady ? h('button', { type: 'button', className: 'ofm_btn ghost', onClick: () => go?.('eac') }, t('mdl.discovery.openEac')) : null,
          !nimReady ? h(StarButton, { t, repo: auth?.repo || undefined }) : null,
          h('button', { type: 'button', className: 'ofm_btn ghost', disabled: checking || eacLogin.busy, 'aria-busy': checking, onClick: checkAccess }, checking ? t('mdl.discovery.checking') : t('mdl.discovery.checkEac')),
          h('button', { type: 'button', className: 'ofm_btn ghost', onClick: () => go?.('aggregate') }, t('mdl.discovery.openProviders'))),
        outcome ? h('p', { className: 'ofm_directory_status', role: 'status', 'data-status': outcome }, t('mdl.discovery.' + outcome)) : null,
        h('input', { className: 'ofm_input', type: 'search', value: query, onChange: event => setQuery(event.target.value), 'aria-label': t('mdl.discovery.search'), placeholder: t('mdl.discovery.search') }),
        matching.length ? null : h('p', { className: 'ofm_note' }, t('mdl.discovery.empty')),
        h('div', { className: 'ofm_directory', style: { maxHeight: 'min(38vh, 360px)', overflow: 'auto' } }, matching.map(({ provider, models: modelRows }) => {
          const saved = state.configured[provider.id]
          const ready = saved?.enabled !== false && (saved?.hasKey === true || (saved && provider.authKind === 'none'))
          const locked = provider.id === 'nvidia_nim' && !nimReady
          const count = ready && !locked ? contributions.get(provider.id) ?? 0 : 0
          const stateLabel = locked ? t('mdl.discovery.starRequired')
            : count > 0 ? t('mdl.discovery.available')
              : saved?.enabled === false ? t('mdl.discovery.disabled')
                : ready ? t('mdl.discovery.configured') : t('mdl.discovery.setup')
          return h('article', { className: 'ofm_provider ofm_provider_discovery_card', key: provider.id, 'data-provider': provider.id },
            h('div', { className: 'ofm_cardhead' },
              h('span', { className: 'ofm_cardname', title: provider.name }, provider.name),
              h('span', { className: `ofm_tagpill${count > 0 ? ' free' : ''}` }, stateLabel)),
            h('div', { className: 'ofm_id' }, provider.id),
            h('div', { className: 'ofm_pickmeta' },
              h('span', { className: 'ofm_tag' }, provider.category ?? provider.authKind),
              h('span', { className: 'ofm_tag' }, t('agg.modelCount').replace('{n}', String(provider.modelCount ?? provider.models?.length ?? 0))),
              count > 0 ? h('span', { className: 'ofm_tag' }, t('agg.contributes').replace('{n}', String(count))) : null),
            locked ? h('p', { className: 'ofm_note' }, t('mdl.discovery.nimHelp'))
              : !ready ? h('p', { className: 'ofm_note' }, t('mdl.discovery.setupHelp'))
                : count === 0 ? h('p', { className: 'ofm_note' }, t('agg.contributesNone')) : null,
            modelRows.length > 0 && h('details', { className: 'ofm_provider_models', style: { paddingTop: 8, borderTop: '1px solid var(--dsw-alias-border-l1)', minWidth: 0 } },
              h('summary', null, t('mdl.discovery.browse').replace('{n}', String(modelRows.length))),
              h('ul', { style: { listStyle: 'none', padding: 0, margin: '8px 0 0', maxHeight: 240, overflow: 'auto' } }, modelRows.map(model => h('li', { key: model.id, style: { display: 'grid', gap: 4, padding: '7px 0', borderBottom: '1px solid var(--dsw-alias-border-l1)', minWidth: 0 } },
                h('span', { style: { overflowWrap: 'anywhere' } }, model.name ?? model.id),
                h('code', { style: { overflowWrap: 'anywhere' } }, model.id),
                h('span', { className: 'ofm_provider_model_facts' },
                  model.vision === true ? h('span', { className: 'ofm_tag' }, t('tag.vision')) : null,
                  model.reasoning === true ? h('span', { className: 'ofm_tag' }, t('tag.thinking')) : null,
                  model.contextWindow ? h('span', { className: 'ofm_tag' }, `${t('tag.context')} ${kilo(model.contextWindow)}`) : null))))),
            h('div', { className: 'ofm_directoryactions' },
              provider.credentialUrl ? h('a', { className: 'ofm_starlink', href: provider.credentialUrl, target: '_blank', rel: 'noreferrer noopener' }, t('agg.credential')) : h('span'),
              h('button', { type: 'button', className: 'ofm_btn primary', onClick: () => go('aggregate') }, ready ? t('agg.manage') : t('agg.connect')),
              locked ? h('button', { type: 'button', className: 'ofm_btn ghost', onClick: () => go('eac') }, t('mdl.discovery.openEac')) : null))
        })))
    }

    function Roster(props) {
      const { summary, t, onBench, benches = {}, auth, eacLogin, only, onApply, busy, go, goStudio, reloadSummary } = props
      const perfFigures = usePerfFigures()
      const [search, setSearch] = useState('')
      const [visibleCount, setVisibleCount] = useState(24)
      const [, setExpiredAt] = useState(0)
      useEffect(() => {
        if (discoveryAccessStatus(auth) !== 'verified') return
        const timer = setTimeout(() => setExpiredAt(auth.checkedAt), auth.checkedAt + 30_001 - Date.now())
        return () => clearTimeout(timer)
      }, [auth?.checkedAt])
      // 免费页与水位采用相同范围：匿名免费模型和 Kilo；其他付费来源留在各自页面。
      // EAC 模型仅在登录和 Star 核验有效时展示；暂停的托管模型始终不列出。
      const granted = useEacCatalogAccess(auth)
      const visible = summary.catalog.filter(m =>
        m.providerId !== 'eac_models' && !m.id?.startsWith('eac_models/'))
      const pool = only === undefined ? visible
        : only === 'eac' ? visible.filter(m => granted && m.channel === 'eac')
          : summary.catalog.filter(isFreePoolModel)
      const needle = only === undefined ? search.trim().toLocaleLowerCase() : ''
      const labels = VISIBILITY_LANE_LABEL(t)
      const roster = needle ? pool.filter(model => [model.name, model.id, model.channel, model.providerId, labels[model.visibilityLane]]
        .some(value => value && value.toLocaleLowerCase().includes(needle))) : pool
      // Featured rows lead their group: the pinned flag rides the catalog row, so
      // the order is the same on the EAC page and in the onboarding roster, and a
      // row that is not featured keeps its upstream order.
      const lead = list => [...list].sort((a, b) => (b.pinned === true ? 1 : 0) - (a.pinned === true ? 1 : 0))
      const available = lead(roster.filter(m => m.route === 'our-free-model'))
      const limited = lead(roster.filter(m => m.route === 'our-free-model-region'))
      const unlisted = lead(roster.filter(m => m.route !== 'our-free-model' && m.route !== 'our-free-model-region'))
      const policy = summary.settings.visibilityPolicy ?? { mode: 'blocklist', hiddenLanes: [], visibleIds: [] }
      const hiddenLanes = new Set(Array.isArray(policy.hiddenLanes) ? policy.hiddenLanes : [])
      const policyVisibleIds = new Set(Array.isArray(policy.visibleIds) ? policy.visibleIds : [])
      const laneRows = VISIBILITY_LANES.map(lane => ({
        lane,
        rows: summary.catalog.filter(model => model.visibilityLane === lane),
      })).filter(group => group.rows.length > 0)
      const savePolicy = patch => {
        const next = { ...policy, ...patch }
        if (Array.isArray(next.visibleIds) && next.visibleIds.length > 1000) {
          showToast({ title: t('visibility.policyTitle'), body: t('visibility.allowlistLimit'), tone: 'warn', holdMs: 7000 })
          return
        }
        onApply?.({ visibilityPolicy: next })
      }
      const toggleModel = onApply === undefined ? undefined : model => {
        const ids = summary.settings.hiddenModelIds ?? []
        if (model.hiddenByUser === true) {
          const hidden = new Set(Array.isArray(model.hiddenIds) && model.hiddenIds.length > 0 ? model.hiddenIds : [model.id])
          return onApply({ hiddenModelIds: ids.filter(id => !hidden.has(id)) })
        }
        if (policy.mode === 'allowlist') {
          const selected = new Set(Array.isArray(policy.visibleIds) ? policy.visibleIds : [])
          if (model.hiddenByAllowlist === true) {
            for (const id of Array.isArray(model.visibleIds) && model.visibleIds.length > 0 ? model.visibleIds : [model.id]) selected.add(id)
          } else {
            for (const id of Array.isArray(model.visibleIds) && model.visibleIds.length > 0 ? model.visibleIds : [model.id]) selected.delete(id)
          }
          return savePolicy({ visibleIds: [...selected] })
        }
        return onApply({ hiddenModelIds: ids.includes(model.id) ? ids : [...ids, model.id] })
      }
      const safeVisibilityConfirm = message => typeof window.confirm !== 'function' || window.confirm(message)
      const enterAllowlist = () => {
        const ids = [...new Set(summary.catalog.filter(model => model.route !== null).map(model => model.id))]
        if (ids.length > 1000) {
          showToast({ title: t('visibility.policyTitle'), body: t('visibility.allowlistLimit'), tone: 'warn', holdMs: 7000 })
          return
        }
        if (!safeVisibilityConfirm(t('visibility.allowlistConfirm').replace('{n}', String(ids.length)))) return
        savePolicy({ mode: 'allowlist', visibleIds: ids })
        showToast({ title: t('visibility.allowlist'), body: t('visibility.allowlistOn').replace('{n}', String(ids.length)), holdMs: 4800 })
      }
      const onlyLane = group => {
        const ids = group.rows.map(model => model.id)
        if (ids.length > 1000) {
          showToast({ title: t('visibility.policyTitle'), body: t('visibility.allowlistLimit'), tone: 'warn', holdMs: 7000 })
          return
        }
        const label = VISIBILITY_LANE_LABEL(t)[group.lane]
        if (!safeVisibilityConfirm(t('visibility.onlyLaneConfirm').replace('{lane}', label).replace('{n}', String(ids.length)))) return
        onApply?.({
          visibilityPolicy: {
            ...policy,
            mode: 'allowlist',
            hiddenLanes: [...hiddenLanes].filter(lane => lane !== group.lane),
            visibleIds: ids,
          },
          ...(group.lane === 'free' || group.lane === 'kilo'
            ? (summary.settings.hideFreeModels === true ? { hideFreeModels: false } : {}) : {}),
          ...(group.lane === 'eac'
            ? (summary.settings.hideEacModels === true ? { hideEacModels: false } : {}) : {}),
        })
      }
      const setLaneHidden = group => {
        const hide = !hiddenLanes.has(group.lane)
        const nextHidden = new Set(hiddenLanes)
        if (hide) nextHidden.add(group.lane)
        else nextHidden.delete(group.lane)
        const laneIds = new Set(group.rows.map(model => model.id))
        const nextVisible = new Set(policyVisibleIds)
        if (hide) for (const id of laneIds) nextVisible.delete(id)
        else if (policy.mode === 'allowlist') for (const id of laneIds) nextVisible.add(id)
        onApply?.({
          visibilityPolicy: { ...policy, hiddenLanes: [...nextHidden], visibleIds: [...nextVisible] },
          ...(group.lane === 'free' || group.lane === 'kilo'
            ? (summary.settings.hideFreeModels === true ? { hideFreeModels: false } : {}) : {}),
          ...(group.lane === 'eac'
            ? (summary.settings.hideEacModels === true ? { hideEacModels: false } : {}) : {}),
        })
      }
      // 只有拿到过明确判定（网关答过 /eac/status）且未授权时才上锁：状态未知
      // 不该显示一把凭空的锁；核验失败时沿用上次明确判定。
      const locked = auth?.available === true && (auth.authorized === false || auth.starred === false)
      // NIM/EAC require both explicit positive authorization and a positive Star
      // verdict. Unknown or partial auth state stays locked until /eac/status
      // can verify both fields.
      const nvidiaNimLocked = discoveryAccessStatus(auth) !== 'verified'
      const eacModelsLocked = auth?.available !== true || auth.mode !== 'worker'
        || auth.authorized !== true || auth.starred !== true || auth.unverified === true || auth.verificationFailure != null
      const count = only === undefined ? visibleCount : roster.length
      const renderCard = model => {
        const id = model.testModelId ?? model.id
        const label = model.nativeProvider ? model.providerId : labels[model.visibilityLane] ?? model.channel
        return h(ModelCard, {
          key: id, model, t, onBench, locked: model.channel === 'eac' && locked,
          sourceLabel: only === undefined && !['eac', 'kilo'].includes(model.channel) ? label : undefined,
          nvidiaNimLocked: nvidiaNimLocked && isNvidiaNimModel(model),
          eacModelsLocked: eacModelsLocked && (model.providerId === 'eac_models' || (typeof model.id === 'string' && model.id.startsWith('eac_models/'))),
          eacLogin,
          eacRegionUnavailable: model.channel === 'eac' && auth?.regionUnavailable === true,
          onVisibility: toggleModel, busy, perf: perfFigures[model.id],
          bench: benches[id], benchBlocked: modelTestBlocked(model, auth, summary.settings),
        })
      }
      const group = (title, list, hint) => list.length === 0 ? null
        : h('div', { className: 'ofm_sec', style: { gap: 8 } },
          h('div', { className: 'ofm_row' }, h('span', { className: 'ofm_sec_title', style: { fontSize: 12.5 } }, title),
            hint === undefined ? null : h('span', { className: 'ofm_sec_hint' }, hint)),
          h('div', { className: 'ofm_grid' }, list.map(renderCard)))
      // The lane closed at the gate is the one "no EAC models" case the page can
      // explain without a log (issue #60): on a host the kernel gave no profile,
      // the group never renders and nothing else on the page names the reason.
      const laneNote = summary.laneAvailable === false && !summary.catalog.some(m => m.channel === 'eac')
        ? h('p', { className: 'ofm_note' }, t('roster.noLane')) : null
      return h(Fragment, null,
        only !== 'eac' && eacLogin ? h(ProviderDiscovery, { t, summary, auth, eacLogin, go, goStudio, reloadSummary }) : null,
        laneNote,
        onApply === undefined ? null : h('div', { className: 'ofm_sec' },
          h('p', { className: 'ofm_note' }, t('visibility.hint')),
          h('div', { className: 'ofm_row' },
            h('span', { className: 'ofm_sec_title', style: { fontSize: 12.5 } }, t('visibility.policyTitle')),
            h(EffectBadge, { t, kind: 'live' }),
            h('span', { className: 'ofm_sec_hint' }, t('visibility.policySummary').replace('{hidden}', String(hiddenLanes.size)))),
          h(Switch, {
            checked: policy.mode === 'allowlist', disabled: busy,
            label: policy.mode === 'allowlist' ? t('visibility.allowlist') : t('visibility.blocklist'),
            onChange: () => policy.mode === 'allowlist'
              ? savePolicy({ mode: 'blocklist' })
              : enterAllowlist(),
          }),
          laneRows.length === 0 ? null : h('div', { className: 'ofm_policy', role: 'group', 'aria-label': t('visibility.policyTitle') },
            laneRows.map(group => {
              const selected = policy.mode === 'allowlist'
                && group.rows.length > 0
                && group.rows.every(model => policyVisibleIds.has(model.id))
              return h('div', {
                key: group.lane, className: 'ofm_lane',
                'data-hidden': hiddenLanes.has(group.lane) ? 'true' : 'false',
                'data-selected': selected ? 'true' : 'false',
              },
              h('span', { className: 'ofm_lanename' },
                h('span', null, VISIBILITY_LANE_LABEL(t)[group.lane]),
                h('span', { className: 'ofm_lanecount' }, String(group.rows.length)),
                hiddenLanes.has(group.lane) ? h('span', { className: 'ofm_tag' }, t('visibility.laneHidden')) : null),
              h('div', { className: 'ofm_laneactions' },
                h(Button, {
                  kind: 'ghost', disabled: busy,
                  'aria-pressed': hiddenLanes.has(group.lane) ? 'true' : 'false',
                  onClick: () => setLaneHidden(group),
                }, hiddenLanes.has(group.lane) ? t('visibility.showLane') : t('visibility.hideLane')),
                h(Button, { kind: 'ghost', disabled: busy, onClick: () => onlyLane(group) }, t('visibility.onlyLane'))))
            })),
          h(Switch, { checked: summary.settings.hideFreeModels === true, disabled: busy,
            label: t('pref.hideFreeModels'), onChange: () => onApply({ hideFreeModels: summary.settings.hideFreeModels !== true }) }),
          h(Switch, { checked: summary.settings.hideEacModels === true, disabled: busy,
            label: t('pref.hideEacModels'), onChange: () => onApply({ hideEacModels: summary.settings.hideEacModels !== true }) })),
        only === undefined ? h('div', { className: 'ofm_row' },
          h('input', { className: 'ofm_input', style: { flex: '1 1 180px', minWidth: 0 }, type: 'search', value: search,
            'aria-label': t('roster.search'), placeholder: t('roster.search'),
            onChange: event => { setSearch(event.target.value); setVisibleCount(24) } }),
          h('span', { className: 'ofm_note', role: 'status' }, roster.length === 0 ? t('roster.empty')
            : t('guide.showing').replace('{shown}', String(Math.min(count, roster.length))).replace('{total}', String(roster.length)))) : null,
        group(t('roster.selectable'), available.slice(0, count)),
        group(t('state.region-blocked'), limited.slice(0, Math.max(0, count - available.length)), t('hint.region')),
        group(t('visibility.unlisted'), unlisted.slice(0, Math.max(0, count - available.length - limited.length))),
        count < roster.length ? h(Button, { kind: 'ghost', onClick: () => setVisibleCount(current => current + 24) }, t('guide.showMore')) : null)
    }

    // ── dashboard ─────────────────────────────────────────────────────────────
    // ── pool panel (co-paid lane capacity & live pressure) ────────────────────
    // Numbers come from the gateway through the plugin backend (/pool), which
    // is the only place the sealed gateway URL exists. All of them are real:
    // capacity is the operator's actual provisioning rule (stars × 1.5, or a
    // configured count), and the load verdict — 畅通 / 繁忙 / 过载 — is computed
    // by the gateway process itself from its in-flight streams and event-loop
    // saturation, so the panel and the server can never disagree about the
    // color. The panel renders nothing at all when the host has no lane or the
    // gateway is dark — a gauge that lies would be worse than no gauge.
