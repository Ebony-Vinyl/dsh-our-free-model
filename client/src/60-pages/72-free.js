    function LaneLockBanner(props) {
      const { t, summary, busy } = props
      // `summary` here is the `useAsync` wrapper (`{status, data, error,
      // reload}`), not the response body — `FreePage` receives both, and the
      // payload lives under `.data`. Reading `summary.laneGate` therefore always
      // saw `undefined` and the banner never rendered, which is exactly the
      // report this fixes: a locked lane with no way to see or clear it.
      // Accept a bare payload too, so the component is not hostage to its caller.
      const payload = summary?.data ?? summary
      const gate = payload?.laneGate
      const [pending, setPending] = useState(false)
      const [note, setNote] = useState('')
      if (gate === undefined || gate.ok !== false) return null
      // Relative wording, deliberately: an absolute clock time invites the user
      // to compare it against their own clock and timezone, and the interesting
      // fact is "that was N minutes ago, and it lifts in M minutes".
      const since = Number.isFinite(gate.since) ? ago(gate.since, t.locale) : '—'
      const until = Number.isFinite(gate.retryAt) ? ago(gate.retryAt, t.locale) : '—'
      // The upstream's own words, when the verdict recorded any. They are the
      // only evidence the user has about *why* this exit was refused, and the
      // summary sentence above is the plugin's paraphrase of it.
      const said = typeof gate.message === 'string' && gate.message.trim() !== '' ? gate.message.trim() : ''
      const release = async () => {
        setPending(true)
        setNote('')
        try {
          await post('/lane/clear')
          setNote(t('laneLock.released'))
          summary.reload?.()
        } catch (error) {
          setNote(t('laneLock.failed').replace('{message}', String(error?.message ?? error).slice(0, 140)))
        } finally {
          setPending(false)
        }
      }
      return h('div', { className: 'ofm_callout ofm_error', role: 'alert' },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, flex: 1, minWidth: 0 } },
          h('strong', null, t('laneLock.title')),
          h('span', null, (gate.state === 'locked' ? t('laneLock.locked') : t('laneLock.quota'))
            .replace('{since}', since).replace('{until}', until)),
          said === '' ? null : h('span', { className: 'ofm_mono', style: { opacity: 0.85, wordBreak: 'break-word' } }, said),
          h('span', { className: 'ofm_note' }, t('laneLock.stale')),
          h('span', { className: 'ofm_note' }, t('laneLock.hint')),
          note === '' ? null : h('span', { className: 'ofm_note', role: 'status' }, note)),
        h(Button, { kind: 'primary', busy: pending, disabled: busy || pending, onClick: release },
          pending ? t('laneLock.releasing') : t('laneLock.release')))
    }

    function FreePage(props) {
      const { t, data, summary, eacAuth, eacLogin, busy, catalogBusy, apply, bench, benches, refresh, reprobe } = props
      const { total, selectable, anonymous, kilo: kiloCount, counts: poolCounts } = freePoolView(data)
      const counts = props.counts ?? poolCounts
      const [showList, setShowList] = useState(false)
      const [query, setQuery] = useState('')
      const focusTarget = useRef(null)
      const moving = useRef(false)
      const navigate = open => {
        moving.current = true
        setShowList(open)
      }
      useEffect(() => {
        if (!moving.current) return
        moving.current = false
        focusTarget.current?.focus()
      }, [showList])
      if (showList) {
        const action = (label, text, path, handler) => h(Button, {
          kind: 'ghost', title: label, 'aria-label': label, disabled: busy || catalogBusy, onClick: handler,
        }, h(CatalogIcon, { path }), h('span', null, text))
        return h('div', { className: 'ofm_page ofm_catalog' },
          h(LaneLockBanner, { t, summary, busy }),
          h('div', { className: 'ofm_catalogbar' },
            h('button', { type: 'button', className: 'ofm_catalogback', ref: focusTarget,
              title: t('roster.back'), 'aria-label': t('roster.back'), onClick: () => navigate(false) },
              h(CatalogIcon, { path: 'M15 5l-7 7 7 7' })),
            h('h2', null, t('section.models')),
            h('input', { type: 'search', className: 'ofm_input', 'aria-label': t('roster.find'),
              placeholder: t('roster.find'), value: query, onChange: event => setQuery(event.target.value) }),
            h('div', { className: 'ofm_catalogactions' },
              action(t('refresh'), t('refresh'), REFRESH_PATH, refresh),
              action(t('reprobe'), t('roster.probe'), 'M2 12h5l3-8 4 16 3-8h5', reprobe))),
          catalogBusy || summary.status === 'loading' ? h('div', { role: 'status' }, t('probing')) :
            total === 0 ? h('div', { role: 'status' }, t('free.tankEmpty')) : null,
          h(Roster, { summary: data, t, onBench: bench, benches, auth: eacAuth, eacLogin, only: 'free',
            query, compact: true, onApply: apply, busy }))
      }
      const ok = counts.available ?? 0
      const pct = total > 0 ? Math.max(0, Math.min(100, Math.round(100 * selectable / total))) : null
      const ratio = total > 0 ? selectable / total : 0
      // 颜色跟随可选比例；实际探测结果仍由下方五格状态独立显示。
      const level = ratio >= 0.6 ? 'ok' : ratio >= 0.3 ? 'busy' : 'over'
      return h('div', { className: 'ofm_page' },
        h(LaneLockBanner, { t, summary, busy }),
        h('header', { className: 'ofm_hero ofm_glass ofm_poolsummary' },
          h('div', { className: 'ofm_pagehead' },
            h('div', { className: 'ofm_pagetitle' },
              h('h2', null, t('free.title'))),
            h('div', { className: 'ofm_pills' },
              h(Pill, { strong: true, tone: data.settings.enabled !== false ? 'ok' : 'err' }, data.settings.enabled !== false ? t('pref.enabled') : 'off'),
              /* Environment readiness: a missing Bun silently kills the official
                 free lane's inference — surface it where the lane lives. */
              data.bun === false ? h('span', { title: t('ext.bunHint') },
                h(Pill, { strong: true, tone: 'err' }, t('ext.bunMissing'))) : null,
              h(Pill, null, `${t('pref.egress')} ${data.egress?.country ?? data.egress?.ip ?? '—'}`),
              h(Pill, null, `${t('pref.probedAt')} ${ago(data.probedAt, t.locale)}`))),
          h('div', { className: 'ofm_tankrow' },
            h(Tank, { pct, level, size: 'xl', label: `${t('free.tankLabel')} ${pct ?? '—'}%` }),
            h('div', { className: 'ofm_tankside' },
              h('div', { className: 'ofm_pooltop' },
                total === 0 ? h('span', { className: 'ofm_poolempty', role: 'status' },
                  summary.status === 'loading' || catalogBusy ? t('probing') : t('free.tankEmpty'))
                  : h('span', { className: `ofm_poolbadge ${level}` },
                  h('span', { className: 'ofm_pooldot' }),
                  `${t('free.tankLabel')} ${pct}% · ${selectable}/${total}`),
                total === 0 ? null : h('div', { className: 'ofm_poolmeta' },
                  t('free.sources').replace('{anonymous}', String(anonymous)).replace('{kilo}', String(kiloCount)))),
              total === 0 ? null : h('div', { className: 'ofm_poolstats', title: t('free.statHint').replace('{total}', String(total)) },
                h('div', { className: 'ofm_stat' }, h('b', null, String(ok)), h('span', null, t('state.available'))),
                h('div', { className: `ofm_stat${(counts['region-blocked'] ?? 0) > 0 ? ' hot' : ''}` },
                  h('b', null, String(counts['region-blocked'] ?? 0)), h('span', null, t('state.region-blocked'))),
                h('div', { className: 'ofm_stat' }, h('b', null, String(counts.unavailable ?? 0)), h('span', null, t('state.unavailable'))),
                h('div', { className: `ofm_stat${(counts.throttled ?? 0) > 0 ? ' hot' : ''}` },
                  h('b', null, String(counts.throttled ?? 0)), h('span', null, t('state.throttled'))),
                h('div', { className: 'ofm_stat' }, h('b', null, String(counts.unknown ?? 0)), h('span', null, t('state.unknown')))),
              h('button', { type: 'button', className: 'ofm_catalogentry', ref: focusTarget,
                onClick: () => navigate(true) },
                h(CatalogIcon, { path: 'M8 6h13M8 12h13M8 18h13M3 6h.1M3 12h.1M3 18h.1' }),
                t('section.models'), h(CatalogIcon, { path: 'M9 5l7 7-7 7' }))))))
    }

    /** The extension marketplace: discover, installed, and the safety contract. */
