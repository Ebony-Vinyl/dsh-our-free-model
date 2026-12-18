    function EacPage(props) {
      const { t, data, summary, eacAuth, setEacAuth, eacLogin, busy, catalogBusy, apply, bench, benches, refresh, reprobe } = props
      const { pool, poolError } = usePool()
      const reading = pool === undefined || pool === null ? null : poolReading(pool)
      const levelText = reading === null ? '' : reading.level === 'over' ? t('pool.levelOver') : reading.level === 'busy' ? t('pool.levelBusy') : t('pool.levelOk')
      const granted = useEacCatalogAccess(eacAuth)
      const eacCount = granted ? data.catalog.filter(m => m.channel === 'eac').length : 0
      const reasonText = pool === null
        ? (({ 'no-lane': t('pool.reasonNoLane'), 'gateway-status': t('pool.reasonGateway'), malformed: t('pool.reasonMalformed'), unreachable: t('pool.reasonUnreachable') })[poolError]
          ?? (poolError !== '' ? poolError : t('pool.reasonUnknown')))
        : ''
      return h('div', { className: 'ofm_page' },
        h(SponsorBanner, { t }),
        h('header', { className: 'ofm_hero ofm_glass' },
          h('div', { className: 'ofm_pagehead' },
            h('div', { className: 'ofm_pagetitle' },
              h('h2', null, t('eac.title')),
              h('p', { className: 'ofm_pagesub' }, t('eac.sub'))),
            h('div', { className: 'ofm_pills' },
              eacStatusBadges(eacAuth, t),
              h(Pill, null, `${t('section.models')} ${eacCount}`),
              h(Pill, null, `${t('pref.egress')} ${data.egress?.country ?? data.egress?.ip ?? '—'}`))),
          h('div', { className: 'ofm_tankrow' },
            h(Tank, { pct: reading?.pct ?? null, level: reading?.level ?? 'ok', size: 'xl', label: `${t('eac.tankLabel')} ${reading?.rawPct ?? '—'}%` }),
            h('div', { className: 'ofm_tankside' },
              h('div', { className: 'ofm_pooltop' },
                reading === null
                  ? h('span', { className: 'ofm_poolbadge' }, h('span', { className: 'ofm_pooldot' }),
                    pool === undefined ? t('loading') : t('pool.unavailable').replace('{reason}', reasonText))
                  : h('span', { className: `ofm_poolbadge ${reading.level}` },
                    h('span', { className: 'ofm_pooldot' }),
                    `${levelText} · ${t('pool.live')} ${pool.inflight}`),
                // 未授权时把登录入口放到页头：撞到「没授权」的用户第一眼看到的
                // 位置就该有钥匙，而不是要先找到下方的授权区。
                eacAuth?.available === true && eacAuth?.authorized === false
                  ? h(Button, { kind: 'primary', disabled: eacLogin.busy || eacLogin.pending !== null, onClick: eacLogin.login },
                    eacLogin.busy ? t('eac.starting') : t('eac.login'))
                  : null,
                h(Button, { kind: 'ghost', disabled: eacLogin.diagnosticsBusy, onClick: eacLogin.openDiagnostics }, t('eac.network.open')),
                h(StarButton, { t })),
              reading === null ? null : h(Fragment, null,
                h('div', { className: 'ofm_poolstats' },
                  h('div', { className: `ofm_stat${reading.level === 'over' ? ' hot' : ''}` },
                    h('b', null, String(pool.inflight)), h('span', null, t('pool.live'))),
                  h('div', { className: 'ofm_stat' },
                    h('b', null, reading.active === null ? '—' : String(reading.active)), h('span', null, t('pool.active'))),
                  h('div', { className: 'ofm_stat' },
                    h('b', null, reading.capacityKnown ? String(pool.pool) : '—'), h('span', null, t('pool.capacity')))),
                h('div', { className: 'ofm_poolmeta' },
                  h('span', { className: 'ofm_note' }, `${t('pool.reach')} ${reading.rawPct ?? '—'}%`),
                  h('span', { className: 'ofm_note' }, capacityText(pool, t)))),
              h('div', { className: 'ofm_row' },
                h(Button, { disabled: busy || catalogBusy, onClick: refresh }, catalogBusy || summary.status === 'loading' ? t('probing') : t('refresh')),
                h(Button, { disabled: busy || catalogBusy, onClick: reprobe }, t('reprobe')))))),
        h(Section, { title: t('section.eac'), hint: t('section.eacHint') }, h(EacAuth, { t, auth: eacAuth, eacLogin, settings: data.settings })),
        h('p', { className: 'ofm_callout', role: 'status' }, t('eacModels.maintenance')),
        h(Section, { title: t('section.models'), hint: t('section.modelsHint') }, granted ? h(Roster, { summary: data, t, onBench: bench, benches, auth: eacAuth, eacLogin, only: 'eac', onApply: apply, busy }) : null),
        h(Section, { title: t('section.news'), hint: t('section.newsHint') }, h(NewsPanel, { t })))
    }

    // ── announcement ──────────────────────────────────────────────────────────
