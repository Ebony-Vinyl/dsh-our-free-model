    // The display label must never replace the routing key in requests.
    const eacDisplayName = (value, catalog = false) => typeof value === 'string'
      ? (catalog === true || value.startsWith('eac_models/') || value.startsWith('eac/') || /\/nemotron-/i.test(value)
        ? value.slice(value.lastIndexOf('/') + 1) : value)
      : value
    function freshEacCatalog(auth) {
      const age = Date.now() - auth?.checkedAt
      return auth?.available === true && auth.mode === 'worker' && auth.authorized === true
        && auth.starred === true && auth.unverified !== true && auth.verificationFailure == null
        && auth.regionUnavailable !== true && Number.isFinite(auth.checkedAt) && age >= 0 && age <= 30_000
    }

    function useEacCatalogAccess(auth) {
      const [, tick] = useState(0)
      const granted = freshEacCatalog(auth)
      useEffect(() => {
        if (!granted) return
        const timer = setTimeout(() => tick(n => n + 1), Math.max(1, auth.checkedAt + 30_001 - Date.now()))
        return () => clearTimeout(timer)
      }, [granted, auth?.checkedAt])
      return granted
    }

    function ModelCard(props) {
      const { model: m, t, onBench, bench, locked, nvidiaNimLocked, eacModelsLocked, eacLogin, onVisibility, busy, perf, eacRegionUnavailable, sourceLabel, benchBlocked } = props
      const [perfOpen, setPerfOpen] = useState(false)
      const [benchOpen, setBenchOpen] = useState(false)
      useEffect(() => bench?.cancel, [bench?.cancel])
      // A new measurement replaces the previous result, so the detail pane
      // should not stay expanded over a result the user has not opened yet.
      useEffect(() => { if (bench?.running === true) setBenchOpen(false) }, [bench?.running])
      // Catalog rows may omit providerId, so retain the stable provider id as
      // a display-layer fallback instead of coupling this lock to model names.
      const isNvidiaNim = isNvidiaNimModel(m)
      const isEacModels = m.providerId === 'eac_models' || (typeof m.id === 'string' && m.id.startsWith('eac_models/'))
      const cardLocked = locked === true || (isNvidiaNim && nvidiaNimLocked === true) || (isEacModels && eacModelsLocked === true)
      const listed = m.availabilitySource === 'listing'
      const manual = m.availabilitySource === 'manual'
      const stateKey = `state.${m.availability}`
      const dim = !listed && m.availability !== 'available'
      const blockedByBroadRule = m.hiddenByGroup === true || m.hiddenByLane === true
      const visibleChoice = m.hiddenByUser !== true && m.hiddenByAllowlist !== true && !blockedByBroadRule
      const rung = (m.budgets ?? []).find(row => row.isDefault === true)
      // A model that declares its own thinking levels shows them beside the
      // ceiling tag, so the card names what the composer's Effort menu offers.
      // Each id is looked up with a literal call so the dictionary lint can see
      // the key, and an id with no translation falls back to the id itself.
      const levelName = id => id === 'disabled' || id === 'none' ? t('effort.off')
        : id === 'minimal' ? t('effort.minimal')
          : id === 'low' ? t('effort.low')
            : id === 'medium' ? t('effort.medium')
              : id === 'high' ? t('effort.high')
                : id === 'xhigh' ? t('effort.xhigh')
                  : id === 'max' ? t('effort.max') : id
      const levels = Array.isArray(m.efforts) && m.efforts.length > 0
        ? m.efforts.map(levelName).join(' / ')
        : undefined
      // Capability tags, translated from the ids the catalog derives. Every id
      // is looked up with a literal call so the dictionary lint can see the key
      // (an id with no entry is skipped rather than rendered raw).
      const CAPABILITY_TAGS = {
        'long-context': { label: () => t('tag.longContext'), title: () => t('tag.longContextTitle') },
        'long-output': { label: () => t('tag.longOutput'), title: () => t('tag.longOutputTitle') },
        vision: { label: () => t('tag.vision'), title: () => t('tag.visionTitle') },
        reasoning: { label: () => t('tag.thinking'), title: () => t('tag.thinkingTitle') },
        'thinking-levels': { label: () => t('tag.thinkingLevels'), title: () => t('tag.thinkingLevelsTitle') },
        fast: { label: () => t('tag.fast'), title: () => t('tag.fastTitle') },
        eac: { label: () => t('tag.eac'), title: () => t('tag.eacTitle') },
      }
      const capabilityTags = Array.isArray(m.tags) && m.tags.length > 0
        ? m.tags.map(id => CAPABILITY_TAGS[id] === undefined ? null : {
          id, label: CAPABILITY_TAGS[id].label(), title: CAPABILITY_TAGS[id].title(),
        }).filter(tag => tag !== null)
        : undefined
      return h('article', { className: 'ofm_card' + (dim ? ' dim' : '') + (m.pinned === true ? ' pinned' : '') },
        // Two rows, not one: the chips row carries the channel tag and the
        // badges, and the model name gets a full-width row of its own. They
        // used to share one flex line, where the name was the only child that
        // could shrink — so a card with EAC + NEW + 爆 + a status badge left it
        // about seven pixels and the name rendered as "EA…". A name is the one
        // thing on the card that must never be the thing that gives way.
        h('div', { className: 'ofm_cardhead' },
          sourceLabel ? h('span', { className: 'ofm_chantag' }, sourceLabel) : null,
          m.channel === 'eac' ? h('span', { className: 'ofm_chantag', title: t('tag.eacChannel') }, 'EAC') : null,
          cardLocked ? h('span', { className: 'ofm_chantag', title: isEacModels || isNvidiaNim ? t('eacModels.lockedTitle') : t('eac.lockedTitle') }, '🔒') : null,
          m.channel === 'kilo' ? h('span', { className: 'ofm_chantag', title: t('tag.kiloChannel') }, 'Kilo') : null,
          m.isNew === true ? h('span', { className: 'ofm_newtag', title: t('tag.newTitle') }, t('tag.new')) : null,
          m.hot === true ? h('span', { className: 'ofm_hottag', title: t('tag.hotTitle') }, t('tag.hot')) : null,
          eacRegionUnavailable
            ? h('span', { className: 'ofm_badge region-blocked', title: t('eac.pillUnreachable') }, t('eac.regionUnavailable'))
            : h('span', { className: 'ofm_badge ' + (listed ? 'unknown' : m.availability), title: listed ? t('hint.listed') : undefined }, listed ? t('state.listed') : t(stateKey))),
        h('div', { className: 'ofm_cardname', title: eacDisplayName(m.name) }, eacDisplayName(m.name)),
        h('div', { className: 'ofm_id', title: eacDisplayName(m.id, m.channel === 'eac') }, eacDisplayName(m.label ?? m.id, m.channel === 'eac')),
        h('div', { className: 'ofm_tags' },
          m.hiddenByUser === true ? h('span', { className: 'ofm_tag' }, t('visibility.hidden')) : null,
          m.hiddenByAllowlist === true ? h('span', { className: 'ofm_tag' }, t('visibility.notSelected')) : null,
          m.hiddenByLane === true ? h('span', { className: 'ofm_tag' }, t('visibility.laneHidden')) : null,
          m.fast === true ? h('span', { className: 'ofm_tag fast', title: t('tag.fastTitle') }, t('tag.fast')) : null,
          h('span', { className: 'ofm_tag' }, m.vision ? t('tag.vision') : t('tag.text')),
          m.reasoning ? h('span', { className: 'ofm_tag' }, m.canDisableThinking === false ? t('tag.thinkingShared') : t('tag.thinking')) : null,
          h('span', { className: 'ofm_tag' }, `${t('tag.context')} ${m.contextWindow > 0 ? kilo(m.contextWindow) : '—'}`),
          h('span', { className: 'ofm_tag' }, `${t('tag.output')} ${m.maxOutput > 0 ? kilo(m.maxOutput) : '—'}`),
          rung === undefined ? null
            : h('span', { className: 'ofm_tag', title: t('tag.rungTitle').replace('{ladder}', m.budgets.map(row => `${row.name} ${kilo(row.tokens)}`).join(' · ')) },
              `${t('tag.rung')} ${kilo(rung.tokens)}`),
          levels === undefined ? null
            : h('span', { className: 'ofm_tag', title: t('tag.levelsTitle') }, `${t('tag.levels')} ${levels}`)),
        // Capability tags answer a different question from the spec tags above:
        // those say "how big are its limits", these say "what is it good at"
        // (issue #869). Derived from the entry's own fields by
        // `capabilityTagsOf`, so a model with no declared facts gets no claim.
        capabilityTags === undefined ? null : h('div', { className: 'ofm_tags ofm_captags' },
          h('span', { className: 'ofm_caplabel' }, t('tag.capabilities')),
          capabilityTags.map(tag => h('span', {
            className: `ofm_tag cap ${tag.id}`,
            key: tag.id,
            title: tag.title,
          }, tag.label))),
        m.channel === 'eac' && locked === true
          ? h(Fragment, null,
            h('p', { className: 'ofm_note' }, t('eac.lockedNote')),
            eacLogin === undefined ? null : h('div', { className: 'ofm_row' },
              h(Button, { kind: 'primary', disabled: eacLogin.busy || eacLogin.pending !== null, onClick: eacLogin.login },
                eacLogin.busy ? t('eac.starting') : t('eac.login'))))
          : null,
        (isEacModels && eacModelsLocked === true) || (isNvidiaNim && nvidiaNimLocked === true)
          ? h(Fragment, null,
            h('p', { className: 'ofm_note' }, t('eacModels.lockedNote')),
            h('div', { className: 'ofm_row' },
              eacLogin === undefined ? null : h(Button, {
                kind: 'primary', disabled: eacLogin.busy || eacLogin.pending !== null, onClick: eacLogin.login,
              }, eacLogin.busy ? t('eac.starting') : t('eac.login')),
              h(StarButton, { t })))
          : null,
        listed ? h('p', { className: 'ofm_note' }, t('hint.listed'))
          : manual && m.availability !== 'available' ? h('p', { className: 'ofm_note' }, m.detail || t(stateKey))
          : m.availability === 'region-blocked' ? h('p', { className: 'ofm_note' }, t('hint.region'))
          : m.availabilityState === 'transport-unavailable'
            ? h('p', { className: 'ofm_note' }, m.detail || t('hint.transportUnavailable'))
          : m.availability === 'unknown' ? h('p', { className: 'ofm_note' }, t('hint.unknown'))
            : m.availability === 'unavailable' ? h('p', { className: 'ofm_note', title: m.detail ?? '' }, t('hint.hidden'))
              : h('div', { className: 'ofm_metrics' },
                m.ttftMs === undefined || m.ttftMs === 0 ? null : h('span', null, t('tag.latency'), ' ', h('b', null, Math.round(m.ttftMs)), ' ms'),
                h('span', null, manual ? t('pref.measuredAt') : t('pref.probedAt'), ' ', h('b', null, ago(m.probedAt, t.locale)))),
        m.canDisableThinking === false ? h('p', { className: 'ofm_note' }, t('hint.sharedBudget')) : null,
        perf === undefined || perf.settling === true ? null : h(Fragment, null,
          // The site's own performance strip, reproduced: a 24-tick success bar
          // under its rate, then latency and throughput, then 详情. The bar is
          // the whole point — it shows the shape of the day, not just its
          // average, so a model that was fine this morning and is failing now
          // cannot hide behind a healthy-looking mean.
          h('div', { className: 'ofm_perf' },
            h('dl', { className: 'ofm_perfstats' },
              h('div', { className: 'ofm_perfcol status' },
                h('dt', { className: 'ofm_perflabel', title: t('perf.rateTitle') },
                  h('span', null, t('perf.rate')),
                  h('span', { className: 'ofm_perfnum' }, `${perf.rate.toFixed(2)}%`)),
                h('dd', { className: 'ofm_perfbars', title: t('perf.barsTitle'), role: 'img',
                  'aria-label': t('perf.barsTitle') },
                  (perf.ticks ?? []).map((tick, i) => h('span', {
                    key: i, className: 'ofm_perfbar ' + perfTone(tick),
                  })))),
              h('div', { className: 'ofm_perfcol value' },
                h('dt', { className: 'ofm_perflabel' }, t('perf.latency')),
                h('dd', { className: 'ofm_perfnum wide' }, formatLatency(perf.latencyMs))),
              h('div', { className: 'ofm_perfcol value' },
                h('dt', { className: 'ofm_perflabel' }, t('perf.speed')),
                h('dd', { className: 'ofm_perfnum wide' }, formatSpeed(perf.speed)))),
            h('button', {
              type: 'button', className: 'ofm_perfmore', 'aria-expanded': perfOpen ? 'true' : 'false',
              onClick: () => setPerfOpen(open => !open),
            }, perfOpen ? t('perf.less') : t('perf.more'), h('span', { className: 'ofm_perfchev' }, perfOpen ? '▴' : '▾')),
            // The window the figures describe. Without it a reader has to guess
            // whether "92%" is this hour or the whole day — and the bar's shape
            // is only meaningful once you know how far back it reaches.
            h('p', { className: 'ofm_perfnote' },
              t('perf.windowNote').replace('{h}', String(perf.windowHours ?? 24)))),
          perfOpen ? h(PerfCharts, { modelId: m.id, t }) : null),
        onVisibility === undefined ? null : h('div', { className: 'ofm_sec' },
          h(Switch, { checked: visibleChoice, label: t('visibility.showModel'),
            disabled: busy || blockedByBroadRule, onChange: () => onVisibility(m) }),
          m.hiddenByGroup === true ? h('p', { className: 'ofm_note' }, t('visibility.groupHidden')) : null,
          m.hiddenByLane === true ? h('p', { className: 'ofm_note' }, t('visibility.laneHidden')) : null,
          m.hiddenByUser === true && (m.visibleIds ?? []).length > 0 ? h('p', { className: 'ofm_note' }, t('visibility.selectedBlocked')) : null),
        onBench === undefined ? null : h(Fragment, null,
          h('div', { className: 'ofm_row ofm_benchrow' },
            bench?.running && bench.cancel
              ? h(Button, { key: 'cancel', kind: 'ghost', onClick: bench.cancel, 'aria-label': `${t('bench.cancel')} · ${m.name || m.id}` }, t('bench.cancel'))
              : h(Button, { key: 'test', disabled: bench?.running === true || cardLocked || benchBlocked, onClick: () => onBench(m),
                'aria-label': `${t('bench.run')} · ${m.name || m.id}` }, t('bench.run')),
            bench?.running === true
              ? h('span', { className: 'ofm_note', role: 'status' }, t('bench.running'))
              : typeof bench?.result === 'string' && bench.result !== '' && benchOpen !== true
                ? h('span', { className: 'ofm_note ofm_benchbrief', role: 'status', title: bench.result }, bench.result)
                : null,
            bench?.running !== true && typeof bench?.result === 'string' && bench.result !== ''
              ? h('button', {
                type: 'button', className: 'ofm_perfmore ofm_benchmore',
                'aria-expanded': benchOpen ? 'true' : 'false',
                onClick: () => setBenchOpen(open => !open),
              }, benchOpen ? t('bench.less') : t('bench.more'))
              : null),
          // Long speed-test text lives in this pane. Collapsing it removes the
          // extra height so neighbouring cards can be compared again (#1253).
          benchOpen === true && typeof bench?.result === 'string' && bench.result !== ''
            ? h('p', { className: 'ofm_note ofm_benchdetail', role: 'status' }, bench.result)
            : null))
    }

    /**
     * The site's own per-model performance figures, for the roster's capsules.
     *
     * One read per roster mount, keyed by catalog id. It is best-effort by
     * design: a failure leaves the map empty and every card renders exactly as
     * it did before this feature — a card must never fail to draw because a
     * metrics endpoint was slow. The server hop exists because the site's
     * endpoint sends no CORS headers (see index.js `/perf`).
     */
    function usePerfFigures() {
      const [figures, setFigures] = useState({})
      useEffect(() => {
        let alive = true
        api('/perf').then(payload => {
          if (!alive) return
          const models = payload?.models
          setFigures(models !== null && typeof models === 'object' ? models : {})
        }).catch(() => { /* no figures: every card renders without a capsule */ })
        return () => { alive = false }
      }, [])
      return figures
    }

    /**
     * The panel 详情 opens: the site's two trend charts.
     *
     * Latency over time (blue) and availability over time (green, with the
     * sub-band samples marked red). Both read one hourly series; when the site
     * has none, a single line says so rather than an empty box.
     */
    function PerfCharts(props) {
      const { modelId, t } = props
      const { status, series } = usePerfSeries(modelId, true)
      if (status === 'loading') return h('p', { className: 'ofm_perfnote' }, t('perf.loading'))
      if (series === null) return h('p', { className: 'ofm_perfnote' }, t('perf.noSeries'))
      return h('div', { className: 'ofm_charts' },
        h('div', { className: 'ofm_chartblock' },
          h('div', { className: 'ofm_charthead' },
            h('span', { className: 'ofm_charttitle' }, t('perf.latencyTrend')),
            h('span', { className: 'ofm_chartsub' }, t('perf.latencySub'))),
          h(PerfTrendChart, {
            points: series, pick: point => point.latencyMs, min: 0, unit: ' ms',
            color: '#2563eb', t, label: t('perf.latencyTrend'),
          })),
        h('div', { className: 'ofm_chartblock' },
          h('div', { className: 'ofm_charthead' },
            h('span', { className: 'ofm_charttitle' }, t('perf.rateTrend')),
            h('span', { className: 'ofm_chartsub' }, t('perf.rateSub'))),
          h(PerfTrendChart, {
            points: series, pick: point => point.rate, min: 0, max: 100, unit: '%',
            color: '#10b981', t, label: t('perf.rateTrend'),
            // The site marks a sub-band sample in the error colour; a dip is
            // the whole reason this chart exists beside the average.
            tone: point => (point.rate !== null && point.rate < 90 ? '#ef4444' : '#10b981'),
          })))
    }

    /**
     * One model's hourly series, fetched when its 详情 is opened.
     *
     * Lazy on purpose: the roster shows twelve strips, and the charts behind
     * them would cost twelve extra requests to draw something nobody has asked
     * to see. `enabled` is false until the card expands.
     */
    function usePerfSeries(modelId, enabled) {
      const [state, setState] = useState({ status: 'idle', series: null })
      useEffect(() => {
        if (enabled !== true || typeof modelId !== 'string' || modelId === '') return undefined
        let alive = true
        setState({ status: 'loading', series: null })
        api(`/perf/series?model=${encodeURIComponent(modelId)}`, { timeout: 12000 }).then(payload => {
          if (!alive) return
          const series = Array.isArray(payload?.series) ? payload.series : null
          setState({ status: series === null ? 'none' : 'ready', series })
        }).catch(() => { if (alive) setState({ status: 'none', series: null }) })
        return () => { alive = false }
      }, [modelId, enabled])
      return state
    }

    /**
     * The site's two trend charts, drawn as SVG.
     *
     * The site renders them to a canvas; SVG is used here so the lines stay
     * crisp at any density and the theme's own text colours apply. The shape
     * matches: 60px of Y-axis labels, horizontal gridlines, a line with a dot
     * per sample, and hour labels along the bottom. The availability chart
     * marks the samples that fell below the healthy band in the error colour,
     * which is how the site shows an incident at a glance.
     */
    function PerfTrendChart(props) {
      const { points, pick, min, max, unit, color, t, tone } = props
      const W = 300
      const H = 116
      const pad = { left: 34, right: 6, top: 8, bottom: 18 }
      const rows = points.filter(point => pick(point) !== null && pick(point) !== undefined)
      if (rows.length < 2) return h('p', { className: 'ofm_perfnote' }, t('perf.noSeries'))
      const lo = min === undefined ? 0 : min
      const hi = max === undefined ? Math.max(...rows.map(pick)) : max
      // Five gridlines on a round ladder, the way the site labels its axis
      // (0 / 60k / 120k / 180k / 240k / 300k) — not the raw peak, which would
      // print 20303 and 60908. The line scales to the same top the axis shows,
      // so a point never floats above its own gridline.
      const top = max === undefined ? niceCeil(hi) : hi
      const span = top - lo || 1
      const x = i => pad.left + (i / (rows.length - 1)) * (W - pad.left - pad.right)
      const y = v => pad.top + (1 - (v - lo) / span) * (H - pad.top - pad.bottom)
      const path = rows.map((point, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(pick(point)).toFixed(1)}`).join(' ')
      const ticks = Array.from({ length: 5 }, (_, i) => lo + (span * i) / 4)
      const tickLabel = value => unit === '%'
        ? `${Math.round(value)}%`
        : value >= 1000 ? `${Math.round(value / 1000)}k ms` : `${Math.round(value)} ms`
      const hourLabel = ts => {
        const d = new Date(ts * 1000)
        return `${String(d.getHours()).padStart(2, '0')}:00`
      }
      return h('svg', { className: 'ofm_chart', viewBox: `0 0 ${W} ${H}`, role: 'img',
        'aria-label': props.label },
        ticks.map((tick, i) => h('g', { key: i },
          h('line', { x1: pad.left, x2: W - pad.right, y1: y(tick), y2: y(tick),
            className: 'ofm_chartgrid', strokeDasharray: i === 0 ? undefined : '3 3' }),
          h('text', { x: pad.left - 5, y: y(tick) + 3, className: 'ofm_chartaxis', textAnchor: 'end' },
            tickLabel(tick)))),
        h('path', { d: path, fill: 'none', stroke: color, strokeWidth: 1.6,
          strokeLinejoin: 'round', strokeLinecap: 'round' }),
        rows.map((point, i) => h('circle', {
          key: i, cx: x(i), cy: y(pick(point)), r: 1.9,
          fill: tone === undefined ? color : tone(point),
          className: 'ofm_chartdot',
        })),
        // Four hour labels across the window, as the site spaces them.
        [0, Math.floor(rows.length / 3), Math.floor((rows.length * 2) / 3), rows.length - 1].map((idx, i) => h('text', {
          key: `x${i}`, x: x(idx), y: H - 5, className: 'ofm_chartaxis',
          textAnchor: i === 0 ? 'start' : i === 3 ? 'end' : 'middle',
        }, hourLabel(rows[idx].ts))))
    }

    /**
     * One bar's colour, using the site's own thresholds.
     *
     * The model square colours each hourly tick emerald at 99 and above, amber
     * from 90, red below — and grey for an hour with no sample. Copying those
     * cut-offs is the point: the same day must look the same in both places.
     */
    function perfTone(rate) {
      if (rate === null || rate === undefined) return 'none'
      const n = Number(rate)
      if (!Number.isFinite(n)) return 'none'
      if (n >= 99) return 'good'
      if (n >= 90) return 'fair'
      return 'poor'
    }

    /**
     * The next round number at or above `value`, for an axis top.
     *
     * 60908 → 70000, 300000 → 300000, 96 → 100. One significant-figure step
     * above the data, so the top gridline is always a number a reader can hold
     * in their head rather than the exact peak of the sample.
     */
    function niceCeil(value) {
      const n = Number(value)
      if (!Number.isFinite(n) || n <= 0) return 1
      const magnitude = 10 ** Math.floor(Math.log10(n))
      for (const step of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
        const candidate = step * magnitude
        if (candidate >= n) return candidate
      }
      return 10 * magnitude
    }

