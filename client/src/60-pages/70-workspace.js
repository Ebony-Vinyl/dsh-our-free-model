    const EFFECTS_KEY = 'ofm.visualEffects'
    const TAB_KEY = 'ofm.tab'
    // The collector now runs on the replacement gateway host and its
    // certificate is pinned by the server half, so the page can be advertised
    // again. Keep the switch: a build without a reachable collector should be
    // able to hide the entry without deleting the implementation.
    const FEEDBACK_ENABLED = true
    const TABS = ['free', 'guide', 'studio', 'eac', 'channels', 'aggregate', 'workspace', 'agents', 'profiles', 'extensions', 'saver', 'routing', 'quota', 'leaderboard', 'ledger', 'logs', 'gateway', 'upgrade', 'picks']
    if (FEEDBACK_ENABLED) TABS.push('feedback')
    TABS.push('community')
    const WORKSPACE_CSS = `
      .who{min-width:0}
      .who .name,.nm .n,.lib-path{white-space:normal!important;overflow-wrap:anywhere;overflow:visible!important;text-overflow:clip!important}
      .lib-path{height:auto!important;max-width:100%;text-align:left}
      .sheet .grid{grid-template-columns:repeat(auto-fill,minmax(min(220px,100%),1fr))!important}
      .sheet .tile{height:auto;min-height:34px;padding-top:6px;padding-bottom:6px}
      .sheet .kind,.row-head{flex-wrap:wrap}
      .row-head .label{min-width:0;white-space:normal;overflow-wrap:anywhere}
      input,select,textarea{min-width:0;max-width:100%;box-sizing:border-box}
      @media(max-width:440px){
        .row{flex-wrap:wrap;align-items:flex-start}
        button.text{white-space:normal;overflow-wrap:anywhere;max-width:100%}
        #view-sessions .who{flex:1 1 140px}
      }
    `

    function WorkspaceIcon({ name }) {
      const paths = {
        expand: ['M8 3H5a2 2 0 0 0-2 2v3', 'M16 3h3a2 2 0 0 1 2 2v3', 'M21 16v3a2 2 0 0 1-2 2h-3', 'M8 21H5a2 2 0 0 1-2-2v-3'],
        close: ['M18 6 6 18', 'm6 6 12 12'],
        refresh: ['M3 12a9 9 0 0 1 15.36-6.36L21 8', 'M21 3v5h-5', 'M21 12a9 9 0 0 1-15.36 6.36L3 16', 'M8 16H3v5'],
        settings: ['M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z'],
      }
      return h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        (paths[name] ?? []).map((d, i) => h('path', { key: i, d })),
        name === 'settings' ? h('circle', { cx: 12, cy: 12, r: 3 }) : null)
    }

    const optionalWorkbenchRequest = (path, body, timeout = 30_000) => body === undefined
      ? api(path, { timeout, cache: 'no-store' }) : post(path, body, timeout)

    const nativePageFailure = reason => /^[A-Z][A-Z0-9_]{1,100}$/.test(reason?.message) ? reason.message : 'PAGE_REQUEST_FAILED'
    const nativePagesRequest = async (path, body, signal) => {
      const timeout = AbortSignal.timeout(35_000)
      const response = await fetch(API + path, { method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
      const value = await response.json().catch(() => { throw new Error('PAGE_RESPONSE_INVALID') })
      if (!response.ok) throw new Error(/^[A-Z][A-Z0-9_]{1,100}$/.test(value?.error) ? value.error : 'PAGE_REQUEST_FAILED')
      return value
    }

    /** One shared owner controller. Only the private MessagePort crosses the
     * opaque frame boundary; view tokens never enter iframe URLs or messages. */
    function NativeExtensionPagesPanel({ t, active = true, request = nativePagesRequest, uiBase = API, accountRef }) {
      const [pages, setPages] = useState([]), [loading, setLoading] = useState(false), [error, setError] = useState('')
      const [view, setView] = useState(null), [connecting, setConnecting] = useState(false), [expired, setExpired] = useState(false), [selected, setSelected] = useState(null)
      const frame = useRef(null), owned = useRef(null), alive = useRef(false), discovery = useRef(null), opening = useRef(null), serial = useRef(0)
      const requested = useRef(request); requested.current = request
      const referenceKey = JSON.stringify(accountRef ?? null)
      const drop = useCallback(() => {
        serial.current++; opening.current?.abort(); opening.current = null
        const current = owned.current; owned.current = null
        if (!current) return
        current.controller.abort(); clearTimeout(current.timer); current.port?.close()
        void requested.current('/native/pages/close', { viewId: current.view.viewId, token: current.view.token }).catch(() => {})
      }, [])
      const reload = useCallback(async () => {
        discovery.current?.abort(); const controller = new AbortController(); discovery.current = controller
        setLoading(true); setError('')
        try {
          const status = await requested.current('/native/status', undefined, controller.signal)
          if (!Array.isArray(status?.packages)) throw new Error('PAGE_RESPONSE_INVALID')
          const found = []
          for (const pkg of status.packages.filter(row => row.state !== 'disabled')) {
            const ref = accountRef?.packageId === pkg.id ? accountRef : undefined
            const rows = await requested.current('/native/rpc', { packageId: pkg.id, method: 'pages.list', params: ref ? { accountRef: ref } : {} }, controller.signal)
            if (!Array.isArray(rows)) throw new Error('PAGE_RESPONSE_INVALID')
            for (const row of rows) if (['pages', 'panels'].includes(row.kind) && row.packageId === pkg.id && row.descriptor?.entry && typeof row.descriptor.title === 'string') found.push({ ...row, ...(ref ? { accountRef: ref } : {}) })
          }
          if (alive.current && !controller.signal.aborted) setPages(found)
        } catch (reason) { if (alive.current && !controller.signal.aborted) setError(nativePageFailure(reason)) }
        finally { if (alive.current && !controller.signal.aborted) setLoading(false) }
      }, [referenceKey])
      const openPage = useCallback(async page => {
        drop(); const generation = serial.current, controller = new AbortController(); opening.current = controller
        setView(null); setSelected(page); setConnecting(true); setExpired(false); setError('')
        let opened
        try {
          opened = await requested.current('/native/pages/open', { packageId: page.packageId, id: page.id, kind: page.kind, ...(page.accountRef ? { accountRef: page.accountRef } : {}) }, controller.signal)
          if (!opened || opened.packageId !== page.packageId || opened.id !== page.id || !/^[a-f0-9]{64}$/.test(opened.resourceTicket) || typeof opened.viewId !== 'string' || typeof opened.token !== 'string' || !Array.isArray(opened.rpcMethods) || !Number.isSafeInteger(opened.expiresAt) || opened.expiresAt <= Date.now() || !/^[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/.test(opened.entry) || opened.entry.split('/').some(part => part === '.' || part === '..')) throw new Error('PAGE_RESPONSE_INVALID')
          if (!alive.current || controller.signal.aborted || serial.current !== generation) { void requested.current('/native/pages/close', { viewId: opened.viewId, token: opened.token }).catch(() => {}); return }
          const current = { view: opened, controller, port: null, pending: new Set(), timer: null }
          owned.current = current; opening.current = null
          current.timer = setTimeout(() => { if (owned.current !== current) return; drop(); if (alive.current) { setView(null); setConnecting(false); setExpired(true) } }, opened.expiresAt - Date.now())
          setView(opened)
        } catch (reason) { if (alive.current && !controller.signal.aborted && serial.current === generation) { setError(nativePageFailure(reason)); setConnecting(false) } }
      }, [drop])
      useEffect(() => {
        alive.current = active
        if (active) void reload()
        return () => { alive.current = false; discovery.current?.abort(); drop() }
      }, [active, reload, drop])
      useEffect(() => {
        const connect = event => {
          const current = owned.current, value = event.data
          if (!current || current.port || event.source !== frame.current?.contentWindow || event.origin !== 'null' || value?.type !== 'ofm:page:ready' || value.packageId !== current.view.packageId || value.pageId !== current.view.id || event.ports.length) return
          const channel = new MessageChannel(); current.port = channel.port1
          channel.port1.onmessage = async message => {
            const input = message.data, validId = typeof input?.id === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(input.id)
            if (!validId || owned.current !== current || current.controller.signal.aborted) return
            const answer = value => { if (owned.current === current && !current.controller.signal.aborted) channel.port1.postMessage({ id: input.id, ...value }) }
            let length
            try { length = new TextEncoder().encode(JSON.stringify(input)).length } catch { return answer({ error: 'PAGE_RPC_DENIED' }) }
            if (!input || Object.keys(input).some(key => !['id', 'method', 'input'].includes(key)) || length > 256 * 1024 || !current.view.rpcMethods.includes(input.method) || current.pending.has(input.id) || current.pending.size >= 8) return answer({ error: 'PAGE_RPC_DENIED' })
            current.pending.add(input.id)
            try { const result = await requested.current('/native/pages/rpc', { viewId: current.view.viewId, token: current.view.token, method: input.method, input: input.input ?? {} }, current.controller.signal); answer({ result }) }
            catch (reason) { answer({ error: nativePageFailure(reason) }) }
            finally { current.pending.delete(input.id) }
          }
          channel.port1.start()
          event.source.postMessage({ type: 'ofm:page:connect' }, '*', [channel.port2])
          if (alive.current) setConnecting(false)
        }
        window.addEventListener('message', connect)
        return () => window.removeEventListener('message', connect)
      }, [])
      if (!active) return null
      return h('section', { className: 'ofm_panel', 'aria-label': t('nativePages.title'), 'data-testid': 'native-extension-pages', style: { minWidth: 0 } },
        h('div', { className: 'ofm_row', style: { flexWrap: 'wrap', justifyContent: 'space-between' } }, h('h3', null, t('nativePages.title')), h('button', { type: 'button', className: 'ofm_btn ghost', disabled: loading, onClick: () => void reload() }, t('nativePages.refresh'))),
        h('p', { className: 'ofm_note' }, t('nativePages.hint')),
        error ? h('p', { className: 'ofm_note', role: 'alert' }, error) : null,
        loading ? h('p', { className: 'ofm_note', role: 'status' }, t('nativePages.loading')) : null,
        !loading && !error && pages.length === 0 ? h('p', { className: 'ofm_note' }, t('nativePages.empty')) : null,
        h('div', { className: 'ofm_row', style: { flexWrap: 'wrap' } }, pages.map(page => h('button', { key: page.packageId + '/' + page.kind + '/' + page.id, type: 'button', className: 'ofm_btn ghost', onClick: () => void openPage(page), style: { maxWidth: '100%', whiteSpace: 'normal', overflowWrap: 'anywhere' } }, t('nativePages.open') + ' · ' + page.packageId + ' / ' + page.descriptor.title))),
        view ? h('div', null,
          h('div', { className: 'ofm_row' }, h('p', { className: 'ofm_note', role: 'status' }, connecting ? t('nativePages.connecting') : t('nativePages.connected')), h('button', { type: 'button', className: 'ofm_btn ghost', onClick: () => { drop(); setView(null); setConnecting(false); setSelected(null) } }, t('nativePages.close'))),
          h('iframe', { key: view.viewId, ref: frame, className: 'ofm_engineframe', title: view.packageId + ' / ' + view.id, sandbox: 'allow-scripts allow-forms', referrerPolicy: 'no-referrer', src: `${uiBase}/native/pages/assets/${view.resourceTicket}/${view.entry}` })) : null,
        expired ? h('p', { className: 'ofm_note', role: 'alert' }, t('nativePages.expired')) : null,
        expired && selected ? h('button', { type: 'button', className: 'ofm_btn ghost', onClick: () => void openPage(selected) }, t('nativePages.reopen')) : null)
    }

    function OptionalWorkbenchPanel({ t, summary, active = true, request = optionalWorkbenchRequest, uiBase = API }) {
      const [snapshot, setSnapshot] = useState(null)
      const [error, setError] = useState(null)
      const [loading, setLoading] = useState(true)
      const [busy, setBusy] = useState('')
      const [cancelling, setCancelling] = useState(false)
      const [plan, setPlan] = useState(null)
      const [removing, setRemoving] = useState(null)
      const [purgeData, setPurgeData] = useState(false)
      const alive = useRef(false)
      const pending = useRef(false)
      const running = useRef('')
      const revision = useRef(0)
      const changed = useRef(summary?.reload)
      changed.current = summary?.reload
      const status = snapshot?.status
      const readiness = snapshot?.readiness
      const versions = snapshot?.versions ?? []
      const ready = status?.ready === true && readiness?.state === 'READY'
      const state = ready ? 'ready' : 'idle'
      const working = busy !== '' || ['checking', 'downloading', 'verifying', 'installing', 'starting', 'rolling-back', 'stopping'].includes(status?.state)
      const cleanupRequired = status?.error === 'MAGPIE_STOP_UNCONFIRMED'
      const accept = value => {
        if (!value || !value.status || typeof value.status !== 'object' || !Array.isArray(value.versions) || !value.readiness || typeof value.readiness !== 'object') throw new Error('MAGPIE_RESPONSE_INVALID')
        setSnapshot(value)
      }
      const report = (cause, source = 'operation') => {
        const hostMissing = cause?.status === 404 || cause?.status === 405 || /\b40[45]\b|not found/i.test(String(cause?.message))
        setError({ key: hostMissing ? 'engine.hostMissing' : 'engine.requestFailed', detail: String(cause?.message ?? cause).slice(0, 240), source })
      }
      const failureHint = code => {
        if (code === 'MAGPIE_SIGNATURE_INVALID') return t('engine.signatureInvalid')
        if (code === 'MAGPIE_SIGNATURE_TRUST_MISSING') return t('engine.trustMissing')
        if (code === 'MAGPIE_POSIX_TOOLS_UNAVAILABLE') return t('engine.posixToolsUnavailable')
        if (code === 'MAGPIE_POSIX_PORT_OWNERSHIP') return t('engine.posixPortOwnership')
        if (code === 'MAGPIE_POSIX_PROFILE_UNSAFE') return t('engine.posixProfileUnsafe')
        if (code === 'MAGPIE_LAUNCHER_DIGEST_MISMATCH') return t('engine.launcherDigestMismatch')
        if (code === 'MAGPIE_STOP_UNCONFIRMED') return t('engine.stopUnconfirmed')
        return null
      }
      const reasonLabel = code => failureHint(code) ?? h('code', null, code)
      const reload = useCallback(async () => {
        if (!alive.current || pending.current) return
        pending.current = true
        const current = revision.current
        try {
          const value = await request('/engine/optional')
          if (alive.current && current === revision.current) { accept(value); setError(previous => previous?.source === 'status' ? null : previous) }
        } catch (cause) {
          if (alive.current && current === revision.current) { setSnapshot(null); report(cause, 'status') }
        } finally {
          pending.current = false
          if (alive.current) setLoading(false)
        }
      }, [request])
      useEffect(() => {
        alive.current = active
        if (active) { setLoading(true); void reload() }
        return () => { alive.current = false; revision.current++ }
      }, [active, reload])
      useEffect(() => {
        if (!active) return
        const timer = setInterval(() => { if (!document.hidden || working) void reload() }, working ? 1000 : 5000)
        return () => clearInterval(timer)
      }, [active, working, reload])
      const dispatch = async (action, input = {}) => {
        if (running.current) return
        running.current = action; revision.current++
        setBusy(action); setError(null)
        try {
          const value = await request(`/engine/optional/${action}`, input, 660_000)
          if (!alive.current) return
          revision.current++; accept(value)
          if (action === 'check') setPlan(value.plan ?? value.result)
          if (action === 'download' || action === 'retry') setPlan(null)
          if (action === 'remove') { setRemoving(null); setPurgeData(false) }
          changed.current?.()
        } catch (cause) { if (alive.current) report(cause) }
        finally {
          running.current = ''
          if (alive.current) { setBusy(''); void reload() }
        }
      }
      const cancelOperation = async () => {
        if (cancelling) return
        setCancelling(true)
        try { await request('/engine/optional/cancel', {}, 30_000) }
        catch (cause) { if (alive.current) report(cause) }
        finally { if (alive.current) { setCancelling(false); void reload() } }
      }
      const frame = useRef(null)
      const anchor = useRef(null)
      const panel = useRef(null)
      const closeButton = useRef(null)
      const [expanded, setExpanded] = useState(false)
      const syncTheme = () => {
        const root = anchor.current?.closest('.ofm_root') ?? document.documentElement
        const style = window.getComputedStyle(root)
        const variables = {}
        for (const token of ['label-primary', 'label-secondary', 'label-tertiary', 'label-on-accent', 'bg-layer-1', 'bg-layer-2',
          'bg-layer-3', 'border-l1', 'border-l2', 'state-business-primary', 'state-success-primary', 'state-error-primary', 'state-warning-primary']) {
          const name = `--dsw-alias-${token}`
          const value = style.getPropertyValue(name).trim()
          if (value) variables[name] = value
        }
        const themed = root.closest('[data-theme]')
          ?? document.querySelector('[data-theme]')
        const colorScheme = themed?.getAttribute('data-theme')
          ?? (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
        frame.current?.contentWindow?.postMessage({
          type: 'ofm:engine-theme', variables, fontFamily: style.fontFamily,
          colorScheme: colorScheme === 'dark' ? 'dark' : 'light', externalControls: true,
        }, window.location.origin)
      }
      useEffect(() => {
        if (state !== 'ready') return
        const observer = new MutationObserver(syncTheme)
        const root = anchor.current?.closest('.ofm_root') ?? document.documentElement
        for (let node = root; node; node = node.parentElement) {
          observer.observe(node, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] })
        }
        const media = window.matchMedia?.('(prefers-color-scheme: dark)')
        media?.addEventListener?.('change', syncTheme)
        return () => { observer.disconnect(); media?.removeEventListener?.('change', syncTheme) }
      }, [state, expanded])
      useEffect(() => {
        if (!expanded || !panel.current) return
        const host = panel.current
        const focused = document.activeElement
        // A modal dialog enters the browser's top layer without moving its DOM.
        // Moving the React content to a portal remounted the iframe and lost
        // every unsaved field inside it (#724).
        host.close()
        host.showModal()
        closeButton.current?.focus()
        return () => {
          host.close()
          host.show()
          if (focused?.isConnected) focused.focus?.()
        }
      }, [expanded])
      useEffect(() => {
        if (!expanded || state !== 'ready' || !frame.current) return
        const iframe = frame.current
        let doc = null
        const escape = event => {
          if (event.key !== 'Escape' || event.defaultPrevented) return
          // The iframe owns Escape while its own editor is modal.
          if ([...doc.querySelectorAll('dialog[open],[role="dialog"][aria-modal="true"]')].some(dialog => dialog.getClientRects().length)) return
          setExpanded(false)
        }
        const bind = () => {
          try {
            doc?.removeEventListener('keydown', escape)
            doc = iframe.contentDocument
            doc?.addEventListener('keydown', escape)
          } catch { /* cross-origin frames keep their own keyboard handling */ }
        }
        bind()
        iframe.addEventListener('load', bind)
        return () => { iframe.removeEventListener('load', bind); doc?.removeEventListener('keydown', escape) }
      }, [expanded, state])
      useEffect(() => {
        const changed = event => {
          if (event.origin !== window.location.origin || event.source !== frame.current?.contentWindow
            || event.data?.type !== 'ofm:engine-changed') return
          void request('/engine/refresh', {}, 30_000).then(() => changed.current?.()).catch(() => {})
        }
        window.addEventListener('message', changed)
        return () => window.removeEventListener('message', changed)
      }, [request])
      const refresh = async () => {
        try { await request('/engine/refresh', {}, 30_000); summary?.reload?.() }
        catch (cause) { setError({ key: 'engine.failed', detail: String(cause?.message ?? cause) }) }
      }
      const engineAction = action => frame.current?.contentWindow?.postMessage({
        type: 'ofm:engine-action', action,
      }, window.location.origin)
      const toolbar = h('header', { className: 'ofm_enginebar' },
          h('h2', null, t('engine.title')),
          h('div', { className: 'ofm_enginetools', role: 'group', 'aria-label': t('engine.title') },
            h('button', { ref: closeButton, type: 'button', className: 'ofm_engineicon',
              title: expanded ? t('engine.close') : t('engine.expand'),
              'aria-label': expanded ? t('engine.close') : t('engine.expand'),
              onClick: () => setExpanded(value => !value) }, h(WorkspaceIcon, { name: expanded ? 'close' : 'expand' })),
            state === 'ready' ? h('button', { type: 'button', className: 'ofm_engineicon',
              title: t('engine.refresh'), 'aria-label': t('engine.refresh'),
              onClick: () => { engineAction('refresh'); void refresh() } }, h(WorkspaceIcon, { name: 'refresh' })) : null,
            state === 'ready' ? h('button', { type: 'button', className: 'ofm_engineicon',
              title: t('engine.settings'), 'aria-label': t('engine.settings'),
              onClick: () => engineAction('settings') }, h(WorkspaceIcon, { name: 'settings' })) : null))
      const bytes = value => Number.isFinite(value) && value >= 0
        ? value >= 1024 * 1024 ? `${(value / 1024 / 1024).toFixed(1)} MiB` : value >= 1024 ? `${(value / 1024).toFixed(1)} KiB` : `${value} B` : '—'
      const official = 'https://github.com/yetone/magpie-releases'
      const validPlan = plan?.repository === official && /^[a-f0-9]{64}$/.test(plan?.planId ?? '') && typeof plan?.tag === 'string' && Number.isSafeInteger(plan?.asset?.size)
      const progress = status?.progress
      const fraction = Number.isFinite(progress?.fraction) ? Math.max(0, Math.min(1, progress.fraction)) : 0
      const controls = h('section', { className: 'ofm_panel ofm_optionalcontrols', 'aria-label': t('engine.optional') },
        h('div', { className: 'ofm_row ofm_optionalstatus', role: 'status', 'aria-label': t('engine.status') },
          h('strong', { className: busy === 'enable' || busy === 'rollback' ? 'ofm_enginestarting' : undefined }, busy === 'enable' || busy === 'rollback' ? t('engine.starting') : ready ? t('engine.ready') : readiness?.bytesReady ? t('engine.bytesOnly') : t('engine.notReady')),
          status?.state ? h('code', null, status.state) : null),
        h('p', { className: 'ofm_note' }, t('engine.optionalHint')),
        h('p', { className: 'ofm_note' }, t('engine.source'), ': ', h('a', { href: official, target: '_blank', rel: 'noopener noreferrer' }, official)),
        readiness?.reason ? h('p', { className: 'ofm_note ofm_optionalreason' }, reasonLabel(readiness.reason)) : null,
        readiness?.reason === 'MAGPIE_LAUNCHER_MISSING' ? h('p', { className: 'ofm_note' }, t('engine.launcherMissing')) : null,
        status?.error && status.error !== readiness?.reason ? h('p', { className: 'ofm_note' }, reasonLabel(status.error)) : null,
        h('div', { className: 'ofm_row' },
          h(Button, { kind: 'primary', disabled: working || !snapshot, busy: busy === 'check', onClick: () => void dispatch('check', { action: 'download' }) }, t('engine.check')),
          h(Button, { disabled: loading, onClick: () => void reload() }, t('engine.refreshStatus')),
          status?.enabled || cleanupRequired ? h(Button, { disabled: working, busy: busy === 'disable', onClick: () => void dispatch('disable') }, cleanupRequired ? t('engine.retryStop') : t('engine.disable')) : null,
          working ? h(Button, { disabled: cancelling, busy: cancelling, onClick: () => void cancelOperation() }, t('engine.cancelOperation')) : null),
        h('p', { className: 'ofm_note' }, t('engine.checkHint')),
        working && progress ? h('div', { className: 'ofm_optionalprogress', role: 'status' },
          h('label', null, t('engine.downloaded'), ': ', bytes(progress.downloaded), ' / ', bytes(progress.total), ` · ${Math.round(fraction * 100)}%`),
          h('progress', { max: 1, value: fraction, 'aria-label': t('engine.downloaded') })) : null,
        validPlan ? h('section', { className: 'ofm_panel', 'aria-label': t('engine.plan') },
          h('strong', null, t('engine.plan')),
          h('p', { className: 'ofm_note' }, t('engine.version'), ': ', plan.tag, ' · ', t('engine.platform'), ': ', plan.platform),
          h('p', { className: 'ofm_note' }, t('engine.size'), ': ', bytes(plan.asset.size + (plan.checksum?.size ?? 0) + (plan.signature?.size ?? 0))),
          h('p', { className: 'ofm_note' }, plan.asset.name),
          h('p', { className: 'ofm_note ofm_optionaldigest' }, 'SHA-256: ', plan.asset.sha256),
          h('p', { className: 'ofm_note' }, plan.checksum && plan.signature ? t('engine.signaturePresent') : t('engine.signatureMissing')),
          h('div', { className: 'ofm_row' },
            h(Button, { kind: 'primary', disabled: working, busy: busy === 'download' || busy === 'retry', onClick: () => void dispatch(status?.state === 'error' || status?.state === 'cancelled' ? 'retry' : 'download', { action: 'download', planId: plan.planId }) }, status?.state === 'error' || status?.state === 'cancelled' ? t('engine.retryDownload') : t('engine.confirmDownload')),
            h(Button, { disabled: working, onClick: () => setPlan(null) }, t('engine.dismissPlan')))) : null,
        h('h3', { className: 'ofm_optionalheading' }, t('engine.versions')),
        versions.length === 0 ? h('div', { className: 'ofm_engineempty' }, h('p', { className: 'ofm_note' }, t('engine.noVersions'))) : h('div', { className: 'ofm_optionalversions' }, versions.map(version => h('article', { className: 'ofm_panel', key: version.id, 'aria-label': version.version },
          h('div', { className: 'ofm_row' }, h('strong', null, version.version), version.id === status.active ? h(Pill, null, t('engine.active')) : null, version.id === status.previous ? h(Pill, null, t('engine.previous')) : null),
          h('p', { className: 'ofm_note' }, version.platform, version.size ? ' · ' + bytes(version.size) : ''),
          h('p', { className: 'ofm_note ofm_optionalreason' }, version.signature?.state === 'VERIFIED' ? t('engine.trustVerified') : reasonLabel(version.error ?? version.signature?.reason ?? version.readiness)),
          h('div', { className: 'ofm_row' },
            h(Button, { title: t('engine.start'), disabled: working || cleanupRequired || version.bytesReady !== true || version.signature?.state !== 'VERIFIED' || readiness?.reason === 'MAGPIE_LAUNCHER_MISSING' || (ready && version.id === status.active), busy: busy === 'enable', onClick: () => void dispatch('enable', { version: version.id }) }, t('engine.enable')),
            version.id === status.previous ? h(Button, { disabled: working || cleanupRequired || version.bytesReady !== true || version.signature?.state !== 'VERIFIED' || readiness?.reason === 'MAGPIE_LAUNCHER_MISSING', onClick: () => void dispatch('rollback', { version: version.id }) }, t('engine.rollback')) : null,
            h(Button, { disabled: working, onClick: () => { setRemoving(version.id); setPurgeData(false) } }, t('engine.remove'))),
          removing === version.id ? h('div', { className: 'ofm_callout', role: 'group', 'aria-label': t('engine.removeHint') },
            h('p', null, t('engine.removeHint')),
            h('label', { className: 'ofm_row' }, h('input', { type: 'checkbox', checked: purgeData, disabled: working, onChange: event => setPurgeData(event.target.checked) }), t('engine.purgeData')),
            h('div', { className: 'ofm_row' },
              h(Button, { disabled: working, busy: busy === 'remove', onClick: () => void dispatch('remove', { version: version.id, purgeData }) }, t('engine.confirmRemove')),
              h(Button, { disabled: working, onClick: () => setRemoving(null) }, t('engine.cancel')))) : null))))
      const localizedError = failureHint(error?.detail)
      const content = h(Fragment, null,
        toolbar,
        error ? h('div', { className: 'ofm_callout ofm_error', role: 'alert' },
          localizedError ?? (error.key === 'engine.hostMissing' ? t('engine.hostMissing') : error.key === 'engine.failed' ? t('engine.failed') : t('engine.requestFailed')),
          !localizedError && error.detail ? h('div', null, error.detail) : null) : null,
        h('div', { className: 'ofm_optionalbody' },
        loading && !snapshot ? h('p', { className: 'ofm_note', role: 'status' }, t('engine.loading')) : null,
        h('details', { className: 'ofm_optionalmanage', open: !ready || working || validPlan || Boolean(removing) }, h('summary', null, t('engine.optional')), controls),
        ready
          ? h('iframe', { ref: frame, className: 'ofm_engineframe', src: `${uiBase}/engine/ui/?mode=window&view=providers`, title: t('engine.title'),
            allow: 'clipboard-write', referrerPolicy: 'same-origin', onLoad: event => {
              syncTheme()
              const doc = event.currentTarget.contentDocument
              if (!doc || doc.getElementById('ofm-workspace-layout')) return
              const style = doc.createElement('style')
              style.id = 'ofm-workspace-layout'
              style.textContent = WORKSPACE_CSS
              doc.head.appendChild(style)
            } })
          : null))
      return h('div', { className: 'ofm_page ofm_engineworkspace', ref: anchor },
        h('dialog', { ref: panel, open: true,
          className: expanded ? 'ofm_enginepanel ofm_root ofm_engineoverlay' : 'ofm_enginepanel',
          role: expanded ? 'dialog' : 'region', 'aria-modal': expanded ? 'true' : undefined,
          'aria-label': t('engine.title'), 'data-ofm-effects': expanded ? 'off' : undefined,
          onCancel: event => { event.preventDefault(); setExpanded(false) } }, content))
    }

    function ModelWorkspace({ t, summary }) {
      return h(OptionalWorkbenchPanel, { t, summary })
    }

    function WorkspacePage({ t, summary, section, onSelect }) {
      const [visited, setVisited] = useState(() => new Set([section]))
      useEffect(() => {
        try { window.localStorage?.setItem('ofm.workspace.section', section) } catch { /* 当前页面仍可切换 */ }
      }, [section])
      const sections = [['tools', t('engine.tools')], ['accounts', t('sub.title')]]
      const select = next => { onSelect(next); setVisited(previous => new Set([...previous, next])) }
      return h('div', { className: 'ofm_page ofm_modelworkspace' },
        h('div', { className: 'ofm_workspacetabs', role: 'tablist', 'aria-label': t('engine.title'),
          onKeyDown: event => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
            event.preventDefault()
            const next = event.key === 'Home' ? 'tools' : event.key === 'End' ? 'accounts'
              : section === 'tools' ? 'accounts' : 'tools'
            select(next)
            event.currentTarget.querySelector(`#ofm-workspace-tab-${next}`)?.focus()
          } },
          sections.map(([id, label]) => h('button', { key: id, type: 'button',
            className: 'ofm_workspacetab', role: 'tab', id: `ofm-workspace-tab-${id}`,
            'aria-controls': `ofm-workspace-view-${id}`, 'aria-selected': section === id ? 'true' : 'false',
            tabIndex: section === id ? 0 : -1, onClick: () => select(id) }, label))),
        sections.filter(([id]) => visited.has(id)).map(([id]) => h('div', {
          key: id, className: 'ofm_workspaceview', hidden: section !== id, role: 'tabpanel',
          id: `ofm-workspace-view-${id}`, 'aria-labelledby': `ofm-workspace-tab-${id}`,
        }, id === 'tools' ? h(ModelWorkspace, { t, summary }) : h(SubscriptionsPage, { t, summary }))))
    }

