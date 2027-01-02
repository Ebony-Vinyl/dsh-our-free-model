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

    function SponsorBanner({ t }) {
      return h('aside', { className: 'ofm_sponsor_banner', 'aria-label': t('sponsor.bannerTitle') },
        h('div', { className: 'ofm_sponsor_logo', 'aria-hidden': 'true' },
          h('img', { src: SPONSOR_LOGO, alt: '', width: 56, height: 56, style: { display: 'block', objectFit: 'contain', borderRadius: 'inherit' } })),
        h('div', { className: 'ofm_sponsor_bannerbody' },
          h('span', { className: 'ofm_sponsor_kicker' }, t('sponsor.bannerTag')),
          h('h3', null, t('sponsor.bannerTitle')),
          h('p', null, t('sponsor.bannerDescription'))),
        h('a', { className: 'ofm_sponsor_cta', href: SPONSOR_CARD_URL, target: '_blank', rel: 'noopener noreferrer' },
          h('span', null, t('sponsor.bannerCta')), h('span', { 'aria-hidden': 'true' }, '↗')))
    }

    function FreePage(props) {
      const { t, data, counts, summary, stats, eacAuth, eacLogin, busy, catalogBusy, apply, bench, benches, refresh, reprobe, effects, toggleEffects, go, goStudio } = props
      const [showAll, setShowAll] = useState(false)
      const { total, selectable, anonymous, kilo: kiloCount } = freePoolView(data)
      const ok = counts.available ?? 0
      const pct = total > 0 ? Math.max(0, Math.min(100, Math.round(100 * selectable / total))) : null
      const ratio = total > 0 ? selectable / total : 0
      // 颜色跟随可选比例；实际探测结果仍由下方五格状态独立显示。
      const level = ratio >= 0.6 ? 'ok' : ratio >= 0.3 ? 'busy' : 'over'
      return h('div', { className: 'ofm_page' },
        h(LaneLockBanner, { t, summary, busy }),
        h(SponsorBanner, { t }),
        h('header', { className: 'ofm_hero ofm_glass' },
          h('div', { className: 'ofm_pagehead' },
            h('div', { className: 'ofm_pagetitle' },
              h('h2', null, t('free.title')),
              h('p', { className: 'ofm_pagesub' }, t('free.sub'))),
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
                h('span', { className: `ofm_poolbadge ${level}` },
                  h('span', { className: 'ofm_pooldot' }),
                  `${t('free.tankLabel')} ${pct ?? '—'}%`),
                h(StarButton, { t })),
              h('div', { className: 'ofm_poolstats', title: t('free.statHint').replace('{total}', String(total)) },
                h('div', { className: 'ofm_stat' }, h('b', null, String(ok)), h('span', null, t('state.available'))),
                h('div', { className: `ofm_stat${(counts['region-blocked'] ?? 0) > 0 ? ' hot' : ''}` },
                  h('b', null, String(counts['region-blocked'] ?? 0)), h('span', null, t('state.region-blocked'))),
                h('div', { className: 'ofm_stat' }, h('b', null, String(counts.unavailable ?? 0)), h('span', null, t('state.unavailable'))),
                h('div', { className: `ofm_stat${(counts.throttled ?? 0) > 0 ? ' hot' : ''}` },
                  h('b', null, String(counts.throttled ?? 0)), h('span', null, t('state.throttled'))),
                h('div', { className: 'ofm_stat' }, h('b', null, String(counts.unknown ?? 0)), h('span', null, t('state.unknown')))),
              h('div', { className: 'ofm_poolmeta' },
                h('span', { className: 'ofm_note' }, total > 0
                  ? t('free.tankNote').replace('{selectable}', String(selectable)).replace('{total}', String(total))
                  : t('free.tankEmpty')),
                h('span', { className: 'ofm_note' }, t('free.sources').replace('{anonymous}', String(anonymous)).replace('{kilo}', String(kiloCount))),
                h('span', { className: 'ofm_note' }, t('meta.description'))),
              h('div', { className: 'ofm_row' },
                h(Button, { disabled: busy || catalogBusy, onClick: refresh }, catalogBusy || summary.status === 'loading' ? t('probing') : t('refresh')),
                h(Button, { disabled: busy || catalogBusy, onClick: reprobe }, t('reprobe')))))),
        h('div', { className: 'ofm_row ofm_quicknav', 'aria-label': t('nav.quickNav') },
          h('span', { className: 'ofm_note' }, t('nav.quickNav')),
          [['quota', 'nav.tab.quota'], ['ledger', 'nav.tab.ledger'], ['routing', 'nav.tab.routing'], ['gateway', 'nav.tab.gateway'], ['agents', 'nav.tab.agents'], ['extensions', 'nav.tab.extensions']].map(([id, key]) =>
            h('button', { key: id, type: 'button', className: 'ofm_btn ghost', onClick: () => go(id) }, t(key)))),
        h(Section, { title: t('section.models'), hint: t('section.modelsHint') },
          h('div', { className: 'ofm_row' },
            h('div', { className: 'ofm_seg', role: 'group', 'aria-label': t('section.models') },
              h('button', { type: 'button', 'aria-pressed': !showAll, onClick: () => setShowAll(false) }, `${t('free.title')} · ${total}`),
              h('button', { type: 'button', 'aria-pressed': showAll, onClick: () => setShowAll(true) }, `${t('roster.all')} · ${data.catalog.length}`))),
          h(Roster, { summary: data, t, onBench: bench, benches, auth: eacAuth, eacLogin, only: showAll ? undefined : 'free', onApply: apply, busy, go, goStudio, reloadSummary: summary.reload })),
        h(Section, { title: t('section.dash'), hint: t('section.dashHint') },
          stats.status === 'ready' && stats.data !== undefined ? h(Dashboard, { stats: stats.data, summary: data, t })
            : h('p', { className: 'ofm_note' }, t('loading'))),
        h(Section, { title: t('section.forward'), hint: t('section.forwardHint') }, h(Forward, { settings: data.settings, t, onApply: apply, busy })),
        h(Section, { title: t('section.egress'), hint: t('section.egressHint') }, h(Egress, { settings: data.settings, t, onApply: apply, busy })),
        h(Section, { title: t('section.laneExits'), hint: t('section.laneExitsHint') }, h(LaneExits, { summary: data, t, onApply: apply, busy, reloadSummary: summary.reload })),
        h(Section, { title: t('section.prefs'), hint: t('section.prefsHint') }, h(Preferences, { summary: data, t, onApply: apply, busy, effects, toggleEffects })),
        h(Section, { title: t('section.news'), hint: t('section.newsHint') }, h(NewsPanel, { t })))
    }

    /** The extension marketplace: discover, installed, and the safety contract. */
