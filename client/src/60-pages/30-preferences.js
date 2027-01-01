    const field = (label, control) => h('label', { className: 'ofm_field' }, h('span', null, label), control)

    // ── preferences ───────────────────────────────────────────────────────────
    function Preferences(props) {
      const { summary, t, onApply, busy, effects, toggleEffects } = props
      const settings = summary.settings
      const [draft, setDraft] = useState(settings)
      const dirtyFields = useRef(new Set())
      useEffect(() => {
        setDraft(current => ({
          ...settings,
          ...(dirtyFields.current.has('probeIntervalMinutes') ? { probeIntervalMinutes: current.probeIntervalMinutes } : {}),
          ...(dirtyFields.current.has('defaultMaxTokens') ? { defaultMaxTokens: current.defaultMaxTokens } : {}),
        }))
      }, [settings.probeIntervalMinutes, settings.defaultMaxTokens, summary.updatedAt])
      return h(Panel, null,
        h('div', { className: 'ofm_row', style: { gap: 20 } },
          h(Switch, { checked: settings.enabled !== false, label: t('pref.enabled'), onChange: () => onApply({ enabled: !(settings.enabled !== false) }) }),
          h(Switch, { checked: settings.exposeRegionModels !== false, label: t('pref.exposeRegion'), onChange: () => onApply({ exposeRegionModels: !(settings.exposeRegionModels !== false) }) }),
          h(EffectBadge, { t, kind: 'live' })),
        h('div', { className: 'ofm_row', style: { gap: 20 } },
          h(Switch, { checked: settings.hideFreeModels === true, disabled: busy, label: t('pref.hideFreeModels'), onChange: () => onApply({ hideFreeModels: settings.hideFreeModels !== true }) }),
          h(Switch, { checked: settings.hideEacModels === true, disabled: busy, label: t('pref.hideEacModels'), onChange: () => onApply({ hideEacModels: settings.hideEacModels !== true }) }),
          h(EffectBadge, { t, kind: 'live' })),
        /* 视觉特效开关原先在导航右上角；它只影响本机观感，属于「插件设置」
           而不是页面导航，放到这里和其余开关排在一起。 */
        toggleEffects === undefined ? null : h('div', { className: 'ofm_row', style: { gap: 20 } },
          h('span', { title: t('effects.hint') },
            h(Switch, { checked: effects === true, label: t('effects.enabled'), onChange: toggleEffects })),
          h('span', { className: 'ofm_note', style: { flex: '1 1 220px', minWidth: 0 } }, t('effects.hint'))),
        h('div', { className: 'ofm_row' },
          field(t('pref.interval'), h('input', { className: 'ofm_input', style: { maxWidth: 100 }, value: draft?.probeIntervalMinutes ?? 15, onChange: e => { dirtyFields.current.add('probeIntervalMinutes'); setDraft(c => ({ ...c, probeIntervalMinutes: Number(e.target.value.replace(/\D/g, '')) || 0 })) } })),
          field(t('pref.maxTokens'), h('input', { className: 'ofm_input', style: { maxWidth: 120 }, value: draft?.defaultMaxTokens ?? 32768, onChange: e => { dirtyFields.current.add('defaultMaxTokens'); setDraft(c => ({ ...c, defaultMaxTokens: Number(e.target.value.replace(/\D/g, '')) || 0 })) } })),
          h(EffectBadge, { t, kind: 'nextCycle' }),
          h(EffectBadge, { t, kind: 'nextRequest' }),
          h(Button, { kind: 'primary', disabled: busy, onClick: () => { Promise.resolve(onApply({ probeIntervalMinutes: draft.probeIntervalMinutes, defaultMaxTokens: draft.defaultMaxTokens })).then(result => { if (result === true) dirtyFields.current.clear() }).catch(() => {}) } }, t('forward.apply'))),
        h('div', { className: 'ofm_row', style: { gap: 20 } },
          h('span', { title: t('pref.autoProbeHint') }, h(Switch, { checked: settings.autoProbeModels === true, disabled: busy, label: t('pref.autoProbe'), onChange: () => onApply({ autoProbeModels: settings.autoProbeModels !== true }) })),
          h('span', { className: 'ofm_note', style: { flex: '1 1 260px', minWidth: 0 } }, t('pref.autoProbeHint')),
          h(EffectBadge, { t, kind: 'nextCycle' })),
        h('div', { className: 'ofm_row', style: { gap: 8 } },
          h('span', { className: 'ofm_pill' }, `${t('pref.egress')}: ${summary.egress?.ip ?? '—'}${summary.egress?.country ? ` (${summary.egress.country})` : ''}`),
          h('span', { className: 'ofm_pill' }, `${t('pref.probedAt')}: ${ago(summary.probedAt, t.locale)}`)))
    }

    // ── announcement center ──────────────────────────────────────────────────
