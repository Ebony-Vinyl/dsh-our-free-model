    const RECO_LINKS = {
      desktop: { repo: 'https://github.com/Ebony-Vinyl/EAC-Desktop', extra: 'https://github.com/Ebony-Vinyl/EAC-Desktop/releases' },
      pack: { repo: 'https://github.com/Ebony-Vinyl/EAC-Pack', extra: 'https://github.com/Ebony-Vinyl/EAC-Pack#git-安装' },
      designWorld: { repo: 'https://github.com/Ebony-Vinyl/EAC-design-world', extra: 'https://github.com/Ebony-Vinyl/EAC-design-world#安装' },
      ajk: { repo: 'https://github.com/zixin947/ajk', extra: 'https://github.com/zixin947/ajk#安装' },
    }
    const RECO_DESKTOP_MARK = 'M1.4 3.1h13.2a.7.7 0 01.7.7v6a.7.7 0 01-.7.7H1.4a.7.7 0 01-.7-.7v-6a.7.7 0 01.7-.7zM5.6 12h4.8v1.4H5.6z'
    const RECO_PACK_MARK = 'M8 1.2l6.3 3.2L8 7.6 1.7 4.4 8 1.2zM12.9 7.3l1.4.7L8 11.2 1.7 8l1.4-.7L8 9.8l4.9-2.5zM12.9 10.6l1.4.7L8 14.5 1.7 11.3l1.4-.7L8 13.1l4.9-2.5z'
    const RECO_DESIGN_MARK = 'M2.6 1.6h7.1l3.7 3.7v7.1a2 2 0 01-2 2H2.6a2 2 0 01-2-2V3.6a2 2 0 012-2zm.9 1.9v7.6h9V6.1h-2.5a1 1 0 01-1-1V3.5H3.5zm8.7 2.1h.6v-1.4l-.6-.6v2zM4.2 7.1h7.6a.7.7 0 010 1.4H4.2a.7.7 0 010-1.4zm0 3h5.2a.7.7 0 010 1.4H4.2a.7.7 0 010-1.4z'
    const RECO_AJK_MARK = 'M6 1h4l1 1.5h3a.75.75 0 010 1.5H2a.75.75 0 010-1.5h3L6 1zM3 5h10l-.8 8.4a1.5 1.5 0 01-1.5 1.4H5.3a1.5 1.5 0 01-1.5-1.4L3 5zm3 1.5v6h1.2v-6H6zm2.8 0v6H10v-6H8.8z'
    const RECO_EXT_MARK = 'M3.75 2A1.75 1.75 0 002 3.75v8.5C2 13.216 2.784 14 3.75 14h8.5A1.75 1.75 0 0014 12.25v-4.5a.75.75 0 00-1.5 0v4.5a.25.25 0 01-.25.25h-8.5a.25.25 0 01-.25-.25v-8.5a.25.25 0 01.25-.25h4.5a.75.75 0 000-1.5h-4.5zM9.5 2a.75.75 0 000 1.5h2.19L7.22 7.97a.75.75 0 101.06 1.06l4.47-4.47v2.19a.75.75 0 001.5 0v-4a.75.75 0 00-.75-.75h-4z'

    /** 2,034 — a star count is read, not computed, so it keeps its separators. */
    const grouped = value => String(Math.max(0, Math.round(Number(value) || 0))).replace(/\B(?=(\d{3})+(?!\d))/g, ',')

    /**
     * 0 → n in about a second, once per arrival.
     *
     * The page's whole argument is that these numbers are real and moving, and a
     * number that counts up reads as a live reading rather than a printed one.
     * Reduced motion skips straight to the value — the number is the point, the
     * motion is not.
     */
    function useCountUp(target, effects = false) {
      const [value, setValue] = useState(target ?? null)
      useEffect(() => {
        if (typeof target !== 'number') return
        const reduced = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
          && window.matchMedia('(prefers-reduced-motion: reduce)').matches
        if (reduced || !effects) { setValue(target); return }
        const started = Date.now()
        let raf = 0
        const tick = () => {
          const progress = Math.min(1, (Date.now() - started) / 900)
          setValue(Math.round(target * (1 - Math.pow(1 - progress, 3))))
          if (progress < 1) raf = requestAnimationFrame(tick)
        }
        raf = requestAnimationFrame(tick)
        return () => cancelAnimationFrame(raf)
      }, [target, effects])
      return value
    }

    function RecoCard(props) {
      const { t, index, stat, mark, name, repo, badge, tagline, body, chips, repoUrl, extraUrl, extraLabel } = props
      const stars = stat !== null && typeof stat.stars === 'number' ? stat.stars : null
      const shown = useCountUp(stars, props.effects)
      const forks = stat !== null && typeof stat.forks === 'number' ? stat.forks : null
      const pushedAt = stat !== null && typeof stat.pushedAt === 'number' ? stat.pushedAt : null
      const stale = stat !== null && stat.stale === true
      // One fork is one fork; the label is the only place the page can tell.
      const forkLabel = forks === 1 ? t('picks.fork') : t('picks.forks')
      return h('article', { className: 'ofm_recocard', style: { '--i': String(index) } },
        h('div', { className: 'ofm_recotop' },
          h('span', { className: 'ofm_recomark', 'aria-hidden': 'true' }, h('svg', { viewBox: '0 0 16 16' }, h('path', { d: mark }))),
          h('div', { className: 'ofm_recoid' },
            h('span', { className: 'ofm_reconame' }, name),
            h('span', { className: 'ofm_recorepo' }, repo)),
          h('span', { className: 'ofm_recobadge' }, badge)),
        h('p', { className: 'ofm_recotagline' }, tagline),
        h('p', { className: 'ofm_recobody' }, body),
        h('div', { className: 'ofm_recochips' }, chips.map(chip => h('span', { key: chip, className: 'ofm_recochip' }, chip))),
        h('div', { className: 'ofm_recofoot' },
          h('div', { className: 'ofm_recofacts' },
            stars === null ? null : h('span', { className: 'ofm_recofact' },
              h('b', null, grouped(shown ?? stars)),
              h('span', null, t('picks.stars')),
              stale ? h('span', { className: 'ofm_reconote' }, t('picks.stale')) : null),
            forks === null ? null : h('span', { className: 'ofm_recofact' }, h('b', null, grouped(forks)), h('span', null, forkLabel)),
            pushedAt === null ? null : h('span', { className: 'ofm_recofact' }, h('b', null, ago(pushedAt, t.locale)), h('span', null, t('picks.updated')))),
          h('div', { className: 'ofm_recoacts' },
            h('a', { className: 'ofm_recogo', href: extraUrl, target: '_blank', rel: 'noreferrer noopener' },
              extraLabel,
              h('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' }, h('path', { d: RECO_EXT_MARK }))),
            h('a', {
              className: 'ofm_recostar', href: repoUrl, target: '_blank', rel: 'noreferrer noopener',
              title: `${t('picks.starHint')} · ${repo}`,
            },
              h('span', { className: 'ofm_recostarring', 'aria-hidden': 'true' }),
              h('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' }, h('path', { d: STAR_GLYPH })),
              t('picks.star')))))
    }

    function PicksPage(props) {
      const { t } = props
      const picks = useAsync(() => api('/picks'), [])
      const repos = picks.data?.repos ?? []
      const statOf = id => repos.find(row => row.id === id) ?? null
      // A cold read gives the host four seconds to reach GitHub, so a slow first
      // answer can land after the page is already on screen. One delayed re-read
      // fills the numbers in; the flag makes sure it is one, not a poll.
      const [retried, setRetried] = useState(false)
      const numbers = repos.some(row => typeof row.stars === 'number')
      useEffect(() => {
        if (retried || numbers || picks.status !== 'ready') return undefined
        const timer = setTimeout(() => { setRetried(true); picks.reload() }, 6000)
        return () => clearTimeout(timer)
      }, [retried, numbers, picks.status, picks.reload])
      // The project count and star total cover the same successfully read rows.
      const counted = repos.filter(row => Number.isFinite(row.stars))
      const total = counted.reduce((sum, row) => sum + row.stars, 0)
      return h('div', { className: 'ofm_page' },
        h('header', { className: 'ofm_hero ofm_glass' },
          h('span', { className: 'ofm_recoglow', 'aria-hidden': 'true' }),
          h('div', { className: 'ofm_pagehead' },
            h('div', { className: 'ofm_pagetitle' },
              h('h2', null, t('picks.title')),
              h('p', { className: 'ofm_pagesub' }, t('picks.sub'))),
            h('div', { className: 'ofm_pills' },
              total > 0 ? h(Pill, { strong: true }, t('picks.totalStars').replace('{n}', grouped(total)).replace('{c}', grouped(counted.length))) : null,
              h(StarButton, { t })))),
        h('div', { className: 'ofm_recogrid' },
          h(RecoCard, {
            t, effects: props.effects, index: 0, stat: statOf('eac-desktop'), mark: RECO_DESKTOP_MARK,
            name: 'EAC-Desktop', repo: 'Ebony-Vinyl/EAC-Desktop',
            badge: t('picks.desktop.badge'),
            tagline: t('picks.desktop.tagline'),
            body: t('picks.desktop.body'),
            chips: [t('picks.desktop.tag1'), t('picks.desktop.tag2'), t('picks.desktop.tag3'), t('picks.desktop.tag4')],
            repoUrl: RECO_LINKS.desktop.repo, extraUrl: RECO_LINKS.desktop.extra, extraLabel: t('picks.getDesktop'),
          }),
          h(RecoCard, {
            t, effects: props.effects, index: 1, stat: statOf('eac-pack'), mark: RECO_PACK_MARK,
            name: 'EAC-Pack', repo: 'Ebony-Vinyl/EAC-Pack',
            badge: t('picks.pack.badge'),
            tagline: t('picks.pack.tagline'),
            body: t('picks.pack.body'),
            chips: [t('picks.pack.tag1'), t('picks.pack.tag2'), t('picks.pack.tag3'), t('picks.pack.tag4')],
            repoUrl: RECO_LINKS.pack.repo, extraUrl: RECO_LINKS.pack.extra, extraLabel: t('picks.getPack'),
          }),
          h(RecoCard, {
            t, effects: props.effects, index: 2, stat: statOf('eac-design-world'), mark: RECO_DESIGN_MARK,
            name: 'EAC-design-world', repo: 'Ebony-Vinyl/EAC-design-world',
            badge: t('picks.design.badge'),
            tagline: t('picks.design.tagline'),
            body: t('picks.design.body'),
            chips: [t('picks.design.tag1'), t('picks.design.tag2'), t('picks.design.tag3'), t('picks.design.tag4')],
            repoUrl: RECO_LINKS.designWorld.repo, extraUrl: RECO_LINKS.designWorld.extra, extraLabel: t('picks.getDesign'),
          }),
          h(RecoCard, {
            t, effects: props.effects, index: 3, stat: statOf('ajk'), mark: RECO_AJK_MARK,
            name: 'AJK', repo: 'zixin947/ajk',
            badge: t('picks.ajk.badge'),
            tagline: t('picks.ajk.tagline'),
            body: t('picks.ajk.body'),
            chips: [t('picks.ajk.tag1'), t('picks.ajk.tag2'), t('picks.ajk.tag3'), t('picks.ajk.tag4')],
            repoUrl: RECO_LINKS.ajk.repo, extraUrl: RECO_LINKS.ajk.extra, extraLabel: t('picks.getAjk'),
          })),
        picks.status === 'error' ? h('p', { className: 'ofm_reconote' }, t('picks.liveFailed')) : null,
        h('p', { className: 'ofm_reconote' }, t('picks.foot')))
    }

    // ── 反馈与许愿 ────────────────────────────────────────────────────────────
    /**
     * Sign in with GitHub, then file one problem report or feature wish.
     *
     * Sign-in is required rather than optional: an anonymous report cannot be
     * followed up when the fix lands, and there is no way to tell one person's
     * complaint from the same complaint arriving ten times.
     *
     * The token never reaches this page — every call goes through the host's
     * `/feedback/*` routes, which keep it in the settings file on this machine
     * and answer only `{signedIn, login}`. So even a script injected into the
     * page cannot steal a credential that submits as the user.
     */
