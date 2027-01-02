    const guideTaskNames = t => ({ code: t('guide.code'), creative: t('guide.creative'), document: t('guide.document'), vision: t('guide.images') })
    const guideStates = t => ({ available: t('guide.available'), listed: t('guide.listed'), unknown: t('guide.unprobed'), unavailable: t('guide.unavailable'), throttled: t('guide.throttled'), 'region-blocked': t('guide.region'), 'transport-unavailable': t('guide.transport') })
    const guideSources = t => ({ manual: t('guide.manual'), probe: t('guide.probe'), passive: t('guide.passive'), listing: t('guide.listing') })
    const guidePrompts = t => ({ code: t('guide.promptCode'), creative: t('guide.promptCreative'), document: t('guide.promptDocument'), vision: t('guide.promptVision') })
    const guideClearFilters = { availability: 'all', routable: 'all', vision: 'all', reasoning: 'all', minContext: 0, minOutput: 0 }
    const guideCapacity = (value, t) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value.toLocaleString(t.locale) : t('guide.unknown')
    const guideFlag = (value, t) => value === true ? t('guide.yes') : value === false ? t('guide.no') : t('guide.unknown')
    const guideReasonText = (model, filters, t) => [
      filters.vision === 'yes' && model.vision === true ? t('guide.reasonVision') : '',
      filters.reasoning === 'yes' && model.reasoning === true ? t('guide.reasonReasoning') : '',
      filters.minContext > 0 ? t('guide.reasonContext').replace('{n}', guideCapacity(filters.minContext, t)) : '',
      filters.minOutput > 0 ? t('guide.reasonOutput').replace('{n}', guideCapacity(filters.minOutput, t)) : '',
      filters.routable === 'yes' && model.routable === true ? t('guide.reasonRoutable') : '',
    ].filter(Boolean).join(' · ') || t('guide.reasonFacts')

    function guideFacts(model, t) {
      const measurement = guideMeasurement(model)
      return [
        [t('guide.score'), String(guideRankScore(model))],
        [t('guide.channel'), model.channel || t('guide.unknown')],
        [t('guide.context'), guideCapacity(model.contextWindow, t)],
        [t('guide.output'), guideCapacity(model.maxOutput, t)],
        [t('guide.vision'), guideFlag(model.vision, t)],
        [t('guide.reasoning'), guideFlag(model.reasoning, t)],
        [t('guide.availability'), guideStates(t)[guideAvailability(model)]],
        [t('guide.routable'), guideFlag(model.routable, t)],
        [t('guide.source'), guideSources(t)[model.availabilitySource] || t('guide.unknown')],
        [t('guide.ttft'), measurement.ttftMs === undefined ? t('guide.unknown') : `${measurement.ttftMs.toLocaleString(t.locale)} ms`],
        [t('guide.measuredAt'), measurement.at === undefined ? t('guide.unknown') : new Date(measurement.at).toLocaleString(t.locale)],
        [t('guide.sample'), measurement.sample ?? t('guide.unknown')],
        [t('guide.cost'), t('guide.unknown')],
      ]
    }

    function GuideCompare({ models, t, onClose }) {
      const dialog = useRef(null)
      useEffect(() => {
        const node = dialog.current
        const close = event => {
          if (event.key !== 'Escape') return
          const openDialogs = [...document.querySelectorAll('.ofm_scrim [aria-modal="true"]')]
          if (openDialogs.at(-1) !== node) return
          event.preventDefault()
          event.stopImmediatePropagation()
          onClose()
        }
        window.addEventListener('keydown', close, true)
        return () => window.removeEventListener('keydown', close, true)
      }, [onClose])
      return ReactDOM.createPortal(h('div', { className: 'ofm_scrim ofm_guidebackdrop', onClick: onClose },
        h('div', { className: 'ofm_modal ofm_guidecompare', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('guide.compare'), tabIndex: -1, ref: dialog, onClick: event => event.stopPropagation() },
          h('div', { className: 'ofm_annhead' }, h('h3', { className: 'ofm_anntitle' }, t('guide.compare'))),
          h('div', { className: 'ofm_annbody' }, h('p', null, t('guide.compareNote')),
            h('div', { className: 'ofm_guidetable' }, h('table', null,
              h('thead', null, h('tr', null, h('th', null, t('guide.fact')), models.map(model => h('th', { key: guideModelKey(model) }, model.name || model.id)))),
              h('tbody', null, guideFacts(models[0] ?? { id: '' }, t).map(([label], index) => h('tr', { key: label },
                h('th', { scope: 'row' }, label), models.map(model => h('td', { key: guideModelKey(model) }, guideFacts(model, t)[index][1])))))))),
          h('div', { className: 'ofm_modalfoot' }, h(Button, { onClick: onClose }, t('guide.close'))))), document.body)
    }

    function GuidePage({ t, data, go, goStudio }) {
      const [task, setTask] = useState('code')
      const [filters, setFilters] = useState(() => guideFiltersFor('code'))
      const [order, setOrder] = useState('recommended')
      const [catalog, setCatalog] = useState(() => data.catalog ?? [])
      const [pending, setPending] = useState(false)
      const [skeleton, setSkeleton] = useState(false)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [selected, setSelected] = useState([])
      const [comparing, setComparing] = useState(false)
      const [visibleCount, setVisibleCount] = useState(18)
      const live = useRef(false)
      const generation = useRef(0)
      const inFlight = useRef(false)
      useEffect(() => { setCatalog(data.catalog ?? []) }, [data.catalog])
      const refresh = useCallback(async () => {
        if (inFlight.current) return
        inFlight.current = true
        const current = ++generation.current
        setPending(true); setError('')
        const timer = setTimeout(() => { if (live.current && current === generation.current) setSkeleton(true) }, 200)
        try {
          const payload = await api('/summary')
          if (!Array.isArray(payload.catalog)) throw new Error(t('guide.failed'))
          if (live.current && current === generation.current) setCatalog(payload.catalog)
        } catch (reason) {
          if (live.current && current === generation.current) setError(String(reason?.message ?? reason))
        } finally {
          clearTimeout(timer)
          if (live.current && current === generation.current) { inFlight.current = false; setPending(false); setSkeleton(false) }
        }
      }, [t])
      useEffect(() => {
        live.current = true
        void refresh()
        return () => { live.current = false; generation.current++; inFlight.current = false }
      }, [refresh])
      useEffect(() => { setSelected(previous => previous.filter(key => catalog.some(model => guideModelKey(model) === key))) }, [catalog])
      const result = useMemo(() => selectGuideModels(catalog, filters), [catalog, filters])
      const ordered = useMemo(() => sortGuideModels(result.models, order), [result, order])
      const comparison = selected.map(key => catalog.find(model => guideModelKey(model) === key)).filter(Boolean)
      useEffect(() => { setVisibleCount(18) }, [task, filters, order])
      const patch = value => setFilters(previous => ({ ...previous, ...value }))
      const prompt = guidePrompts(t)[task]
      const showModel = model => {
        // Picker routes are shared across channels. Open the page that owns this model.
        if (model.nativeProvider === true) return goStudio ? goStudio('native') : go('subscriptions')
        if (model.accountChannel === true) return go('channels')
        if (model.channel === 'combo') return go('routing')
        if (model.channel === 'subscription') return go('subscriptions')
        if (model.channel === 'eac' || model.channel === 'aggregate') return go(model.channel)
        go(isFreePoolModel(model) ? 'free' : 'channels')
      }
      const select = (key, label, options) => h('label', { key }, label, h('select', { value: String(filters[key]), onChange: event => patch({ [key]: event.target.value }) },
        Object.entries(options).map(([value, name]) => h('option', { value, key: value }, name))))
      const booleanOptions = { all: t('guide.all'), yes: t('guide.yes'), no: t('guide.no') }
      return h('div', { className: 'ofm_page ofm_guide' },
        h('header', { className: 'ofm_hero ofm_glass' }, h('div', { className: 'ofm_pagehead' },
          h('div', { className: 'ofm_pagetitle' }, h('h2', null, t('guide.title')), h('p', { className: 'ofm_pagesub' }, t('guide.sub'))),
          h('div', { className: 'ofm_guideactions' }, h(Button, { disabled: pending, onClick: refresh }, t('guide.refresh')),
            h(Button, { disabled: !comparison.length, onClick: () => setComparing(true) }, `${t('guide.compare')} (${comparison.length}/3)`)))),
        h('div', { className: 'ofm_guidetasks', 'aria-label': t('guide.task') }, GUIDE_TASKS.map(id => h('button', {
          type: 'button', key: id, 'aria-pressed': task === id, className: 'ofm_btn', onClick: () => { setTask(id); setFilters(guideFiltersFor(id)); setNotice('') },
        }, guideTaskNames(t)[id]))),
        h('section', { className: 'ofm_guidefilters', 'aria-label': t('guide.filters') },
          select('availability', t('guide.availability'), { all: t('guide.all'), ...guideStates(t) }),
          select('routable', t('guide.routable'), booleanOptions), select('vision', t('guide.vision'), booleanOptions), select('reasoning', t('guide.reasoning'), booleanOptions),
          h('label', null, t('guide.minContext'), h('input', { type: 'number', min: 0, step: 1, value: filters.minContext, onChange: event => patch({ minContext: Math.max(0, Number(event.target.value) || 0) }) })),
          h('label', null, t('guide.minOutput'), h('input', { type: 'number', min: 0, step: 1, value: filters.minOutput, onChange: event => patch({ minOutput: Math.max(0, Number(event.target.value) || 0) }) })),
          h('label', null, t('guide.rank'), h('select', { value: order, onChange: event => setOrder(event.target.value) },
            h('option', { value: 'recommended' }, t('guide.orderRecommended')),
            h('option', { value: 'ttft' }, t('guide.orderTtft')),
            h('option', { value: 'context' }, t('guide.orderContext')),
            h('option', { value: 'name' }, t('guide.orderName')))),
          h(Button, { kind: 'ghost', onClick: () => setFilters(guideClearFilters) }, t('guide.clear'))),
        h('p', { className: 'ofm_note' }, t('guide.rankNote')),
        error ? h('div', { className: 'ofm_callout', role: 'alert' }, h('p', null, t('guide.failed'), ' ', error), h(Button, { disabled: pending, onClick: refresh }, t('guide.retry'))) : null,
        h('div', { className: 'ofm_note', role: 'status', 'aria-live': 'polite' }, t('guide.results').replace('{n}', String(result.total)), pending ? ` · ${t('guide.loading')}` : ''),
        notice ? h('div', { className: 'ofm_note', role: 'status', 'aria-live': 'polite' }, notice) : null,
        skeleton ? h('div', { className: 'ofm_guideskeleton', 'aria-hidden': 'true' }, h('span'), h('span'), h('span')) : null,
        h('div', { className: 'ofm_guidecards', 'aria-busy': pending }, ordered.slice(0, visibleCount).map((model, index) => {
          const key = guideModelKey(model), checked = selected.includes(key)
          return h('article', { className: 'ofm_guidecard', key }, h('h3', null, h('span', { className: 'ofm_guiderank' }, `#${index + 1}`), model.name || model.id), h('code', { className: 'ofm_guideid' }, model.id),
            h('p', { className: 'ofm_guidereason' }, guideReasonText(model, filters, t)),
            h('dl', null, guideFacts(model, t).map(([label, value]) => h('div', { key: label }, h('dt', null, label), h('dd', null, value)))),
            h('div', { className: 'ofm_guidecardactions' },
              h(Button, { kind: 'ghost', onClick: () => copy(model.id, ok => { if (live.current) setNotice(ok ? t('guide.copied') : t('guide.copyFailed')) }) }, t('guide.copyModelId')),
              h(Button, { kind: 'ghost', onClick: () => showModel(model) }, t('guide.openModels')),
              h('button', { type: 'button', className: 'ofm_btn', 'aria-pressed': checked, disabled: !checked && selected.length >= 3,
                onClick: () => setSelected(previous => checked ? previous.filter(id => id !== key) : [...previous, key].slice(0, 3)),
              }, checked ? t('guide.remove') : t('guide.addCompare'))))
        })),
        result.total > visibleCount ? h('div', { className: 'ofm_guideactions ofm_guidemore' },
          h(Button, { kind: 'ghost', onClick: () => setVisibleCount(count => Math.min(count + 18, result.total)) }, t('guide.showMore')),
          h('span', { className: 'ofm_note' }, t('guide.showing').replace('{shown}', String(Math.min(visibleCount, result.total))).replace('{total}', String(result.total)))) : null,
        !result.total ? h('div', { className: 'ofm_panel' }, h('p', null, t('guide.empty')), h(Button, { onClick: () => setFilters(guideClearFilters) }, t('guide.clear'))) : null,
        selected.length ? h('section', { className: 'ofm_panel ofm_guidecomparebar', 'aria-label': t('guide.compare') },
          h('div', { className: 'ofm_guideactions' }, h('h3', null, t('guide.compare')),
            h('span', { className: 'ofm_note' }, `${comparison.length}/3`),
            h(Button, { disabled: !comparison.length, onClick: () => setComparing(true) }, t('guide.compare'))),
          h('ul', null, comparison.map(model => h('li', { key: guideModelKey(model) },
            h('span', null, model.name || model.id), h('code', null, model.id),
            h(Button, { kind: 'ghost', onClick: () => setSelected(previous => previous.filter(id => id !== guideModelKey(model))) }, t('guide.remove')))))) : null,
        h('section', { className: 'ofm_panel ofm_guideprompt' }, h('div', { className: 'ofm_guideactions' }, h('h3', null, t('guide.prompt')),
          h(Button, { onClick: () => copy(prompt, ok => { if (live.current) setNotice(ok ? t('guide.copied') : t('guide.copyFailed')) }) }, t('guide.copy'))),
          task === 'creative' ? h('p', { className: 'ofm_note' }, t('guide.creativeNote')) : null,
          h('textarea', { 'aria-label': t('guide.prompt'), rows: 5, readOnly: true, value: prompt })),
        comparing ? h(GuideCompare, { models: comparison, t, onClose: () => setComparing(false) }) : null)
    }
