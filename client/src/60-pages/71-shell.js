    function StudioPage({ t, page, go, summary }) {
      const frame = useRef(null)
      useEffect(() => {
        const receive = event => {
          if (!frame.current?.contentWindow || event.source !== frame.current.contentWindow || event.origin !== window.location.origin) return
          switch (event.data?.type) {
            case 'ofm:open-eac': go('eac'); break
            case 'ofm:open-extensions': go('extensions'); break
            case 'ofm:open-models': go('free'); break
            case 'ofm:open-subscriptions': go('subscriptions'); break
            case 'ofm:refresh-models': summary.reload(); break
          }
        }
        window.addEventListener('message', receive)
        return () => window.removeEventListener('message', receive)
      }, [go, summary])
      return h('iframe', {
        ref: frame, className: 'ofm_studio_frame', title: t('mdl.discovery.studio'),
        src: `${API}/studio/?page=${encodeURIComponent(page)}`, referrerPolicy: 'same-origin',
      })
    }

    function Shell(props) {
      const { t, data, counts, summary, stats, eacAuth, setEacAuth, eacLogin, busy, setBusy, apply, bench, benches, ctx } = props
      const [tab, setTab] = useState(() => {
        try {
          const saved = window.localStorage?.getItem(TAB_KEY)
          return saved === 'subscriptions' ? 'workspace' : TABS.includes(saved) ? saved : 'free'
        } catch { return 'free' }
      })
      /* A build without a Magpie runtime has no workspace entry at all. The
         status is asked for only to keep an existing installation usable. */
      const [engineAvailable, setEngineAvailable] = useState(false)
      useEffect(() => {
        let alive = true
        api('/engine/status')
          .then(status => { if (alive) setEngineAvailable(status?.available === true || status?.optional === true) })
          .catch(() => { if (alive) setEngineAvailable(false) })
        return () => { alive = false }
      }, [])
      useEffect(() => {
        if (!engineAvailable && tab === 'workspace') setTab('free')
      }, [engineAvailable, tab])
      const [studioPage, setStudioPage] = useState('overview')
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
        const loadDisclaimer = () => api('/disclaimer')
          .then(payload => { if (alive) setDisclaimer(payload) })
          .catch(() => { if (alive) setDisclaimer({ acknowledged: false, error: true }) })
        loadDisclaimer()
        return () => { alive = false }
      }, [])
      useEffect(() => {
        if (disclaimer === undefined || disclaimer.error === true) return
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

      const nativeAccountChannels = (data.nativeChannels ?? []).filter(row => row.kind !== 'tool')
      const tabs = [
        ['free', t('nav.tab.free'), freePoolView(data).total],
        ['guide', t('guide.title'), null],
        ['studio', t('mdl.discovery.studio'), null],
        ['eac', t('nav.tab.eac'), data.catalog.filter(m => m.channel === 'eac').length],
        ['channels', t('nav.tab.channels'), CHANNEL_PROVIDERS.length + nativeAccountChannels.length],
        ['aggregate', t('nav.tab.aggregate'), data.catalog.filter(m => m.channel === 'aggregate').length],
        ...(engineAvailable ? [['workspace', t('nav.tab.workspace'), data.catalog.filter(m => m.channel === 'subscription').length]] : []),
        ['agents', t('nav.tab.agents'), null],
        ['profiles', t('nav.tab.profiles'), null],
        ['extensions', t('nav.tab.extensions'), (data.extensions?.installed ?? []).length],
        ['saver', t('nav.tab.saver'), null],
        ['routing', t('nav.tab.routing'), data.catalog.filter(m => m.channel === 'combo').length],
        ['quota', t('nav.tab.quota'), null],
        ['leaderboard', t('nav.tab.leaderboard'), null],
        ['ledger', t('nav.tab.ledger'), null],
        ['logs', t('nav.tab.logs'), null],
        ['gateway', t('nav.tab.gateway'), null],
        ['upgrade', t('nav.tab.upgrade'), null],
        ['picks', t('nav.tab.picks'), null],
        ...(FEEDBACK_ENABLED ? [['feedback', t('nav.tab.feedback'), null]] : []),
        ['community', t('nav.tab.community'), null],
      ]
      /* Navigation groups, each holding the pages a user reaches together. The first
         group is the models themselves; the rest are the machinery behind them.
         A group is drawn only when it has at least one visible page, so the
         feedback switch never leaves an empty heading behind. */
      const tabGroups = [
        ['models', t('nav.group.models'), ['free', 'guide', 'studio', 'eac', 'workspace']],
        ['channels', t('nav.group.channels'), ['channels', 'aggregate']],
        ['quota', t('nav.group.quota'), ['quota', 'leaderboard', 'ledger']],
        ['agent', t('nav.group.agent'), ['agents', 'profiles']],
        ['tuning', t('nav.group.tuning'), ['saver', 'routing', 'gateway']],
        ['extensions', t('nav.group.extensions'), ['extensions']],
        ['ops', t('nav.group.ops'), ['logs', 'upgrade']],
        ['about', t('nav.group.about'), ['picks', 'feedback', 'community']],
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
      /* Two rows. The top row is the group list; the bottom row is every page
         of the group the user is in. `groupId` is its own piece of state, so
         the top row can move independently of the page — it only follows `tab`
         when the page itself lands in a different group. */
      const groupOf = id => groups.find(entry => entry.items.includes(id)) ?? groups[0]
      const [groupId, setGroupId] = useState(() => groupOf(tab).gid)
      const [dockOpen, setDockOpen] = useState(false)
      /* `data-scroll-hidden` drives the collapsed 12px transparent strip; keep
         the nav non-sticky when scrolled away from the top unless hover/focus/dock
         explicitly brings it back. */
      const [scrollHidden, setScrollHidden] = useState(false)
      const navPointerInside = useRef(false)
      const navFocusWithin = useRef(false)
      const scrollHiddenRef = useRef(false)
      const dockOpenRef = useRef(dockOpen)
      dockOpenRef.current = dockOpen
      const lastScrollTop = useRef(0)
      const collapseTimer = useRef(null)
      const applyScrollHidden = next => {
        scrollHiddenRef.current = next
        setScrollHidden(current => (current === next ? current : next))
      }
      const cancelScrollCollapse = () => {
        if (collapseTimer.current) { clearTimeout(collapseTimer.current); collapseTimer.current = null }
      }
      const scheduleScrollCollapse = () => {
        cancelScrollCollapse()
        collapseTimer.current = setTimeout(() => {
          collapseTimer.current = null
          if (!dockOpenRef.current && !navPointerInside.current && !navFocusWithin.current && lastScrollTop.current > 64) {
            applyScrollHidden(true)
          }
        }, 180)
      }
      const revealNavForHover = () => {
        navPointerInside.current = true
        cancelDockClose()
        cancelScrollCollapse()
        if (scrollHiddenRef.current) applyScrollHidden(false)
      }
      const leaveNavHover = () => {
        navPointerInside.current = false
        scheduleDockClose()
        if (!navFocusWithin.current) scheduleScrollCollapse()
      }
      const revealNavForFocus = () => {
        navFocusWithin.current = true
        cancelDockClose()
        cancelScrollCollapse()
        if (scrollHiddenRef.current) applyScrollHidden(false)
      }
      const leaveNavFocus = event => {
        if (event?.relatedTarget && navRef.current?.contains?.(event.relatedTarget)) return
        navFocusWithin.current = false
        scheduleDockClose()
        if (!navPointerInside.current) scheduleScrollCollapse()
      }
      const [cmdOpen, setCmdOpen] = useState(false)
      const [cmdQuery, setCmdQuery] = useState('')
      const [cmdIndex, setCmdIndex] = useState(0)
      const navRef = useRef(null)
      const closeTimer = useRef(null)
      const cmdInputRef = useRef(null)
      const activeGroup = groups.find(entry => entry.gid === groupId) ?? groupOf(tab)
      const cancelDockClose = () => {
        if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null }
      }
      const scheduleDockClose = () => {
        cancelDockClose()
        closeTimer.current = setTimeout(() => {
          closeTimer.current = null
          setDockOpen(false)
          setGroupId(groupOf(tab).gid)
        }, 180)
      }
      useEffect(() => () => { cancelDockClose(); cancelScrollCollapse() }, [])
      useEffect(() => { setGroupId(groupOf(tab).gid) }, [tab])

      /* Global ⌘K / Ctrl+K shortcut for quick-jump palette + Escape to dismiss dock */
      useEffect(() => {
        const onKeyDown = event => {
          if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
            event.preventDefault()
            setDockOpen(false)
            setCmdOpen(open => !open)
            return
          }
          if (event.key === 'Escape') {
            if (cmdOpen) { event.preventDefault(); setCmdOpen(false) }
            else if (dockOpen) { setDockOpen(false); setGroupId(groupOf(tab).gid) }
          }
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [cmdOpen, dockOpen, tab])
      useEffect(() => {
        if (!cmdOpen) { setCmdQuery(''); setCmdIndex(0); return }
        requestAnimationFrame(() => cmdInputRef.current?.focus?.())
      }, [cmdOpen])
      useEffect(() => {
        if (!dockOpen) return
        const onPointerDown = event => {
          if (navRef.current && !navRef.current.contains(event.target)) {
            setDockOpen(false)
            setGroupId(groupOf(tab).gid)
          }
        }
        document.addEventListener('pointerdown', onPointerDown)
        return () => document.removeEventListener('pointerdown', onPointerDown)
      }, [dockOpen, tab])

      /* The settings section can scroll in `window` or in any ancestor overflow
         container. Scroll does not bubble, so listen in the capture phase on
         `window` to catch both, and ignore nested horizontal strips inside nav. */
      useEffect(() => {
        const readScrollTop = target => {
          if (target && target !== window && target !== document && typeof target.scrollTop === 'number') {
            return target.scrollTop
          }
          if (typeof window.scrollY === 'number') return window.scrollY
          if (typeof window.pageYOffset === 'number') return window.pageYOffset
          return document.scrollingElement?.scrollTop ?? document.documentElement?.scrollTop ?? 0
        }
        const onScroll = event => {
          const target = event?.target
          const nav = navRef.current
          if (target && target !== window && target !== document) {
            if (nav && nav.contains?.(target)) return
            const shell = nav?.closest?.('.ofm_shell') ?? shellRef.current
            // Ignore inner code blocks / horizontal strips; only page-like ancestors scroll the shell.
            if (shell && !(target === shell || target.contains?.(shell))) return
          }
          const top = readScrollTop(target)
          lastScrollTop.current = top
          if (top <= 16) {
            cancelScrollCollapse()
            if (scrollHiddenRef.current) applyScrollHidden(false)
            return
          }
          if (top > 64 && !dockOpenRef.current && !navPointerInside.current && !navFocusWithin.current) {
            cancelScrollCollapse()
            applyScrollHidden(true)
          }
        }
        window.addEventListener('scroll', onScroll, true)
        return () => window.removeEventListener('scroll', onScroll, true)
      }, [])

      /* Row 1's glider follows the hovered/selected group inside the island. */
      useEffect(() => {
        const measure = () => {
          const node = groupRefs.current[groupId]
          if (node) setGroupGlider({ left: node.offsetLeft, top: node.offsetTop, width: node.offsetWidth, height: node.offsetHeight })
        }
        measure()
        const node = groupRefs.current[groupId]
        const observer = typeof ResizeObserver === 'function' && node?.parentElement ? new ResizeObserver(measure) : null
        if (observer) observer.observe(node.parentElement)
        window.addEventListener('resize', measure)
        return () => { observer?.disconnect(); window.removeEventListener('resize', measure) }
      }, [groupId, t.locale])
      /* Re-measure the sub-tab glider whenever the dock switches group or opens. */
      useEffect(() => {
        const node = tabRefs.current[tab]
        if (node) setGlider({ left: node.offsetLeft, top: node.offsetTop, width: node.offsetWidth, height: node.offsetHeight })
        else setGlider({ left: 0, top: 0, width: 0, height: 0 })
      }, [groupId, dockOpen, tab, t.locale])

      const stripIds = activeGroup.items
      const activeTabInStrip = stripIds.includes(tab)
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
        if (id === 'subscriptions') {
          setWorkspaceSection('accounts')
          id = 'workspace'
        }
        setTab(id)
        setGroupId(groupOf(id).gid)
        setDockOpen(false)
        setCmdOpen(false)
        try {
          requestAnimationFrame(() => {
            const workspace = document.getElementById('ofm-workspace')
            workspace?.scrollTo?.({ top: 0, behavior: 'auto' })
            workspace?.parentElement?.scrollTo?.({ top: 0, behavior: 'auto' })
          })
        } catch { /* scrolling is a convenience, never a navigation failure */ }
      }
      const goStudio = page => {
        setStudioPage(page)
        jumpTo('studio')
      }
      const step = direction => {
        const index = flatIds.indexOf(tab)
        const next = flatIds[(index + direction + flatIds.length) % flatIds.length]
        setTab(next)
        tabRefs.current[next]?.focus?.()
      }
      const searchIcon = h('svg', { viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: '1.7', strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('circle', { cx: '7', cy: '7', r: '4.6' }),
        h('path', { d: 'M10.5 10.5L13.8 13.8' }))
      const nav = h('nav', {
        className: 'ofm_nav',
        ref: navRef,
        'data-dock': dockOpen ? 'open' : 'closed',
        'data-scroll-hidden': scrollHidden && !dockOpen ? 'true' : 'false',
        onMouseEnter: revealNavForHover,
        onMouseLeave: leaveNavHover,
        onFocus: revealNavForFocus,
        onBlur: leaveNavFocus,
      },
        /* Floating Dynamic Island capsule: brand+active page | 5 primary groups | ⌘K quick jump */
        h('div', { className: 'ofm_island' },
          h('button', {
            type: 'button',
            className: 'ofm_navbrand',
            title: `${t('title')} · ${tabLabel[tab] ?? ''}`,
            onClick: () => {
              cancelDockClose()
              setGroupId(groupOf(tab).gid)
              setDockOpen(open => !open)
            },
          },
            h('span', { className: 'ofm_navmark', 'aria-hidden': 'true' },
              h('img', { src: BRAND_ICON, alt: '' })),
            h('span', { className: 'ofm_navhere' },
              h('span', { className: 'ofm_navdot', 'aria-hidden': 'true' }),
              tabLabel[tab] ?? t('title'))),
          h('span', { className: 'ofm_navsep', 'aria-hidden': 'true' }),
          h('div', { className: 'ofm_navgroups', role: 'tablist', 'aria-label': t('nav.menu'), onKeyDown: event => {
            if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return
            event.preventDefault()
            const index = groups.findIndex(entry => entry.gid === activeGroup.gid)
            const next = event.key === 'Home' ? groups[0] : event.key === 'End' ? groups.at(-1)
              : groups[(index + (event.key === 'ArrowRight' ? 1 : -1) + groups.length) % groups.length]
            setGroupId(next.gid)
            setDockOpen(true)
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
                 without clicking through every group. */
              'data-pages': group.items.join(','),
              tabIndex: group.gid === activeGroup.gid ? 0 : -1,
              ref: node => { groupRefs.current[group.gid] = node },
              id: `ofm-group-${group.gid}`,
              onMouseEnter: () => { cancelDockClose(); setGroupId(group.gid); setDockOpen(true) },
              onFocus: () => { cancelDockClose(); setGroupId(group.gid); setDockOpen(true) },
              onClick: () => {
                cancelDockClose()
                const same = group.gid === activeGroup.gid
                setGroupId(group.gid)
                if (!group.items.includes(tab)) {
                  setTab(group.items[0])
                  setDockOpen(true)
                } else {
                  setDockOpen(same ? !dockOpen : true)
                }
              },
            }, group.title))),
          h('span', { className: 'ofm_navsep', 'aria-hidden': 'true' }),
          h('button', {
            type: 'button',
            className: 'ofm_cmdbtn',
            'aria-label': t('nav.cmdOpen'),
            title: `${t('nav.cmdOpen')} (${isMac ? '⌘K' : 'Ctrl+K'})`,
            onClick: () => { setDockOpen(false); setCmdOpen(true) },
          },
            searchIcon,
            h('kbd', { className: 'ofm_cmdkbd' }, isMac ? '⌘K' : 'Ctrl+K'))),
        /* Floating sub-tab bubble dock beneath the island (zero layout shift). */
        h('div', { className: 'ofm_navdock', onMouseEnter: cancelDockClose, onMouseLeave: scheduleDockClose },
          h('div', { className: 'ofm_tabs', role: 'tablist', 'aria-label': t('title'), onKeyDown: event => {
            if (event.key === 'ArrowRight' || event.key === 'ArrowDown') { event.preventDefault(); return step(1) }
            if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') { event.preventDefault(); return step(-1) }
            if (event.key === 'Home') { event.preventDefault(); setTab(flatIds[0]); tabRefs.current[flatIds[0]]?.focus?.(); return }
            if (event.key === 'End') { event.preventDefault(); setTab(flatIds.at(-1)); tabRefs.current[flatIds.at(-1)]?.focus?.() }
          } },
            h('span', { className: 'ofm_tabglider', 'aria-hidden': 'true',
              style: {
                transform: `translate(${glider.left}px, ${glider.top}px)`,
                width: `${glider.width}px`,
                height: `${glider.height}px`,
                opacity: activeTabInStrip && glider.width > 0 ? 1 : 0,
              } }),
            stripIds.map((id, index) => h('button', {
              key: `${activeGroup.gid}-${id}`, type: 'button', role: 'tab', 'aria-selected': tab === id ? 'true' : 'false', className: 'ofm_tab', 'data-on': tab === id ? 'true' : 'false',
              style: { '--ti': index },
              tabIndex: tab === id ? 0 : -1,
              ref: node => { tabRefs.current[id] = node },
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
              value: cmdQuery,
              placeholder: t('nav.cmdPlaceholder'),
              onChange: event => setCmdQuery(event.target.value),
              onKeyDown: event => {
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
          h('div', { className: 'ofm_cmdlist', role: 'listbox' },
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
                      role: 'option',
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


      const page = tab === 'guide' ? h(GuidePage, { t, data, go: jumpTo, goStudio })
        : tab === 'studio' ? h(StudioPage, { t, page: studioPage, go: jumpTo, summary })
        : tab === 'agents' ? h(StudioPage, { t, page: 'agents', go: jumpTo, summary })
        : tab === 'profiles' ? h(StudioPage, { t, page: 'library', go: jumpTo, summary })
        : tab === 'workspace' && engineAvailable
        ? h(WorkspacePage, { t, summary, section: workspaceSection, onSelect: setWorkspaceSection })        : tab === 'extensions'
          ? h(ExtensionsPage, { t, onChanged: summary.reload })
          : tab === 'channels'
        ? h(ChannelsPage, { t, ctx, summary: summary?.data, goStudio, stats: stats?.data ?? stats })
        : tab === 'aggregate'
          ? h(AggregatePage, { t, summary })
          : tab === 'saver'
            ? h(SaverPage, { t })
            : tab === 'routing'
              ? h(RoutingPage, { t })
              : tab === 'quota'
                ? h(QuotaPage, { t, ctx })
              : tab === 'leaderboard'
                ? h(LeaderboardPage, { t })
              : tab === 'ledger'
                ? h(LedgerPage, { t, ctx })
                : tab === 'logs'
                  ? h(LogsPage, { t, ctx })
                  : tab === 'gateway'
                    ? h(GatewayPage, { t, ctx })
                    : tab === 'upgrade'
                      ? h(UpgradePage, { t, settings: data.settings, onApply: apply, busy })
                    : tab === 'picks'
                      ? h(PicksPage, { t, effects })
                    : tab === 'feedback' && FEEDBACK_ENABLED
                      ? h(FeedbackPage, { t, version: data.version, onCommunity: () => jumpTo('community') })
                    : tab === 'community'
                      ? h(CommunityPage, { t })
                    : tab === 'eac'
                      ? h(EacPage, { t, data, counts, summary, stats, eacAuth, setEacAuth, eacLogin, busy, catalogBusy, apply, bench, benches, refresh, reprobe })
                      : h(FreePage, { t, data, counts, summary, stats, eacAuth, eacLogin, busy, catalogBusy, apply, bench, benches, refresh, reprobe, effects, toggleEffects, go: jumpTo, goStudio })

      return h('div', { className: 'ofm_root ofm_shell', ref: shellRef, 'data-ofm-effects': effects ? 'on' : 'off', 'data-ofm-active': active ? 'true' : 'false' },
        nav,
        h('div', { className: 'ofm_workspace', id: 'ofm-workspace', role: 'tabpanel', 'aria-labelledby': `ofm-tab-${tab}` }, page),
        h('footer', { className: 'ofm_shellfoot' },
          h('button', {
            type: 'button', className: 'ofm_linkbtn',
            onClick: () => {
              if (disclaimer !== undefined && disclaimer.error !== true) { setDisclaimerOpen(true); return }
              api('/disclaimer').then(payload => { setDisclaimer(payload); setDisclaimerOpen(true) }).catch(() => {})
            },
          }, t('disclaimer.reopen')),
          h('button', { type: 'button', className: 'ofm_linkbtn', onClick: () => jumpTo('community') }, t('nav.tab.community'))),
        cmdPalette,
        disclaimerOpen && disclaimer !== undefined && disclaimer.error !== true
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
