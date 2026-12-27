    function ExtensionsPage({ t, onChanged }) {
      const [state, setState] = useState({ status: 'loading' })
      const [busyId, setBusyId] = useState('')
      /* 安装是一次下载：只转圈的按钮说不清是在干活还是卡住了，所以把已经等了
         多久说出来。只有真的有操作在跑时才起这个每秒一次的计时。 */
      const [busySeconds, setBusySeconds] = useState(0)
      const [detail, setDetail] = useState(undefined)
      const [tab, setTab] = useState('discover')
      const [query, setQuery] = useState('')
      const [typeFilter, setTypeFilter] = useState('all')
      const [sortKey, setSortKey] = useState('curated')
      const [voting, setVoting] = useState('')
      const voteInFlight = useRef(false)
      const [updatingAll, setUpdatingAll] = useState(false)
      /* 2.10 增补：自动更新开关与它的 soak 提示、索引来源、最近操作。
         `updates` 由后端在每次索引读取时算好（seenAt 记第一次看到新版本），
         页面只读；写开关走既有 /settings 路由。 */
      const [autoUpdateBusy, setAutoUpdateBusy] = useState(false)
      /* Tag browsing (magpie's category gesture): click a tag chip, the grid
         narrows to it. `updateProgress` counts a running 全部更新; `selfTests`
         keeps each card's latest selfTest verdict. */
      const [tagFilter, setTagFilter] = useState('')
      const [updateProgress, setUpdateProgress] = useState(null)
      const [selfTests, setSelfTests] = useState({})
      const searchRef = useRef(null)
      const requestOwner = useRef(null)
      const load = useCallback(({ silent = false } = {}) => {
        const owner = requestOwner.current
        if (owner === null || !owner.isActive()) return
        const request = owner.get()
        /* Re-reads keep the previous payload so a refresh (or the read after an
           install) does not blank the page out mid-flight. A poll does not even
           mark the page busy: it re-reads behind a store that is still opening,
           and the shelf already on screen stays there. */
        if (!silent) setState(current => ({ ...current, status: 'loading' }))
        return request.promise
          .then(payload => {
            if (request.isCurrent()) setState(current => request.isCurrent() ? { status: 'ready', ...payload } : current)
          })
          .catch(error => {
            if (request.isCurrent()) setState(current => request.isCurrent() ? { ...current, status: 'error', error: String(error?.message ?? error) } : current)
          })
      }, [])
      useEffect(() => {
        const owner = createMarketRequestOwner({ fetch: () => api('/extensions', { timeout: 20_000 }) })
        requestOwner.current = owner
        void load()
        return () => { owner.dispose(); if (requestOwner.current === owner) requestOwner.current = null }
      }, [load])
      /* The store builds its built-ins on first boot, and `/extensions` answers
         `native.starting` while that runs. A page that only re-read on a manual
         click sat on "启动中，请稍后刷新" forever — the shelf never told it to
         look again. Poll while the store says it is starting, quietly, and stop
         the moment it answers.
         The window is three minutes, not one: a cold boot was measured at 33s
         on the reporting machine and a slower one pays more, and giving up at
         60s is exactly how the page came to sit on "启动中" until a reload. */
      const nativePoll = useRef(0)
      useEffect(() => {
        if (state.native?.starting !== true) { nativePoll.current = 0; return }
        if (nativePoll.current >= 90) return
        const timer = setTimeout(() => {
          nativePoll.current += 1
          void load({ silent: true })
        }, 2_000)
        return () => clearTimeout(timer)
        /* `state` identity is the re-run trigger: a silent read replaces the
           object, so the next poll is scheduled only after this one landed. */
      }, [state, load])
      /* `/` focuses the search box — the marketplace's first gesture is search,
         and the pointer should not be required for it. */
      useEffect(() => {
        const onKey = event => {
          if (event.key !== '/' || event.defaultPrevented === true) return
          const target = event.target
          const tag = target !== null && typeof target === 'object' ? String(target.tagName ?? '').toLowerCase() : ''
          if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable === true) return
          const input = searchRef.current
          if (input === null || input === undefined) return
          event.preventDefault()
          input.focus()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [])
      /* A mutation's response refreshes `installed`, but each registry row also
         carries its own installed/update/enabled copy — left alone, a card keeps
         its stale "update ready" tag (or stays on Install) until a full reload. */
      const act = async (path, body, refresh = true) => {
        const owner = requestOwner.current
        if (owner === null || !owner.isActive()) return
        const mutation = owner.beginMutation()
        setBusyId(body?.id ?? path)
        try {
          const payload = await post(path, body, 120_000)
          if (!mutation.isCurrent()) return payload
          const reconcile = mutation.finish()
          setState(current => mutation.isCurrent() ? applyMarketMutation(current, path, body, payload, refresh) : current)
          if (!refresh || reconcile) void load()
          /* The nav badge and the free-page roster read the summary — refresh it
             so an install/uninstall is reflected everywhere, not just here. */
          onChanged?.()
          return payload
        } catch (error) {
          if (mutation.isCurrent()) {
            if (mutation.finish()) void load()
            showToast({ title: t('ext.failed'), body: String(error?.message ?? error), tone: 'warn' })
          }
          throw error
        } finally { if (mutation.isCurrent()) setBusyId('') }
      }
      /* A write that is allowed to take a minute has to say so; the install
         label reads the elapsed seconds this counter publishes. */
      useEffect(() => {
        if (busyId === '') { setBusySeconds(0); return }
        const started = Date.now()
        const timer = setInterval(() => setBusySeconds(Math.floor((Date.now() - started) / 1_000)), 1_000)
        return () => clearInterval(timer)
      }, [busyId])
      const installFromDetail = async id => {
        const owner = requestOwner.current
        try { await act('/extensions/install', { id }); if (owner?.isActive()) setDetail(undefined) } catch { /* the toast already said why */ }
      }
      const installed = state.installed ?? []
      /* The native installation store's roster, as `/extensions` reports it.
         `undefined` when the server did not send one (older host, or a failed
         read) — never default it to an empty list, or a mounted store would look
         like an unmounted one and every native card would grey out. */
      const nativeStore = state.native
      const nativeById = new Map(nativeStore?.available === true ? (nativeStore.packages ?? []).map(row => [row.id, row]) : [])
      const registry = state.registry
      const registryPlugins = (registry?.plugins ?? []).map(plugin => {
        const owned = nativeById.get(plugin.id)
        if (owned === undefined) return plugin
        return {
          ...plugin,
          installed: true,
          installedVersion: owned.version,
          enabled: owned.enabled === true,
          updateAvailable: !plugin.pinnedVersion && compareVersions(owned.version, plugin.version) < 0,
        }
      })
      const registryById = new Map(registryPlugins.map(plugin => [plugin.id, plugin]))
      const stats = state.marketStats?.items ?? []
      const statsById = new Map(stats.map(row => [row.itemId, row]))
      const known = stats.filter(row => row.known === true)
      const freshness = row => row.freshness ?? state.marketStats?.freshness
      const unconfigured = stats.length > 0 && stats.every(row => ['endpoint-unconfigured', 'endpoint-unavailable'].includes(row.reason))
      const connection = known.length > 0 ? known.some(row => freshness(row) === 'stale') ? 'cached' : 'connected'
        : unconfigured ? 'unconfigured' : 'unknown'
      const toggleLike = async stat => {
        const owner = requestOwner.current
        if (!owner?.isActive() || voteInFlight.current || busyId !== '' || stat?.known !== true || typeof stat.liked !== 'boolean') return
        const mutation = owner.beginMutation()
        const id = stat.itemId
        const replaceStat = next => setState(current => {
          if (!mutation.isCurrent() || !current.marketStats) return current
          const items = current.marketStats.items.map(row => row.itemId === id ? next : row)
          return { ...current, marketStats: { ...current.marketStats, items } }
        })
        voteInFlight.current = true
        setVoting(id)
        replaceStat({ ...stat, liked: !stat.liked, likeCount: Number.isFinite(stat.likeCount) ? Math.max(0, stat.likeCount + (stat.liked ? -1 : 1)) : null })
        try {
          // A DSH LAN page can have Web Crypto without the secure-context UUID helper.
          const event = crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-')
          const result = await post(`/extensions/market-stats/${stat.liked ? 'unlike' : 'like'}`, {
            id, idempotencyKey: `market-${event}`,
          }, 20_000)
          if (!mutation.isCurrent()) return
          if (result?.known !== true || result.itemId !== id || typeof result.liked !== 'boolean') throw new Error('MARKET_STATS_UNAVAILABLE')
          replaceStat({ ...result, freshness: 'fresh' })
        } catch {
          if (!mutation.isCurrent()) return
          replaceStat(stat)
          showToast({ title: t('ext.failed'), body: t('plugins.stats.unknown'), tone: 'warn' })
        } finally {
          voteInFlight.current = false
          if (mutation.isCurrent()) {
            setVoting('')
            if (mutation.finish()) void load({ silent: true })
          }
        }
      }
      const renderStats = id => {
        const stat = statsById.get(id)
        if (!stat || unconfigured) return null
        const unknown = t('guide.unknown')
        const number = value => Number.isFinite(value) ? value.toLocaleString(t.locale) : unknown
        const date = value => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleDateString(t.locale) : unknown
        const values = {
          likes: number(stat.likeCount), downloads: number(stat.downloads), weekDownloads: number(stat.weekDownloads),
          weekUses: number(stat.weekUses), recommended: date(stat.recommendedAt), updated: date(stat.updatedAt),
          magpie: number(stat.externalMagpieUsers), freshness: freshness(stat) === 'fresh' ? t('plugins.stats.live')
            : freshness(stat) === 'stale' ? t('plugins.stats.cached') : unknown,
        }
        const counts = stat.known === true ? t('plugins.stats.counts').replace(/\{(\w+)\}/g, (_, key) => values[key] ?? unknown) : t('plugins.stats.unknown')
        return h('div', { className: 'ofm_row', 'data-known': stat.known === true, style: { flexWrap: 'wrap' } },
          h('span', { className: 'ofm_note', style: { flex: '1 1 14em' } }, counts,
            stat.known && Number.isFinite(Date.parse(stat.sampledAt)) ? ` · ${new Date(stat.sampledAt).toLocaleString(t.locale)}` : ''),
          h(Button, { kind: 'ghost', busy: voting === id, onClick: () => toggleLike(stat),
            disabled: busyId !== '' || voting !== '' || stat.known !== true || typeof stat.liked !== 'boolean' },
            stat.liked === true ? t('plugins.stats.unlike') : t('plugins.stats.like')))
      }
      /* A native install lands in the store, not the VM lock, so the Installed
         tab — which reads that lock — never listed one. Merge the store's roster
         in: a package the user just installed has to appear where they look for
         it. The registry row supplies the display fields the lock would have
         carried; the store supplies the version and enabled bit it owns. */
      const nativeInstalledRows = nativeStore?.available === true
        ? (nativeStore.packages ?? []).filter(row => !installed.some(record => record.id === row.id)).map(row => ({
          ...(registryById.get(row.id) ?? { id: row.id, name: row.id, description: '' }),
          id: row.id, version: row.version, enabled: row.enabled === true,
          installedAt: '', nativeOwned: true,
        }))
        : []
      const installedWithNative = [...installed, ...nativeInstalledRows]
      const needle = query.trim().toLowerCase()
      const discover = registryPlugins.filter(plugin => {
        if (typeFilter !== 'all' && plugin.type !== typeFilter) return false
        /* Tags ride the haystack: "kilo" should find the entry that is tagged kilo
           even when its name never says it. */
        if (needle !== '' && !`${plugin.name} ${plugin.id} ${plugin.summary ?? ''} ${(plugin.tags ?? []).join(' ')}`.toLowerCase().includes(needle)) return false
        if (tagFilter !== '' && !(plugin.tags ?? []).includes(tagFilter)) return false
        return true
      })
      if (sortKey === 'newest') discover.sort((a, b) => String(b.publishedAt ?? '').localeCompare(String(a.publishedAt ?? '')))
      else if (sortKey === 'name') discover.sort((a, b) => String(a.name ?? '').localeCompare(String(b.name ?? '')))
      else if (sortKey !== 'curated') {
        const metric = sortKey === 'likes' ? 'likeCount' : sortKey
        const score = row => {
          const stat = statsById.get(row.id)
          return stat?.known && Number.isFinite(stat[metric]) ? stat[metric] : -1
        }
        discover.sort((a, b) => score(b) - score(a) || a.id.localeCompare(b.id))
      }
      const indexRows = registryPlugins
      const channelCount = indexRows.filter(plugin => plugin.type === 'channel').length
      /* magpie's Installed tab: what is outdated floats to the top with a count
         and an "update all" beside it, so a stale shelf never hides. */
      const updates = installedWithNative.filter(record => registryById.get(record.id)?.updateAvailable === true)
      const installedSorted = [...installedWithNative].sort((a, b) => {
        const ua = registryById.get(a.id)?.updateAvailable === true ? 0 : 1
        const ub = registryById.get(b.id)?.updateAvailable === true ? 0 : 1
        if (ua !== ub) return ua - ub
        return String(b.installedAt ?? '').localeCompare(String(a.installedAt ?? ''))
      })
      /* soak 状态：updates[] 由后端在索引读取时算好，id 对齐。 */
      const updatesById = new Map((state.updates ?? []).map(update => [update.id, update]))
      const soakHint = plugin => {
        const update = updatesById.get(plugin.id)
        if (update === undefined) return ''
        if (update.ready === true) return t('ext.soakReady')
        return t('ext.soakWaiting').replace('{h}', String(Math.max(1, Math.ceil(update.soakRemainingMs / 3_600_000))))
      }
      const auditLabel = action => ({ install: t('ext.auditInstall'), 'install-local': t('ext.auditInstallLocal'), uninstall: t('ext.auditUninstall'), 'set-enabled': t('ext.auditEnabled'), config: t('ext.auditConfig'), secret: t('ext.auditSecret'), 'self-test': t('ext.selfTest'), 'auto-update': t('ext.auditAutoUpdate'), 'registry-refresh': t('ext.auditRegistry') })[action] ?? action
      const sourceLabel = meta => {
        if (meta?.source === 'bundled') return t('ext.sourceBundled')
        const source = String(meta?.source ?? '')
        if (source === '') return ''
        try { return `${new URL(source).hostname}（缓存）` } catch { return source }
      }

      const updateAll = async () => {
        if (updatingAll === true || updates.length === 0) return
        const owner = requestOwner.current
        if (owner === null || !owner.isActive()) return
        setUpdatingAll(true)
        setUpdateProgress({ done: 0, total: updates.length })
        try {
          let done = 0
          for (const record of updates) {
            if (!owner.isActive()) return
            try { await act('/extensions/install', { id: record.id }) } catch { /* one refusal must not strand the rest */ }
            if (!owner.isActive()) return
            done += 1
            setUpdateProgress({ done, total: updates.length })
          }
        } finally { if (owner.isActive()) { setUpdatingAll(false); setUpdateProgress(null) } }
      }
      /* 自动更新开关：写回 /settings 的持久位；页面值以响应的 settings 为准。 */
      const toggleAutoUpdate = async () => {
        if (autoUpdateBusy === true) return
        const owner = requestOwner.current
        if (owner === null || !owner.isActive()) return
        const mutation = owner.beginMutation()
        setAutoUpdateBusy(true)
        try {
          const next = state.autoUpdate !== true
          await post('/settings', { autoUpdateExtensions: next }, 15_000)
          if (!mutation.isCurrent()) return
          const reconcile = mutation.finish()
          setState(current => mutation.isCurrent() ? { ...current, autoUpdate: next } : current)
          if (reconcile) void load()
        } catch (error) {
          if (mutation.isCurrent()) {
            if (mutation.finish()) void load()
            showToast({ title: t('ext.failed'), body: String(error?.message ?? error), tone: 'warn' })
          }
        } finally { if (mutation.isCurrent()) setAutoUpdateBusy(false) }
      }
      /* 迁移助手：导出已安装清单（id、版本、启停、配置；密钥永不导出）。 */
      const exportShelf = () => {
        const rows = state.installed ?? []
        if (rows.length === 0) return
        const shelf = {
          version: 1, exportedAt: new Date().toISOString(),
          plugins: rows.map(record => ({ id: record.id, version: record.version, enabled: record.enabled === true, config: record.values ?? {} })),
        }
        const blob = new Blob([JSON.stringify(shelf, null, 2)], { type: 'application/json' })
        const url = URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = url
        link.download = `ofm-extensions-${new Date().toISOString().slice(0, 10)}.json`
        link.click()
        setTimeout(() => URL.revokeObjectURL(url), 10_000)
        showToast({ title: t('ext.exportDone'), holdMs: 6000 })
      }
      /* 迁移助手：按清单逐个重装并恢复配置与启停；一个失败不拖累其余。 */
      const importShelf = async file => {
        const owner = requestOwner.current
        if (owner === null || !owner.isActive()) return
        let shelf
        try { shelf = JSON.parse(await file.text()) } catch { shelf = null }
        if (!owner.isActive()) return
        const entries = shelf !== null && typeof shelf === 'object' && Array.isArray(shelf?.plugins)
          ? shelf.plugins.filter(row => row !== null && typeof row === 'object' && typeof row.id === 'string')
          : []
        if (entries.length === 0) { showToast({ title: t('ext.importInvalid'), tone: 'warn' }); return }
        const mutation = owner.beginMutation()
        let restored = 0
        let failed = 0
        for (const entry of entries) {
          try {
            await post('/extensions/install', { id: entry.id }, 120_000)
            if (!mutation.isCurrent()) return
            if (entry.config !== null && typeof entry.config === 'object' && !Array.isArray(entry.config)) {
              await post('/extensions/config', { id: entry.id, values: entry.config }, 30_000)
              if (!mutation.isCurrent()) return
            }
            if (entry.enabled === true) await post('/extensions/toggle', { id: entry.id, enabled: true }, 60_000)
            if (!mutation.isCurrent()) return
            restored += 1
          } catch { failed += 1 }
          if (!mutation.isCurrent()) return
        }
        mutation.finish()
        void load()
        showToast({ title: t('ext.importDone').replace('{ok}', String(restored)).replace('{fail}', failed > 0 ? t('ext.importFail').replace('{n}', String(failed)) : ''), tone: failed > 0 ? 'warn' : undefined, holdMs: 8000 })
      }

      /* The manifest's optional selfTest(ctx), run from the card. The verdict is
         data, not a toast: a failed hook paints ✗ + its reason on the card. */
      const runSelfTest = async id => {
        const owner = requestOwner.current
        if (owner === null || !owner.isActive()) return
        const mutation = owner.beginMutation()
        setSelfTests(current => ({ ...current, [id]: { busy: true } }))
        try {
          const verdict = await post('/extensions/self-test', { id }, 20_000)
          if (mutation.isCurrent()) setSelfTests(current => ({ ...current, [id]: { ok: verdict?.ok === true, message: verdict?.message ?? '' } }))
        } catch (error) {
          if (mutation.isCurrent()) setSelfTests(current => ({ ...current, [id]: { ok: false, message: String(error?.message ?? error) } }))
        } finally { if (mutation.isCurrent() && mutation.finish()) void load() }
      }
      const cardFor = (plugin, index = 0, filterable = false) => {
        /* A native row's installed state lives in the store roster, not the VM
           install lock — reading only the lock left every native card offering
           安装 after it had installed. `undefined` when no store is mounted,
           which is a different thing from "not installed". */
        const nativeInstalled = nativeStore?.available === true
          ? nativeStore.packages?.find(row => row.id === plugin.id)
          : undefined
        const record = installed.find(row => row.id === plugin.id) ?? nativeInstalled
        const busy = busyId === plugin.id
        const modelCount = plugin.models?.length ?? plugin.modelCount
        const hasCover = plugin.cover !== null && plugin.cover !== undefined
        const head = h('div', { className: 'ofm_exthead' },
          extensionAvatar(plugin),
          h('div', { className: 'ofm_exttitle' },
            h('div', { className: 'ofm_cardhead' },
              h('span', { className: 'ofm_cardname', title: plugin.name }, plugin.name),
              h('span', { className: 'ofm_badge ok', title: t('ext.verifiedTitle') }, t('ext.verified')),
              plugin.updateAvailable === true ? h('span', { className: 'ofm_hottag' }, t('ext.updateAvailable')) : null),
            h('div', { className: 'ofm_id' }, `${plugin.id} · v${plugin.version} · ${plugin.author || '—'}`)))
        const blurb = h('p', { className: 'ofm_note ofm_extblurb' }, plugin.summary || plugin.description || '')
        /* Two install paths, one button: a native row installs through the
           plugin-platform store, so the button may only be offered once that
           store is actually mounted. Without one every call returns
           NATIVE_CANDIDATE_NOT_ENABLED, and offering the button would be the same
           lie as before.

           "The store is not ready" and "this package is not installed" are two
           different facts: an uninstalled native row is absent from the roster
           by design, so gating on the package's absence greyed out every native
           card forever. Gate on the store, and only say "starting" while it says
           so. */
        const nativeRow = plugin.nativeArtifact !== undefined
        const nativeStoreReady = nativeStore?.available === true
        const nativeStoreStarting = nativeRow && !nativeStoreReady && nativeStore?.starting === true
        const nativeStoreBroken = nativeRow && !nativeStoreReady && !nativeStoreStarting
        const nativePending = nativeStoreStarting
        const hostGate = plugin.installable === false || nativePending || nativeStoreBroken
        const hostHint = nativeStoreStarting
          ? t('ext.nativeInstallPending')
          : nativeStoreBroken
            ? t('ext.nativeStoreUnavailable').replace('{code}', nativeStore?.error ?? 'NATIVE_STATUS_UNAVAILABLE')
            : t('ext.requiresHost').replace('{v}', plugin.minHost ?? '')
        const tagRow = h('div', { className: 'ofm_tags' },
          h('span', { className: 'ofm_chantag' }, plugin.type === 'channel' ? t('ext.channel') : t('ext.enhancement')),
          /* A silent lane takeover (kilo-free → the built-in Kilo) must be visible
             where the user decides to install, not buried in the manifest. */
          plugin.replaces ? h('span', { className: 'ofm_replacetag', title: t('ext.replaces').replace('{name}', plugin.replaces) }, t('ext.replaces').replace('{name}', plugin.replaces)) : null,
          (plugin.tags ?? []).slice(0, 3).map(tag => filterable
            ? h('button', { className: 'ofm_tag ofm_tagbtn', key: tag, type: 'button', title: t('ext.filterTag'), onClick: () => { setTab('discover'); setTagFilter(tag) } }, tag)
            : h('span', { className: 'ofm_tag', key: tag }, tag)),
          typeof modelCount === 'number' && modelCount > 0 ? h('span', { className: 'ofm_badge' }, t('ext.modelCount').replace('{n}', String(modelCount))) : null)
        const acquire = label => h(Button, {
          kind: 'primary', disabled: busy || hostGate, busy,
          title: hostGate ? hostHint : undefined,
          onClick: () => act('/extensions/install', { id: plugin.id }),
        }, busy ? (busySeconds > 0 ? t('ext.installingFor').replace('{n}', String(busySeconds)) : t('ext.installing')) : label)
        const action = record === undefined
          ? hostGate
            ? h('span', { className: 'ofm_badge throttled', title: hostHint }, hostHint)
            : acquire(t('ext.install'))
          : plugin.updateAvailable === true
            ? acquire(t('ext.update'))
            : h('span', { className: 'ofm_badge ok' }, t('ext.installed'))
        const actions = h('div', { className: 'ofm_extfoot' },
          h(Button, { onClick: () => setDetail({
            ...plugin,
            nativeStoreReady,
            nativeStoreStarting,
            nativeStoreError: nativeStore?.error,
          }) }, t('ext.detail')),
          action)
        if (record === undefined) {
          return h('article', {
            className: `ofm_card ofm_extcard ${plugin.type === 'channel' ? 'channel' : 'enhancement'}${hasCover ? ' hascover' : ''}`,
            key: plugin.id, style: { '--i': String(index) },
          }, h(ExtensionCover, { plugin }), head, blurb, tagRow, renderStats(plugin.id), actions)
        }
        const fields = []
        /* A native store record carries only `{id, version, enabled}` — the
           configuration form is the VM installer's surface and the store has no
           equivalent yet. Reading `.config` off it threw, and the throw took the
           whole page down with it (a blank panel, not a missing form). */
        for (const field of record.config ?? []) {
          if (field.type === 'toggle') {
            fields.push(h('div', { className: 'ofm_row', key: field.key, style: { gap: 8 } },
              h('span', { className: 'ofm_note', style: { minWidth: 90 } }, field.label),
              h(Switch, {
                checked: record.values?.[field.key] === true, label: field.label,
                onChange: () => act('/extensions/config', { id: plugin.id, values: { [field.key]: !(record.values?.[field.key] === true) } }),
              })))
          } else if (field.type === 'select') {
            // The manifest's option list is the whole truth: render it, save the
            // pick the moment it changes.
            const options = field.options ?? []
            const current = String(record.values?.[field.key] ?? (options.includes(String(field.default)) ? field.default : options[0] ?? ''))
            fields.push(h('div', { className: 'ofm_row', key: field.key, style: { gap: 8 } },
              h('span', { className: 'ofm_note', style: { minWidth: 90 } }, field.label),
              h('select', {
                className: 'ofm_input', value: current, style: { minWidth: 140 },
                onChange: event => {
                  if (event.target.value !== current) act('/extensions/config', { id: plugin.id, values: { [field.key]: event.target.value } })
                },
              }, options.map(option => h('option', { key: option, value: option }, option)))))
          } else {
            const numeric = field.type === 'number'
            fields.push(h('div', { className: 'ofm_row', key: field.key, style: { gap: 8 } },
              h('span', { className: 'ofm_note', style: { minWidth: 90 } }, field.label),
              h('input', {
                className: 'ofm_input', type: field.type === 'password' ? 'password' : numeric ? 'number' : 'text', style: { minWidth: 140 },
                defaultValue: record.values?.[field.key] ?? '', placeholder: field.type === 'password' ? t('ext.secretPlaceholder') : '',
                onBlur: event => {
                  const raw = event.target.value
                  if (numeric && raw === '') return // untouched, not a zero
                  const next = numeric ? Number(raw) : raw
                  if (next !== (record.values?.[field.key] ?? '')) {
                    act('/extensions/config', { id: plugin.id, values: { [field.key]: next } })
                  }
                },
              })))
          }
        }
        for (const key of record.permissions?.secrets ?? []) {
          const hint = (record.secrets ?? []).find(row => row.key === key)?.hint ?? ''
          fields.push(h('div', { className: 'ofm_row', key, style: { gap: 8 } },
            h('span', { className: 'ofm_note', style: { minWidth: 90 } }, key),
            h('input', {
              className: 'ofm_input', type: 'password', style: { minWidth: 140 }, placeholder: t('ext.secretPlaceholder'),
              onBlur: event => {
                if (event.target.value !== '') {
                  act('/extensions/secret', { id: plugin.id, key, value: event.target.value })
                  event.target.value = ''
                }
              },
            }),
            h('span', { className: 'ofm_note' }, hint)))
        }
        const selfTest = selfTests[plugin.id]
        const controls = h('div', { className: 'ofm_row' },
          record.selfTestAvailable === true
            ? h(Button, { disabled: busy || selfTest?.busy === true, busy: selfTest?.busy === true, onClick: () => runSelfTest(plugin.id) }, t('ext.selfTest'))
            : null,
          h(Button, { disabled: busy, busy, onClick: () => act('/extensions/toggle', { id: plugin.id, enabled: !(record.enabled === true) }) },
            record.enabled === true ? t('ext.disable') : t('ext.enable')),
          h(Button, {
            danger: true, disabled: busy, busy,
            onClick: () => { if (window.confirm(t('ext.confirmRemove').replace('{name}', plugin.name))) act('/extensions/uninstall', { id: plugin.id }) },
          }, t('ext.uninstall')),
          record.state !== undefined && record.state !== 'ready' && record.enabled === true
            ? h('span', { className: 'ofm_badge throttled', title: record.error }, t('ext.notRunning'))
            : null,
          selfTest !== undefined && selfTest.busy !== true
            ? selfTest.ok === true
              ? h('span', { className: 'ofm_badge ok', title: selfTest.message }, t('ext.selfTestOk'))
              : h('span', { className: 'ofm_badge throttled', title: selfTest.message }, t('ext.selfTestFail'))
            : null)
        return h('article', {
          className: `ofm_card ofm_extcard ${plugin.type === 'channel' ? 'channel' : 'enhancement'}${hasCover ? ' hascover' : ''}`,
          key: plugin.id, style: { '--i': String(index) },
        },
          h(ExtensionCover, { plugin }), head, blurb, tagRow, renderStats(plugin.id), actions,
          /* 可更新的卡片多一行：最新一条更新说明 + soak 状态。一个「有更新」
             徽标不解释为什么值得装，这一行解释。 */
          plugin.updateAvailable === true
            ? h('p', { className: 'ofm_soakline' }, [
              (plugin.changelog ?? [])[0] ?? '',
              (plugin.changelog ?? []).length > 0 ? ' · ' : '',
              soakHint(plugin),
            ].join('')) : null,
          fields.length > 0 ? h('div', { className: 'ofm_sec', style: { gap: 4 } }, fields) : null,
          controls)
      }
      return h('div', { className: 'ofm_page' },
        h('header', { className: 'ofm_hero ofm_glass' },
          h('div', { className: 'ofm_pagehead' },
            h('div', { className: 'ofm_pagetitle' },
              h('h2', null, t('ext.title')),
              h('p', { className: 'ofm_pagesub' }, t('ext.sub'))),
            h('div', { className: 'ofm_pills' },
              h(EffectBadge, { t, kind: 'futureAction' }),
              h(Pill, { strong: true }, t('ext.count').replace('{n}', String(indexRows.length))),
              h(Pill, null, t('ext.countByType').replace('{c}', String(channelCount)).replace('{e}', String(indexRows.length - channelCount))),
              h(Button, {
                disabled: busyId === '/extensions/registry/refresh', busy: busyId === '/extensions/registry/refresh',
                onClick: () => act('/extensions/registry/refresh', undefined, false),
              }, t('ext.refresh')))),
          h('div', { className: 'ofm_seg', role: 'group', style: { alignSelf: 'flex-start' } },
            [['discover', t('ext.tabDiscover')], ['installed', t('ext.tabInstalled')], ['security', t('ext.tabSecurity')]].map(([key, label]) =>
              h('button', { key, type: 'button', 'aria-pressed': tab === key ? 'true' : 'false', onClick: () => setTab(key) }, label)))),
        h(NativeExtensionPagesPanel, { t }),
        state.marketStats && tab !== 'security' ? h('div', { role: 'status', className: 'ofm_note', 'data-state': connection },
          t(`plugins.market.${connection}Title`), known.length ? ` · ${known.length} / ${stats.length}` : '') : null,
        state.status === 'error' ? h('div', { className: 'ofm_callout ofm_error' }, h('div', null, h('b', null, t('ext.empty')), h('div', null, state.error))) : null,
        tab === 'discover' ? h(Fragment, null,
          h('div', { className: 'ofm_row ofm_exttoolbar' },
            h('div', { className: 'ofm_extsearch' },
              h('input', {
                ref: searchRef, className: 'ofm_input', type: 'search', placeholder: t('ext.search'),
                value: query, 'aria-keyshortcuts': '/', onChange: event => setQuery(event.target.value),
              }),
              h('kbd', { className: 'ofm_kbd', title: t('ext.searchHint'), 'aria-hidden': 'true' }, '/')),
            h('div', { className: 'ofm_seg', role: 'group', 'aria-label': t('ext.type') },
              [['all', t('ext.all'), indexRows.length], ['channel', t('ext.channel'), channelCount], ['enhancement', t('ext.enhancement'), indexRows.length - channelCount]].map(([key, label, count]) =>
                h('button', { key, type: 'button', 'aria-pressed': typeFilter === key ? 'true' : 'false', onClick: () => setTypeFilter(key) },
                  label, h('span', { className: 'ofm_segcount' }, String(count))))),
            h('select', { className: 'ofm_input', 'aria-label': t('ext.sort'), value: sortKey, onChange: event => setSortKey(event.target.value) },
              h('option', { value: 'curated' }, t('ext.sortCurated')),
              h('option', { value: 'newest' }, t('ext.sortNewest')),
              h('option', { value: 'name' }, t('ext.sortName')),
              state.marketStats && !unconfigured ? ['likes', 'downloads', 'weekDownloads', 'weekUses'].map(key =>
                h('option', { key, value: key }, t(`plugins.sort.${key}`))) : null)),
          h('div', { className: 'ofm_row ofm_exttoolbar' },
            h('span', { className: 'ofm_inlinehint', title: t('ext.autoUpdateHint').replace('{h}', String(state.registryMeta?.soakHours ?? 2)) },
              h(Switch, {
                label: t('ext.autoUpdate'), checked: state.autoUpdate === true, disabled: autoUpdateBusy,
                onChange: () => { void toggleAutoUpdate() },
              })),
            sourceLabel(state.registryMeta) !== ''
              ? h('span', { className: 'ofm_extsource', title: `${t('ext.source')}: ${state.registryMeta?.source ?? ''}` },
                `${t('ext.source')} · ${sourceLabel(state.registryMeta)}`) : null,
            tagFilter !== '' ? h('span', { className: 'ofm_note' }, `${t('ext.filterTag')}:`) : null,
            tagFilter !== '' ? h('span', { className: 'ofm_tag' }, tagFilter) : null,
            tagFilter !== '' ? h(Button, { onClick: () => setTagFilter('') }, t('ext.clearSearch')) : null),
          !registry && state.status === 'ready' ? h('div', { className: 'ofm_callout' },
            h('div', null,
              h('b', null, t('ext.empty')),
              h('div', null, state.registryError !== undefined && state.registryError !== '' ? state.registryError : t('ext.indexHint')))) : null,
          !registry && state.status === 'loading'
            ? h('div', { className: 'ofm_grid ofm_extgrid' },
              [0, 1, 2, 3, 4, 5].map(index => h('div', {
                className: 'ofm_extskel', key: String(index), 'aria-hidden': 'true', style: { '--i': String(index) },
              }, h('i', { style: { width: '42%' } }), h('i', { style: { width: '68%' } }),
                h('i', { style: { width: '86%' } }), h('i', { style: { width: '55%' } }))))
            : h('div', { className: 'ofm_grid ofm_extgrid' }, discover.map((plugin, index) => cardFor(plugin, index, true))),
          discover.length === 0 && registry !== null && state.status === 'ready' ? h('div', { className: 'ofm_extempty' },
            h('p', { className: 'ofm_note' }, t('ext.discoverEmpty')),
            (query.trim() !== '' || typeFilter !== 'all' || tagFilter !== '')
              ? h(Button, { onClick: () => { setQuery(''); setTypeFilter('all'); setTagFilter(''); searchRef.current?.focus?.() } }, t('ext.clearSearch'))
              : h('a', { className: 'ofm_linkbtn', href: 'https://github.com/Ebony-Vinyl/ofm-extensions', target: '_blank', rel: 'noopener noreferrer' }, t('ext.openRepo'))) : null)
        : tab === 'installed' ? h(Fragment, null,
          h('div', { className: 'ofm_row ofm_exttoolbar' },
            updates.length > 0 ? h('span', { className: 'ofm_badge region-blocked' }, t('ext.updateCount').replace('{n}', String(updates.length))) : null,
            updates.length > 0 ? h(Button, { kind: 'primary', disabled: updatingAll, busy: updatingAll, onClick: updateAll },
              updatingAll && updateProgress !== null
                ? t('ext.updateProgress').replace('{i}', String(updateProgress.done)).replace('{n}', String(updateProgress.total))
                : t('ext.updateAll')) : null,
            h(Button, { onClick: exportShelf, disabled: installed.length === 0, title: t('ext.shelfTitle') }, t('ext.exportShelf')),
            h('label', { className: 'ofm_importlabel', title: t('ext.shelfTitle') },
              h('input', {
                type: 'file', accept: 'application/json,.json', hidden: true,
                onChange: event => { const file = event.target.files?.[0]; if (file !== undefined) void importShelf(file); event.target.value = '' },
              }),
              h(Button, { disabled: busyId !== '' }, t('ext.importShelf')))),
          /* The grid maps the merged roster, so the empty state has to read the
             same list: a store-owned package is installed even though the VM
             lock is empty, and "nothing installed yet" beside it would be a lie. */
          installedWithNative.length === 0 ? h('p', { className: 'ofm_note' }, t('ext.installedEmpty'))
            : h('div', { className: 'ofm_grid ofm_extgrid' }, installedSorted.map((record, index) => cardFor({
              ...record, summary: record.description,
              tags: registryById.get(record.id)?.tags ?? [],
              publishedAt: registryById.get(record.id)?.publishedAt ?? record.installedAt,
              updateAvailable: registryById.get(record.id)?.updateAvailable === true,
              changelog: registryById.get(record.id)?.changelog ?? [],
              cover: registryById.get(record.id)?.cover,
              installed: true,
            }, index))),
          installed.length > 0 ? h(Section, { title: t('ext.auditTitle') },
            (state.audit ?? []).length > 0
              ? h('div', { className: 'ofm_audrows' },
                state.audit.slice().reverse().slice(0, 12).map((entry, index) => h('div', { className: 'ofm_audrow', key: `${entry.at}-${index}` },
                  h('span', { className: 'ofm_audat' }, new Date(entry.at).toLocaleString(t.locale)),
                  h('b', null, auditLabel(entry.action)),
                  h('code', null, entry.id),
                  entry.version !== undefined ? h('span', { className: 'ofm_note' }, `v${entry.version}`) : null,
                  entry.enabled !== undefined ? h('span', { className: 'ofm_note' }, entry.enabled === true ? t('ext.enable') : t('ext.disable')) : null)))
              : h('p', { className: 'ofm_note' }, t('ext.auditEmpty'))) : null)
        : h('div', { className: 'ofm_panel' },
          h('div', { className: 'ofm_paneltitle' }, t('ext.security')),
          h('p', { className: 'ofm_note', style: { lineHeight: 1.7 } }, t('ext.securityBody')),
          h('p', { className: 'ofm_note', style: { lineHeight: 1.7 } }, t('ext.securityBody2')),
          typeof state.registry?.generatedAt === 'string' && state.registry.generatedAt !== ''
            ? h('p', { className: 'ofm_note', style: { lineHeight: 1.7 } }, t('ext.indexFresh').replace('{at}', new Date(state.registry.generatedAt).toLocaleString(t.locale)))
            : null,
          h('div', { className: 'ofm_row' },
            h('a', { className: 'ofm_linkbtn', href: `https://github.com/${'Ebony-Vinyl'}/ofm-extensions`, target: '_blank', rel: 'noopener noreferrer' }, t('ext.openRepo')))),
        detail !== undefined ? h(ExtensionDetail, { t, detail, busy: busyId === detail.id, busySeconds, onInstall: installFromDetail, onClose: () => setDetail(undefined) }) : null)
    }

    /* A type-tinted letter avatar stands in for the manifest's (still optional)
       icon: every card gets a face even when the author shipped none. */
    function extensionAvatar(plugin) {
      const initial = String(plugin?.name ?? plugin?.id ?? '?').trim().charAt(0).toUpperCase()
      return h('span', {
        className: `ofm_extavatar ${plugin?.type === 'channel' ? 'channel' : 'enhancement'}`,
        'aria-hidden': 'true',
      }, initial === '' ? '·' : initial)
    }

    /* The card's cover banner. The bytes ride the host's own /extensions/cover
       route (digest-verified server-side, cached on disk); when the author
       shipped none — or the fetch fails — the card simply renders without one.
       The fallback state is per-card so one bad image never blanks the grid. */
    function ExtensionCover({ plugin }) {
      const [failed, setFailed] = useState(false)
      if (plugin?.cover === null || plugin?.cover === undefined || failed) return null
      return h('div', { className: 'ofm_extcover' },
        h('img', {
          src: `${API}/extensions/cover?id=${encodeURIComponent(plugin.id)}`,
          alt: '', loading: 'lazy', decoding: 'async',
          // 淡入：字节到位前不占住卡片顶部的视觉重量，一张慢图不撕开骨架。
          onLoad: event => event.currentTarget.classList.add('ofm_loaded'),
          onError: () => setFailed(true),
        }))
    }

    /* The detail drawer portals to BODY, exactly like the disclaimer and
       announcement modals: page containers are z-index:1 stacking contexts
       while the nav card is z-index:30, so an inline fixed scrim would slide
       under the nav card and get clipped in the desktop host. */
    function ExtensionDetail({ t, detail, busy, busySeconds = 0, onInstall, onClose }) {
      const host = useMemo(() => {
        const node = document.createElement('div')
        node.setAttribute('data-ofm-extension-detail-root', 'true')
        document.body.appendChild(node)
        return node
      }, [])
      useEffect(() => () => { if (host.parentNode !== null) host.parentNode.removeChild(host) }, [host])
      const dialogRef = useRef(null)
      useEffect(() => {
        dialogRef.current?.focus()
        const onKey = event => { if (event.key === 'Escape') onClose() }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [onClose])
      const origins = detail.permissions?.network ?? []
      const modelCount = detail.models?.length ?? detail.modelCount
      const externalUrl = value => {
        try {
          const url = new URL(String(value ?? ''))
          return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : ''
        } catch { return '' }
      }
      const sourceUrl = externalUrl(detail.sourceUrl)
      const homepage = externalUrl(detail.homepage)
      const repository = externalUrl(detail.repository)
      const repositoryHost = repository === '' ? '' : new URL(repository).host
      const meta = [
        [t('ext.type'), detail.type === 'channel' ? t('ext.channel') : t('ext.enhancement')],
        [t('ext.license'), detail.license || '—'],
        [t('ext.published'), String(detail.publishedAt ?? '').slice(0, 10) || '—'],
        [t('ext.models'), typeof modelCount === 'number' && modelCount > 0 ? String(modelCount) : '—'],
        ...(repositoryHost !== '' ? [[t('ext.repository'), repositoryHost]] : []),
      ]
      const nativeStoreReady = detail.nativeArtifact === undefined || detail.nativeStoreReady === true
      const canAcquire = (detail.installed !== true || detail.updateAvailable === true)
        && detail.installable !== false && nativeStoreReady
      return ReactDOM.createPortal(h('div', { className: 'ofm_scrim', onClick: onClose },
        h('div', {
          className: 'ofm_ann ofm_extdetail', role: 'dialog', 'aria-modal': 'true', 'aria-label': detail.name,
          tabIndex: -1, ref: dialogRef, onClick: event => event.stopPropagation(),
        },
          h(ExtensionCover, { plugin: detail }),
          h('div', { className: 'ofm_annhead ofm_exthead' },
            extensionAvatar(detail),
            h('div', { className: 'ofm_exttitle' },
              h('h3', { className: 'ofm_anntitle' }, detail.name),
              h('p', { className: 'ofm_annsub' }, `${detail.id} · v${detail.version} · ${detail.author || ''}`))),
          h('div', { className: 'ofm_annbody' },
            h('p', null, detail.summary || detail.description || ''),
            (detail.tags ?? []).length > 0 ? h('div', { className: 'ofm_tags' }, detail.tags.map(tag => h('span', { className: 'ofm_tag', key: tag }, tag))) : null,
            detail.replaces ? h('div', { className: 'ofm_tags' }, h('span', { className: 'ofm_replacetag' }, t('ext.replaces').replace('{name}', detail.replaces))) : null,
            detail.installed !== true ? h('p', { className: 'ofm_note' }, t('ext.notInstalledHint')) : null,
            detail.installable === false ? h('p', { className: 'ofm_note' }, t('ext.requiresHost').replace('{v}', detail.minHost ?? '')) : null,
            !nativeStoreReady ? h('p', { className: 'ofm_note' }, detail.nativeStoreStarting === true
              ? t('ext.nativeInstallPending')
              : t('ext.nativeStoreUnavailable').replace('{code}', detail.nativeStoreError ?? 'NATIVE_STATUS_UNAVAILABLE')) : null,
            (detail.hooks ?? []).length > 0 ? h('div', { className: 'ofm_row', style: { gap: 6, alignItems: 'center' } },
              h('span', { className: 'ofm_note' }, t('ext.hooks')),
              detail.hooks.map(hookName => h('code', { key: hookName }, hookName))) : null,
            h('div', { className: 'ofm_kv' }, meta.map(([label, value]) => h('div', { className: 'ofm_kvc', key: label },
              h('b', null, value), h('span', null, label)))),
            /* 渠道插件的模型货架：装之前就知道它接进哪些模型，而不只是个数。 */
            (detail.models ?? []).length > 0 ? h('div', { className: 'ofm_modelshelf' },
              detail.models.slice(0, 14).map(model => h('span', {
                className: 'ofm_modelchip', key: model.id, title: `${model.id}${model.wire ? ` · ${model.wire}` : ''}`,
              }, model.name ?? model.id)),
              detail.models.length > 14 ? h('span', { className: 'ofm_note' }, `+${detail.models.length - 14}`) : null) : null,
            (detail.changelog ?? []).length > 0 ? h('div', { className: 'ofm_sec' },
              h('b', { style: { fontSize: 12.5 } }, t('ext.changelog')),
              h('ul', { className: 'ofm_changelog' }, detail.changelog.map((row, index) =>
                h('li', { key: index }, row)))) : null,
            h('div', { className: 'ofm_sec' },
              h('b', { style: { fontSize: 12.5 } }, t('ext.permissions')),
              h('p', { className: 'ofm_note' }, t('ext.permNetwork').replace('{n}', String(origins.length))),
              origins.length > 0
                ? h('div', { className: 'ofm_extorigins' }, origins.map(origin => h('code', { key: origin }, origin)))
                : h('p', { className: 'ofm_note' }, t('ext.originEmpty')),
              h('p', { className: 'ofm_note' }, t('ext.permSecrets').replace('{n}', String(detail.permissions?.secrets?.length ?? 0))),
              h('p', { className: 'ofm_note' }, `${t('ext.storage')}: ${detail.permissions?.storage === true ? t('ext.storageOn') : t('ext.storageOff')}`))),
          h('div', { className: 'ofm_annfoot' },
            detail.installed === true && detail.updateAvailable !== true ? h('span', { className: 'ofm_badge available' }, t('ext.installed')) : null,
            h('span', { className: 'spacer' }),
            sourceUrl !== '' ? h('a', { className: 'ofm_linkbtn', href: sourceUrl, target: '_blank', rel: 'noopener noreferrer' }, t('ext.viewSource')) : null,
            homepage !== '' ? h('a', { className: 'ofm_linkbtn', href: homepage, target: '_blank', rel: 'noopener noreferrer' }, t('ext.openHomepage')) : null,
            repository !== '' && repository !== homepage ? h('a', { className: 'ofm_linkbtn', href: repository, target: '_blank', rel: 'noopener noreferrer' }, t('ext.openRepository')) : null,
            canAcquire ? h(Button, {
              kind: 'primary', disabled: busy === true, busy: busy === true,
              onClick: () => onInstall?.(detail.id),
            }, busy === true ? (busySeconds > 0 ? t('ext.installingFor').replace('{n}', String(busySeconds)) : t('ext.installing')) : detail.installed === true ? t('ext.update') : t('ext.install')) : null,
            h(Button, { onClick: onClose }, t('ext.close'))))), host)
    }

