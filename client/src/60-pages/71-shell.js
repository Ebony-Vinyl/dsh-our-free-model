    function PrivacyPage({ t, onDisclaimer }) {
      return h('article', { className: 'ofm_page ofm_privacy' },
        h('header', { className: 'ofm_abouthead' },
          h('h2', null, t('nav.tab.privacy')),
          h(StarButton, { t })),
        h('section', null, h('h3', null, t('privacy.local')), h('p', null, t('privacy.stats'))),
        h('section', null, h('h3', null, t('privacy.requests')), h('p', null, t('privacy.providers'))),
        h('section', null, h('h3', null, 'EAC'), h('p', null, t('eac.requestBodyNotice'))),
        FEEDBACK_ENABLED ? h('section', null, h('h3', null, t('fb.title')), h('p', null, t('fb.note'))) : null,
        h('button', { type: 'button', className: 'ofm_linkbtn', onClick: onDisclaimer }, t('disclaimer.reopen')))
    }

    function Shell(props) {
      const { t, data, counts, summary, stats, eacAuth, setEacAuth, eacLogin, busy, setBusy, apply, bench, benches, ctx } = props
      const [tab, setTab] = useState(() => {
        try {
          const saved = window.localStorage?.getItem(TAB_KEY)
          return saved === 'subscriptions' ? 'workspace' : TABS.includes(saved) ? saved : 'free'
        } catch { return 'free' }
      })
      const [workspaceSection, setWorkspaceSection] = useState(() => {
        try { return window.localStorage?.getItem(TAB_KEY) === 'subscriptions' ? 'accounts'
          : window.localStorage?.getItem('ofm.workspace.section') === 'accounts' ? 'accounts' : 'tools' }
        catch { return 'tools' }
      })
      const [effects, setEffects] = useState(() => {
        try { return window.localStorage?.getItem(EFFECTS_KEY) === 'on' } catch { return false }
      })
      const toggleEffects = () => setEffects(current => {
        const next = !current
        try { window.localStorage?.setItem(EFFECTS_KEY, next ? 'on' : 'off') } catch { /* 当前页面仍可切换 */ }
        return next
      })
      /* The disclaimer is not a gate on the lanes: it reads once on the first
         settings visit and is reopenable afterwards. `undefined` means the answer
         has not arrived yet, which is neither "show it" nor "hide it". */
      const [disclaimer, setDisclaimer] = useState(undefined)
      const [disclaimerOpen, setDisclaimerOpen] = useState(false)
      useEffect(() => {
        let alive = true
        api('/disclaimer')
          .then(payload => { if (alive) setDisclaimer(payload) })
          .catch(() => { if (alive) setDisclaimer({ acknowledged: true }) })
        return () => { alive = false }
      }, [])
      useEffect(() => {
        if (disclaimer === undefined) return
        if (disclaimer.acknowledged !== true) setDisclaimerOpen(true)
      }, [disclaimer])
      const shellRef = useRef(null)
      const [active, setActive] = useState(true)
      useEffect(() => {
        let inViewport = true
        const update = () => setActive(inViewport && document.hidden !== true)
        update()
        document.addEventListener?.('visibilitychange', update)
        const observer = typeof IntersectionObserver === 'function' && shellRef.current
          ? new IntersectionObserver(entries => { inViewport = entries.some(entry => entry.isIntersecting); update() }) : null
        if (observer) observer.observe(shellRef.current)
        return () => { document.removeEventListener?.('visibilitychange', update); observer?.disconnect() }
      }, [])
      const tabRefs = useRef({})
      const groupRefs = useRef({})
      const [glider, setGlider] = useState({ left: 0, top: 0, width: 0, height: 0 })
      const [groupGlider, setGroupGlider] = useState({ left: 0, top: 0, width: 0, height: 0 })
      const [catalogBusy, setCatalogBusy] = useState(false)
      const catalogPending = useRef(false)
      useEffect(() => {
        try { window.localStorage?.setItem(TAB_KEY, tab) } catch { /* storage unavailable */ }
        const measure = () => {
          const node = tabRefs.current[tab]
          if (node) setGlider({ left: node.offsetLeft, top: node.offsetTop, width: node.offsetWidth, height: node.offsetHeight })
        }
        measure()
        const node = tabRefs.current[tab]
        const observer = typeof ResizeObserver === 'function' && node?.parentElement ? new ResizeObserver(measure) : null
        if (observer) observer.observe(node.parentElement)
        window.addEventListener('resize', measure)
        return () => { observer?.disconnect(); window.removeEventListener('resize', measure) }
      }, [tab, t.locale])


      const runCatalog = async path => {
        if (catalogPending.current) return
        catalogPending.current = true
        setCatalogBusy(true)
        try {
          await post(path, undefined, 600_000)
          summary.reload(); stats.reload()
        } catch (error) {
          showToast({ title: t('settings.failed'), body: String(error?.message ?? error), tone: 'warn' })
        } finally {
          catalogPending.current = false
          setCatalogBusy(false)
        }
      }
      const refresh = () => runCatalog('/refresh')
      const reprobe = () => runCatalog('/reprobe')

      const tabs = [
        ['free', t('nav.tab.free'), freePoolView(data).total],
        ['eac', t('nav.tab.eac'), data.catalog.filter(m => m.channel === 'eac').length],
        ['channels', t('nav.tab.channels'), CHANNEL_PROVIDERS.length],
        ['aggregate', t('nav.tab.aggregate'), data.catalog.filter(m => m.channel === 'aggregate').length],
        ['workspace', t('nav.tab.workspace'), data.catalog.filter(m => m.channel === 'subscription').length],
        ['extensions', t('nav.tab.extensions'), (data.extensions?.installed ?? []).length],
        ['general', t('nav.tab.general'), null],
        ['network', t('nav.tab.network'), null],
        ['usage', t('nav.tab.usage'), null],
        ['saver', t('nav.tab.saver'), null],
        ['routing', t('nav.tab.routing'), data.catalog.filter(m => m.channel === 'combo').length],
        ['ledger', t('nav.tab.ledger'), null],
        ['logs', t('nav.tab.logs'), null],
        ['gateway', t('nav.tab.gateway'), null],
        ['upgrade', t('nav.tab.upgrade'), null],
        ['privacy', t('nav.tab.privacy'), null],
        ['picks', t('nav.tab.picks'), null],
        ...(FEEDBACK_ENABLED ? [['feedback', t('nav.tab.feedback'), null]] : []),
      ]
      /* Five groups, each holding the pages a user reaches together. The first
         group is the models themselves; the rest are the machinery behind them.
         A group is drawn only when it has at least one visible page, so the
         feedback switch never leaves an empty heading behind. */
      const tabGroups = [
        ['models', t('nav.group.models'), ['free', 'eac', 'workspace']],
        ['channels', t('nav.group.channels'), ['channels', 'aggregate', 'extensions', 'gateway']],
        ['ops', t('nav.group.ops'), ['usage', 'ledger', 'logs']],
        ['tuning', t('nav.group.tuning'), ['general', 'network', 'routing', 'saver']],
        ['about', t('nav.group.about'), ['privacy', 'feedback', 'upgrade', 'picks']],
      ]
      const tabCount = Object.fromEntries(tabs.map(([id, , num]) => [id, num]))
      const tabLabel = Object.fromEntries(tabs.map(([id, label]) => [id, label]))
      const groups = tabGroups
        .map(([gid, title, ids]) => ({
          gid, title,
          items: ids.filter(id => TABS.includes(id) && tabLabel[id] !== undefined),
        }))
        .filter(group => group.items.length > 0)
      const flatIds = groups.flatMap(group => group.items)
      const activeGroup = groups.find(group => group.items.includes(tab)) ?? groups[0]
      const stripIds = activeGroup.items
      const [cmdOpen, setCmdOpen] = useState(false)
      const [cmdQuery, setCmdQuery] = useState('')
      const [cmdIndex, setCmdIndex] = useState(0)
      const cmdInputRef = useRef(null)
      const cmdListRef = useRef(null)
      const navSelection = useRef(null)
      useEffect(() => {
        const onKeyDown = event => {
          if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
            event.preventDefault()
            setCmdOpen(open => !open)
            return
          }
          if (event.key === 'Escape' && cmdOpen) { event.preventDefault(); setCmdOpen(false) }
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [cmdOpen])
      useEffect(() => {
        if (!cmdOpen) { setCmdQuery(''); setCmdIndex(0); return }
        const trigger = document.activeElement
        const frame = requestAnimationFrame(() => cmdInputRef.current?.focus?.())
        return () => {
          cancelAnimationFrame(frame)
          const target = trigger?.isConnected ? trigger : navSelection.current
          target?.focus?.({ preventScroll: true })
        }
      }, [cmdOpen])
      useEffect(() => {
        cmdListRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
      }, [cmdOpen, cmdIndex, cmdQuery])
      useEffect(() => {
        const node = groupRefs.current[activeGroup.gid]
        const measure = () => {
          if (node) setGroupGlider({ left: node.offsetLeft, top: node.offsetTop, width: node.offsetWidth, height: node.offsetHeight })
        }
        measure()
        const observer = typeof ResizeObserver === 'function' && node?.parentElement ? new ResizeObserver(measure) : null
        if (observer) observer.observe(node.parentElement)
        return () => observer?.disconnect()
      }, [activeGroup.gid, t.locale])
      const isMac = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || '')
      const cmdEntries = useMemo(() => {
        const q = cmdQuery.trim().toLowerCase()
        const all = groups.flatMap(group => group.items.map(id => ({
          id,
          label: tabLabel[id],
          count: tabCount[id],
          groupId: group.gid,
          groupTitle: group.title,
        })))
        if (!q) return all
        return all.filter(item =>
          item.label.toLowerCase().includes(q)
          || item.groupTitle.toLowerCase().includes(q)
          || item.id.toLowerCase().includes(q))
      }, [cmdQuery, groups, tabLabel, tabCount])
      useEffect(() => { setCmdIndex(0) }, [cmdQuery, cmdOpen])
      const jumpTo = id => {
        setTab(id)
        setCmdOpen(false)
      }
      const selectPage = id => {
        setTab(id)
        tabRefs.current[id]?.focus?.()
      }
      const groupIcons = {
        models: 'M2 6l8-4 8 4-8 4z M2 10l8 4 8-4 M2 14l8 4 8-4',
        channels: 'M5 5v5q0 5 5 5h3 M5 10q0-5 5-5h3 M2 5a3 3 0 1 0 6 0a3 3 0 1 0-6 0 M13 5a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0 M13 15a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0',
        tuning: 'M2 6h3m4 0h9M2 14h9m4 0h3M5 6a2 2 0 1 0 4 0a2 2 0 1 0-4 0M11 14a2 2 0 1 0 4 0a2 2 0 1 0-4 0',
        ops: 'M1 10h4l3-7 4 14 3-7h4',
        about: 'M2 10a8 8 0 1 0 16 0a8 8 0 1 0-16 0M10 9v5m0-8v.3',
      }
      const searchIcon = h('svg', { viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: '1.7', strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('circle', { cx: '7', cy: '7', r: '4.6' }),
        h('path', { d: 'M10.5 10.5L13.8 13.8' }))
      const nav = h('nav', {
        className: 'ofm_nav',
        'aria-label': t('title'),
      },
        h('div', { className: 'ofm_island' },
          h('div', { className: 'ofm_navbrand' },
            h('span', { className: 'ofm_navmark', 'aria-hidden': 'true' },
              h('img', { src: BRAND_ICON, alt: '' })),
            h('span', { className: 'ofm_navhere' }, 'Our Free Model')),
          h('div', { className: 'ofm_navgroups', role: 'tablist', 'aria-label': t('nav.menu'), onKeyDown: event => {
            if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return
            event.preventDefault()
            const index = groups.findIndex(entry => entry.gid === activeGroup.gid)
            const next = event.key === 'Home' ? groups[0] : event.key === 'End' ? groups.at(-1)
              : groups[(index + (event.key === 'ArrowRight' ? 1 : -1) + groups.length) % groups.length]
            if (!next.items.includes(tab)) setTab(next.items[0])
            groupRefs.current[next.gid]?.focus?.()
          } },
            h('span', { className: 'ofm_groupglider', 'aria-hidden': 'true',
              style: { transform: `translate(${groupGlider.left}px, ${groupGlider.top}px)`, width: `${groupGlider.width}px`, height: `${groupGlider.height}px` } }),
            groups.map(group => h('button', {
              key: group.gid, type: 'button', role: 'tab', className: 'ofm_navgroup',
              'aria-selected': group.gid === activeGroup.gid ? 'true' : 'false',
              'data-on': group.gid === activeGroup.gid ? 'true' : 'false',
              'data-current': group.items.includes(tab) ? 'true' : 'false',
              /* The pages this group lists, so a driver can find a page's group
                 without clicking through all five. */
              'data-pages': group.items.join(','),
              tabIndex: group.gid === activeGroup.gid ? 0 : -1,
              ref: node => { groupRefs.current[group.gid] = node },
              id: `ofm-group-${group.gid}`,
              'aria-controls': 'ofm-pages',
              onClick: () => { if (!group.items.includes(tab)) setTab(group.items[0]) },
            }, h('svg', { viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: '1.65', strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
              h('path', { d: groupIcons[group.gid] })), group.title))),
          h('button', {
            type: 'button',
            className: 'ofm_cmdbtn',
            'aria-label': t('nav.cmdOpen'),
            title: `${t('nav.cmdOpen')} (${isMac ? '⌘K' : 'Ctrl+K'})`,
            'aria-haspopup': 'dialog',
            onClick: () => setCmdOpen(true),
          },
            searchIcon,
            h('kbd', { className: 'ofm_cmdkbd' }, isMac ? '⌘K' : 'Ctrl+K'))),
        h('div', { className: 'ofm_navdock', id: 'ofm-pages', role: 'tabpanel', 'aria-labelledby': `ofm-group-${activeGroup.gid}` },
          h('div', { className: 'ofm_tabs', role: 'tablist', 'aria-label': activeGroup.title, onKeyDown: event => {
            if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return
            event.preventDefault()
            const offset = event.key === 'ArrowRight' ? 1 : -1
            const next = (stripIds.indexOf(tab) + offset + stripIds.length) % stripIds.length
            selectPage(event.key === 'Home' ? stripIds[0] : event.key === 'End' ? stripIds.at(-1) : stripIds[next])
          } },
            h('span', { className: 'ofm_tabglider', 'aria-hidden': 'true',
              style: {
                transform: `translate(${glider.left}px, ${glider.top}px)`,
                width: `${glider.width}px`,
                height: `${glider.height}px`,
                opacity: glider.width > 0 ? 1 : 0,
              } }),
            stripIds.map(id => h('button', {
              key: `${activeGroup.gid}-${id}`, type: 'button', role: 'tab', 'aria-selected': tab === id ? 'true' : 'false', className: 'ofm_tab', 'data-on': tab === id ? 'true' : 'false',
              tabIndex: tab === id ? 0 : -1,
              ref: node => { tabRefs.current[id] = node; if (tab === id) navSelection.current = node },
              id: `ofm-tab-${id}`, 'aria-controls': 'ofm-workspace',
              onClick: () => jumpTo(id),
            }, tabLabel[id], tabCount[id] === null || tabCount[id] === undefined ? null : h('span', { className: 'ofm_tabnum' }, String(tabCount[id])))))))

      const cmdPalette = cmdOpen ? h('div', {
        className: 'ofm_cmdscrim',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': t('nav.cmdOpen'),
        onMouseDown: event => { if (event.target === event.currentTarget) setCmdOpen(false) },
      },
        h('div', { className: 'ofm_cmdbox' },
          h('div', { className: 'ofm_cmdhead' },
            searchIcon,
            h('input', {
              ref: cmdInputRef,
              type: 'text',
              className: 'ofm_cmdinput',
              role: 'combobox', 'aria-expanded': true, 'aria-controls': 'ofm-results',
              'aria-label': t('nav.cmdOpen'),
              'aria-activedescendant': cmdEntries[cmdIndex] ? `ofm-option-${cmdEntries[cmdIndex].id}` : undefined,
              value: cmdQuery,
              placeholder: t('nav.cmdPlaceholder'),
              onChange: event => setCmdQuery(event.target.value),
              onKeyDown: event => {
                if (event.nativeEvent?.isComposing) return
                if (event.key === 'Tab') { event.preventDefault(); return }
                if (event.key === 'ArrowDown') {
                  event.preventDefault()
                  if (cmdEntries.length) setCmdIndex(i => (i + 1) % cmdEntries.length)
                } else if (event.key === 'ArrowUp') {
                  event.preventDefault()
                  if (cmdEntries.length) setCmdIndex(i => (i - 1 + cmdEntries.length) % cmdEntries.length)
                } else if (event.key === 'Enter') {
                  event.preventDefault()
                  const picked = cmdEntries[cmdIndex] ?? cmdEntries[0]
                  if (picked) jumpTo(picked.id)
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  setCmdOpen(false)
                }
              },
            }),
            h('kbd', { className: 'ofm_cmdkbd' }, 'ESC')),
          h('div', { className: 'ofm_cmdlist', role: 'listbox', id: 'ofm-results', ref: cmdListRef, 'aria-label': t('nav.cmdOpen') },
            cmdEntries.length === 0
              ? h('div', { className: 'ofm_cmdempty' }, t('nav.cmdEmpty'))
              : (() => {
                  const nodes = []
                  let lastGroup = null
                  cmdEntries.forEach((item, index) => {
                    if (item.groupId !== lastGroup) {
                      lastGroup = item.groupId
                      nodes.push(h('div', { key: `sec-${item.groupId}`, className: 'ofm_cmdsec' }, item.groupTitle))
                    }
                    nodes.push(h('button', {
                      key: item.id,
                      type: 'button',
                      role: 'option', id: `ofm-option-${item.id}`, tabIndex: -1,
                      className: 'ofm_cmditem',
                      'aria-selected': index === cmdIndex ? 'true' : 'false',
                      'data-active': index === cmdIndex ? 'true' : 'false',
                      'data-current': item.id === tab ? 'true' : 'false',
                      onMouseEnter: () => setCmdIndex(index),
                      onClick: () => jumpTo(item.id),
                    },
                      h('span', { className: 'ofm_cmditem_left' },
                        h('span', { className: 'ofm_cmditem_dot', 'aria-hidden': 'true' }),
                        item.label),
                      h('span', { className: 'ofm_cmditem_meta' },
                        item.count === null || item.count === undefined ? null : h('span', { className: 'ofm_cmdbadge' }, String(item.count)))))
                  })
                  return nodes
                })()),
          h('div', { className: 'ofm_cmdfoot' },
            h('span', null, t('nav.cmdHint')),
            h('span', null, `${cmdEntries.length} / ${flatIds.length}`)))) : null


      const page = tab === 'general'
        ? h('div', { className: 'ofm_page' },
          h(Section, { title: t('section.prefs') }, h(Preferences, { summary: data, t, onApply: apply, busy, effects, toggleEffects })))
        : tab === 'network'
        ? h('div', { className: 'ofm_page' },
          h(Section, { title: t('section.forward') }, h(Forward, { settings: data.settings, t, onApply: apply, busy })),
          h(Section, { title: t('section.egress') }, h(Egress, { settings: data.settings, t, onApply: apply, busy })),
          h(Section, { title: t('section.laneExits') }, h(LaneExits, { summary: data, t, onApply: apply, busy })))
        : tab === 'usage'
        ? h('div', { className: 'ofm_page' },
          h(Section, { title: t('section.dash') },
            stats.status === 'ready' && stats.data !== undefined ? h(Dashboard, { stats: stats.data, summary: data, t })
              : stats.status === 'error'
                ? h('div', { className: 'ofm_callout ofm_error', role: 'alert' },
                    t('loadFailed'), h(Button, { onClick: stats.reload }, t('retry')))
                : h('p', { className: 'ofm_note' }, t('loading'))))
        : tab === 'workspace'
        ? h(WorkspacePage, { t, summary, section: workspaceSection, onSelect: setWorkspaceSection })
        : tab === 'extensions'
          ? h(ExtensionsPage, { t, onChanged: summary.reload })
          : tab === 'channels'
        ? h(ChannelsPage, { t, ctx, summary })
        : tab === 'aggregate'
          ? h(AggregatePage, { t, summary })
          : tab === 'saver'
            ? h(SaverPage, { t })
            : tab === 'routing'
              ? h(RoutingPage, { t })
              : tab === 'ledger'
                ? h(LedgerPage, { t, ctx })
                : tab === 'logs'
                  ? h(LogsPage, { t, ctx })
                  : tab === 'gateway'
                    ? h(GatewayPage, { t, ctx })
                    : tab === 'upgrade'
                      ? h('div', { className: 'ofm_page' },
                        h(UpgradePage, { t, settings: data.settings, onApply: apply, busy }),
                        h(Section, { title: t('section.news') }, h(NewsPanel, { t })))
                    : tab === 'privacy'
                      ? h(PrivacyPage, { t, onDisclaimer: () => setDisclaimerOpen(true) })
                    : tab === 'picks'
                      ? h(PicksPage, { t, effects })
                    : tab === 'feedback' && FEEDBACK_ENABLED
                      ? h(FeedbackPage, { t, version: data.version })
                    : tab === 'eac'
                      ? h(EacPage, { t, data, summary, stats, eacAuth, setEacAuth, eacLogin, busy, catalogBusy, apply, bench, benches, refresh, reprobe })
                      : h(FreePage, { t, data, counts, summary, eacAuth, eacLogin, busy, catalogBusy, apply, bench, benches, refresh, reprobe })

      return h('div', { className: 'ofm_root ofm_shell', ref: shellRef, 'data-ofm-effects': effects ? 'on' : 'off', 'data-ofm-active': active ? 'true' : 'false' },
        nav,
        h('div', { className: 'ofm_workspace', id: 'ofm-workspace', role: 'tabpanel', 'aria-labelledby': `ofm-tab-${tab}` }, page),
        cmdPalette,
        disclaimerOpen && disclaimer !== undefined
          ? h(Disclaimer, { t, copy: disclaimer, onClose: () => setDisclaimerOpen(false) })
          : null)
    }

    /**
     * The breaker's own banner, and the way out of it.
     *
     * The free lane refuses locally while a recorded window is open, and that
     * refusal is the plugin's idea rather than an error the upstream sent — so
     * the page has to say so, and has to offer the one action that clears it.
     * It sits above everything else on this page because a user whose turns all
     * fail reads the top of the page first, and the previous affordance was
     * buried in the exits panel and disabled whenever no exit was configured
     * (`[].every(...)` is `true`), which is exactly the case in which nobody
     * can clear it.
     *
     * `gate.ok !== false` renders nothing: an expired or absent verdict is not
     * news. The countdown is not a timer that ticks — the page re-reads
     * `/summary` on the same cadence as the rest of the page, and the release
     * button reloads it.
     */
