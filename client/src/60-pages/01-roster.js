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

    function Roster(props) {
      const { summary, t, onBench, benches = {}, auth, eacLogin, only, onApply, busy } = props
      const perfFigures = usePerfFigures()
      // 免费页与水位采用相同范围：匿名免费模型和 Kilo；其他付费来源留在各自页面。
      const granted = useEacCatalogAccess(auth)
      const visible = granted ? summary.catalog : summary.catalog.filter(m =>
        m.channel !== 'eac' && m.providerId !== 'nvidia_nim' && !m.id?.startsWith('nvidia_nim/'))
      const roster = only === undefined ? visible
        : only === 'eac' ? visible.filter(m => m.channel === 'eac')
          : summary.catalog.filter(isFreePoolModel)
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
      const locked = auth?.available === true && auth.authorized === false
      // NIM requires both explicit positive authorization and a positive Star
      // verdict. Unknown or partial auth state stays locked until /eac/status
      // can verify both fields.
      const nvidiaNimLocked = auth?.available !== true || auth.mode !== 'worker'
        || auth.authorized !== true || auth.starred !== true || auth.unverified === true || auth.verificationFailure != null
      const group = (title, list, hint) => list.length === 0 ? null
        : h('div', { className: 'ofm_sec', style: { gap: 8 } },
          h('div', { className: 'ofm_row' }, h('span', { className: 'ofm_sec_title', style: { fontSize: 12.5 } }, title),
            hint === undefined ? null : h('span', { className: 'ofm_sec_hint' }, hint)),
          h('div', { className: 'ofm_grid' }, list.map(m => h(ModelCard, {
            key: m.id, model: m, t, onBench, locked: m.channel === 'eac' && locked,
            nvidiaNimLocked: nvidiaNimLocked && (m.providerId === 'nvidia_nim' || (typeof m.id === 'string' && m.id.startsWith('nvidia_nim/'))), eacLogin,
            eacRegionUnavailable: m.channel === 'eac' && auth?.regionUnavailable === true,
            onVisibility: toggleModel, busy,
            perf: perfFigures[m.id],
            bench: { running: benches[m.id]?.running === true, ...benches[m.id]?.result === undefined ? {} : { result: benches[m.id].result } },
          }))))
      // The lane closed at the gate is the one "no EAC models" case the page can
      // explain without a log (issue #60): on a host the kernel gave no profile,
      // the group never renders and nothing else on the page names the reason.
      const laneNote = summary.laneAvailable === false && !summary.catalog.some(m => m.channel === 'eac')
        ? h('p', { className: 'ofm_note' }, t('roster.noLane')) : null
      return h(Fragment, null,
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
        group(t('roster.selectable'), available),
        group(t('state.region-blocked'), limited, t('hint.region')),
        group(t('visibility.unlisted'), unlisted))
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
