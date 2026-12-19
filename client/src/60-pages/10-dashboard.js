    const POOL_REPO_URL = 'https://github.com/Ebony-Vinyl/dsh-our-free-model'
    const FISH_PATH = 'M1 7c2.5-3.5 7-5 11-3.2L18.5 1v12L12 10.2C8 12 3.5 10.5 1 7zm16.4 0l5.1-3.4v6.8L17.4 7zM8.4 5.6a1 1 0 11-2 0 1 1 0 012 0z'

    /**
     * The aquarium itself: water level, waves, bubbles, three fish and a glass
     * frame. It is deliberately a *pure* visual — every page that shows one
     * decides what the level means (free lane: share of models reachable;
     * EAC lane: the co-paid pool's 24h pressure), because a tank whose meaning
     * changes with the caller is the only way to put the same object at the top
     * of two pages without either one lying about its numbers.
     */
    function Tank(props) {
      const { pct, level = 'ok', size, label } = props
      const filled = Number(pct) > 0
      const tankRef = useRef(null)
      const [visible, setVisible] = useState(true)
      useEffect(() => {
        if (!filled || typeof IntersectionObserver !== 'function' || !tankRef.current) return undefined
        const observer = new IntersectionObserver(entries => setVisible(entries.some(entry => entry.isIntersecting)))
        observer.observe(tankRef.current)
        return () => observer.disconnect()
      }, [filled])
      const fish = ['f1', 'f2', 'f3'].map(name => h('i', { className: `ofm_fish ${name}`, key: name },
        h('svg', { viewBox: '0 0 24 14' }, h('path', { d: FISH_PATH }))))
      const bubbles = ['b1', 'b2', 'b3', 'b4', 'b5'].map(name => h('i', { className: `ofm_bubble ${name}`, key: name }))
      if (pct === null || pct === undefined) return null
      return h('div', {
        className: `ofm_tank ${level}${size === 'xl' ? ' xl' : ''}`,
        ref: tankRef,
        'data-ofm-motion': filled && visible ? 'on' : 'off',
        role: 'img',
        'aria-label': label ?? `${pct}%`,
        style: { '--lvl': `${Math.max(0, Math.min(100, pct))}%` },
      },
        h('div', { className: 'ofm_tankwater' },
          h('div', { className: 'ofm_tankdeep' }, ...bubbles, ...fish),
          h('i', { className: 'ofm_wave w1' }),
          h('i', { className: 'ofm_wave w2' })),
        h('i', { className: 'ofm_tankrays' }),
        h('i', { className: 'ofm_tankshine' }),
        h('div', { className: 'ofm_tankglass' }))
    }

    /**
     * The co-paid pool snapshot, shared by the EAC page's tank and its detail
     * panel. One hook so the page and the panel never disagree: both read the
     * same 30-second poll. `pool === undefined` means "still loading", `null`
     * means "the host has no lane or the gateway is dark" — the caller decides
     * whether that is a muted line or nothing at all.
     */
    function usePool() {
      const [pool, setPool] = useState(undefined)
      const [poolError, setPoolError] = useState('')
      useEffect(() => {
        const controller = createPoolController({
          readPool: () => api('/pool', { timeout: 25_000 }),
          publish: snapshot => { setPool(snapshot.pool); setPoolError(snapshot.poolError) },
          setInterval, clearInterval,
        })
        controller.start()
        return () => controller.dispose()
      }, [])
      return { pool, poolError }
    }

    /** The pool's load verdict and the numbers behind it, from one snapshot. */
    function poolReading(pool) {
      const active = Number.isFinite(pool.active24h) ? pool.active24h : null
      const capacityKnown = Number.isFinite(pool.pool) && pool.pool > 0
      // Two readings, on purpose: the tank cannot hold more than full, but the
      // page must not round a pool running at 147% of its provisioned capacity
      // down to "100%" — that reads as "exactly at capacity", which is a
      // different, calmer sentence than what the gateway is saying.
      const rawPct = capacityKnown && active !== null ? Math.round(100 * active / pool.pool) : null
      const pct = rawPct === null ? null : Math.max(0, Math.min(100, rawPct))
      // A gateway build that predates the level verdict answers without one.
      // The plugin then applies the same default thresholds locally, so an
      // upgraded panel never reads a calm color off an unupgraded server —
      // and once the gateway does send its verdict, that one wins.
      const level = pool.level === 'over' || (pool.level === undefined && pool.inflight >= 80) ? 'over'
        : pool.level === 'busy' || (pool.level === undefined && pool.inflight >= 30) ? 'busy' : 'ok'
      return { active, capacityKnown, pct, rawPct, level }
    }

    /** The GitHub star every call to action on this page carries. */
    const STAR_GLYPH = 'M8 .25a.75.75 0 01.673.418l1.882 3.815 4.21.612a.75.75 0 01.416 1.279l-3.046 2.97.719 4.192a.75.75 0 01-1.088.791L8 12.347l-3.766 1.98a.75.75 0 01-1.088-.79l.72-4.194L.818 6.374a.75.75 0 01.416-1.28l4.21-.611L7.327.668A.75.75 0 018 .25z'

    /** The repository every page's star button points at, opened in a new tab. */
    function StarButton(props) {
      const { t, repo = POOL_REPO_URL } = props
      const label = t('star.cta')
      return h('a', {
        className: 'ofm_starbtn',
        href: `https://github.com/${repo.replace(/^https?:\/\/github\.com\//, '')}`,
        target: '_blank',
        rel: 'noreferrer noopener',
        title: `${t('star.title')} · ${repo}`,
      }, h('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' },
        h('path', { d: STAR_GLYPH })),
        label)
    }
    /** Where the pool's capacity number comes from, in one sentence. */
    function capacityText(pool, t) {
      if (pool.poolSource === 'formula') return t('pool.formula').replace('{stars}', String(pool.stars ?? '—'))
      if (pool.poolSource === 'configured') return t('pool.configured')
      return t('pool.capacityUnknown')
    }

    // ── EAC 渠道授权（GitHub 登录 + Star） ────────────────────────────────────
    // 闸门在服务器：网关拒绝没有用户令牌的对话，而这个面板是取得令牌的唯一入口。
    // 三种状态如实呈现——未登录 / 已登录但未 star / 已授权——并且登录全程无需
    // 复制粘贴：后端把授权页交给系统浏览器，前端轮询网关领取令牌。令牌本身从不
    // 到达浏览器，这里只显示登录名与判定结果。
    //
    // 登录流（发起、轮询、busy/notice）住在 SettingsPage 级的 hook 里：页头的
    // 未授权按钮、上锁模型卡的「去授权」和这个面板必须共享同一个进行中的会话，
    // 各挂一份轮询会互相抢令牌的领取权。
    const EAC_LOGIN_TTL = 10 * 60_000
    const EAC_LOGIN_KEY = `ofm.eac.pending:${API}`
    function rememberEacLogin(pending) {
      try {
        if (pending === null) sessionStorage.removeItem(EAC_LOGIN_KEY)
        else sessionStorage.setItem(EAC_LOGIN_KEY, JSON.stringify(pending))
      } catch { /* restricted browser storage: this mounted page can still log in */ }
    }
    function restoreEacLogin() {
      try {
        const value = JSON.parse(sessionStorage.getItem(EAC_LOGIN_KEY))
        if (value !== null && /^[A-Za-z0-9_-]{16,64}$/.test(value.link)
          && typeof value.url === 'string' && /^https?:\/\//.test(value.url)
          && Number.isFinite(value.startedAt) && value.startedAt <= Date.now()
          && Date.now() - value.startedAt < EAC_LOGIN_TTL) return value
      } catch { /* absent or malformed */ }
      rememberEacLogin(null)
      return null
    }
    function eacDiscoveryAccessStatus(auth, now = Date.now()) {
      if (auth?.verificationFailure === 'gateway-unreachable' || auth?.network?.gateway === 'unreachable') return 'unreachable'
      if (!auth || auth.unverified || auth.verificationFailure != null) return 'unverified'
      if (auth.available === false || auth.mode === null || auth.mode === 'direct') return 'noLane'
      if (auth.reason === 'unstarred') return 'needStar'
      if (auth.authorized === false && (!auth.local || auth.reason)) return 'loginRequired'
      if (auth.starred === false && (auth.local || auth.authorized === true)) return 'needStar'
      if (auth.authorized === false) return 'loginRequired'
      const age = now - auth.checkedAt
      if (auth.available === true && auth.mode === 'worker' && auth.authorized === true && auth.starred === true
          && Number.isFinite(auth.checkedAt) && age >= 0 && age <= 30_000) return 'verified'
      return 'unverified'
    }
    function eacFailureText(error, t) {
      const reason = String(error?.error ?? error?.message ?? error ?? '')
      const code = error?.code ?? ''
      const key = ({
        EAC_GATEWAY_UNREACHABLE: t('eac.network.unreachable'), EAC_GATEWAY_TIMEOUT: t('eac.network.unreachable'),
        EAC_EGRESS_DISABLED: t('eac.network.disabled'), EAC_EGRESS_UNRESPONSIVE: t('eac.network.egressFailed'),
        EAC_EGRESS_AUTH_REQUIRED: t('eac.network.egressAuth'), EAC_EGRESS_INACTIVE: t('eac.network.egressInactive'),
        EAC_EGRESS_INVALID: t('eac.network.egressInvalid'),
        EAC_BINDING_UNCONFIRMED: t('eac.bindingUnavailable'), EAC_AUTH_EXPIRED: t('eac.sessionExpired'),
        EAC_AUTH_REQUIRED: t('eac.network.authRequired'), EAC_GATEWAY_FORBIDDEN: t('eac.network.forbidden'),
        EAC_AUTH_PERSIST_FAILED: t('eac.saveFailed'), EAC_LANE_UNAVAILABLE: t('eac.noLane'),
        EAC_BAD_LINK: t('eac.sessionExpired'), EAC_GATEWAY_INVALID_RESPONSE: t('eac.network.invalid'),
      })[code] ?? ({
        unreachable: t('eac.network.unreachable'), timeout: t('eac.network.unreachable'), 'binding-unavailable': t('eac.bindingUnavailable'),
        'egress-disabled': t('eac.network.disabled'), 'egress-unresponsive': t('eac.network.egressFailed'),
        'egress-auth-required': t('eac.network.egressAuth'), 'egress-inactive': t('eac.network.egressInactive'),
        'egress-invalid': t('eac.network.egressInvalid'),
        expired: t('eac.sessionExpired'), 'bad-link': t('eac.sessionExpired'), 'no-lane': t('eac.noLane'),
        'not-writable': t('eac.saveFailed'), malformed: t('eac.network.invalid'),
        'gateway-http-401': t('eac.network.authRequired'), 'gateway-http-403': t('eac.network.forbidden'),
      })[reason]
      if (key) return key
      const status = Number.isInteger(error?.gatewayStatus) ? error.gatewayStatus : /^gateway-http-\d{3}$/.test(reason) ? Number(reason.slice(-3)) : null
      return status === null ? t('eac.network.unreachable') : t('eac.network.http').replace('{status}', String(status))
    }
    function useEacLogin({ t, summary, onAuth }) {
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState('')
      const [pending, setPending] = useState(restoreEacLogin)
      const [copied, setCopied] = useState(false)
      const [diagnostics, setDiagnostics] = useState(null)
      const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)
      const [diagnosticsBusy, setDiagnosticsBusy] = useState(false)
      const [diagnosticsError, setDiagnosticsError] = useState('')
      const starting = useRef(false)
      const cancelling = useRef(false)
      const attempt = useRef(0)
      const pendingRef = useRef(pending)
      pendingRef.current = pending
      const updatePending = value => {
        pendingRef.current = value
        rememberEacLogin(value)
        setPending(value)
      }
      const statusCheck = useRef(null)
      const refresh = useCallback(() => statusCheck.current?.refresh(), [])
      useEffect(() => {
        let timer, flight, controller
        const cancel = () => {
          clearTimeout(timer)
          controller?.abort()
          flight = null
        }
        const check = async signal => {
          let data
          try { data = await api('/eac/status', { timeout: 20_000, signal }) }
          catch { /* Keep the last confirmed identity for the account badge. */ }
          if (signal.aborted) return
          if (typeof data?.authorized === 'boolean' && !data.unverified) {
            onAuth(data)
            // The initial summary may have preceded this fresh verdict.
            if (freshEacCatalog(data)) void latest.current?.reload?.()
          }
          else onAuth(previous => ({
            ...data, ...previous, authorized: previous?.authorized, unverified: true,
            ...(data?.unverified === true ? {
              verificationFailure: data.verificationFailure,
              regionUnavailable: data.regionUnavailable === true,
              network: data.network,
            } : {}),
          }))
          // Keep ten seconds of headroom within the server's 30s Star verdict.
          const delay = eacDiscoveryAccessStatus(data) === 'verified'
            ? Math.max(1000, data.checkedAt + 20_000 - Date.now()) : 60_000
          if (!document.hidden) timer = setTimeout(resume, delay)
          flight = null
          return data ?? { unverified: true, verificationFailure: 'gateway-unreachable' }
        }
        const request = () => {
          if (flight) return flight
          clearTimeout(timer)
          controller = new AbortController()
          flight = check(controller.signal)
          return flight
        }
        const resume = () => {
          clearTimeout(timer)
          if (!document.hidden) return request()
        }
        statusCheck.current = { refresh: request, cancel }
        document.addEventListener?.('visibilitychange', resume)
        void resume()
        return () => {
          document.removeEventListener?.('visibilitychange', resume)
          statusCheck.current = null
          cancel()
        }
      }, [onAuth])
      const latest = useRef(summary)
      latest.current = summary
      const latestT = useRef(t)
      latestT.current = t

      const openDiagnostics = async () => {
        setDiagnosticsOpen(true)
        if (diagnosticsBusy) return
        setDiagnosticsBusy(true); setDiagnosticsError('')
        try { setDiagnostics(await api('/eac/diagnostics', { timeout: 22_000 })) }
        catch (error) { setDiagnosticsError(eacFailureText(error, latestT.current)) }
        finally { setDiagnosticsBusy(false) }
      }

      const loginSaved = result => {
        if (!statusCheck.current) return
        statusCheck.current.cancel()
        onAuth({ available: true, authorized: true, local: true, login: result.login ?? '' })
        void refresh()
        latest.current?.reload?.()
      }

      // Schedule only after completion: slow gateway responses must not create
      // overlapping collectors. The link survives settings-page remounts.
      useEffect(() => {
        if (pending === null) return undefined
        let alive = true
        let timer
        const poll = async () => {
          const t = latestT.current
          if (!alive || cancelling.current) return
          if (Date.now() - pending.startedAt >= EAC_LOGIN_TTL) {
            updatePending(null); setNotice(t('eac.expired')); return
          }
          try {
            const result = await api(`/eac/login/poll?link=${encodeURIComponent(pending.link)}`, { timeout: 22_000 })
            if (!alive || cancelling.current || pendingRef.current?.link !== pending.link) return
            if (result.status === 'ok') {
              updatePending(null)
              setNotice(t('eac.done').replace('{login}', result.login ?? ''))
              loginSaved(result)
              return
            }
            if (result.status === 'expired') {
              updatePending(null); setNotice(t('eac.sessionExpired')); return
            }
            if (result.status === 'unstarred') setNotice(t('eac.needStar').replace('{login}', result.login ?? ''))
            else setNotice('')
          } catch (error) {
            if (!alive || cancelling.current || pendingRef.current?.link !== pending.link) return
            if (error?.message === 'cancelled' || error?.code === 'EAC_LOGIN_CANCELLED') { updatePending(null); setNotice(''); return }
            if (['EAC_AUTH_EXPIRED', 'EAC_BAD_LINK', 'EAC_AUTH_REQUIRED'].includes(error?.code)) {
              updatePending(null); setNotice(eacFailureText(error, t)); return
            }
            setNotice(error?.code === 'EAC_AUTH_PERSIST_FAILED' || error?.message === 'not-writable'
              ? t('eac.saveFailed') : t('eac.pollFailed').replace('{reason}', eacFailureText(error, t)))
          }
          if (alive && pendingRef.current?.link === pending.link) timer = setTimeout(poll, 2500)
        }
        timer = setTimeout(poll, 2500)
        return () => { alive = false; clearTimeout(timer) }
      }, [pending, refresh])

      const cancel = async () => {
        const currentPending = pendingRef.current
        if (currentPending === null || cancelling.current) return
        cancelling.current = true
        attempt.current++; setBusy(true)
        try {
          const result = await post(`/eac/login/cancel?link=${encodeURIComponent(currentPending.link)}`)
          if (result.ok !== true && result.status !== 'ok') throw new Error('cancellation unconfirmed')
          updatePending(null)
          if (result.status === 'ok') {
            setNotice(latestT.current('eac.done').replace('{login}', result.login ?? ''))
            loginSaved(result)
          } else setNotice('')
        } catch {
          const t = latestT.current
          setNotice(t('eac.cancelFailed'))
          // A failed cancellation must retain the link and restart the serial
          // loop. The Host may already have saved it or accepted cancellation.
          updatePending({ ...currentPending })
        } finally { cancelling.current = false; setBusy(false) }
      }
      const login = async () => {
        if (starting.current || cancelling.current || pendingRef.current !== null) return
        starting.current = true
        const current = ++attempt.current
        setBusy(true); setNotice('')
        try {
          const started = await post('/eac/login/start', undefined, 30_000)
          if (current !== attempt.current) return
          if (started?.error !== undefined) { setNotice(eacFailureText(started, t)); return }
          updatePending({ link: started.link, url: started.url, startedAt: Date.now() })
          if (started.opened !== true) setNotice(t('eac.openManually'))
        } catch (error) {
          if (current === attempt.current) setNotice(t('eac.startFailed').replace('{reason}', eacFailureText(error, t)))
        } finally { starting.current = false; setBusy(false) }
      }
      const logout = async () => {
        attempt.current++; updatePending(null); setBusy(true)
        statusCheck.current?.cancel()
        try {
          const result = await post('/eac/logout')
          if (result.ok !== true) throw new Error('logout unconfirmed')
          if (!statusCheck.current) return
          statusCheck.current.cancel()
          onAuth({ available: true, authorized: false, local: false, login: '' })
          latest.current?.reload?.()
        } catch (error) { setNotice(eacFailureText(error, t)) } finally { setBusy(false); void refresh() }
      }
      return { busy, notice, pending, copied, setCopied, refresh, login, logout, cancel,
        diagnostics, diagnosticsOpen, diagnosticsBusy, diagnosticsError, openDiagnostics }
    }

    function EacNetworkDiagnostics({ t, auth, eacLogin, settings }) {
      const { diagnostics, diagnosticsOpen, diagnosticsBusy, diagnosticsError, openDiagnostics } = eacLogin
      const gateway = diagnostics?.gateway ?? auth?.network?.gateway ?? (auth?.available === false ? 'unconfigured'
        : auth?.unverified === true ? auth?.verificationFailure === 'gateway-unreachable' ? 'unreachable' : 'unknown'
          : auth?.checkedAt > 0 ? 'reachable' : 'unknown')
      const egress = diagnostics?.egress ?? auth?.network?.egress ?? (settings?.egress ? {
        enabled: settings.egress.enabled === true, active: settings.egress.active === true,
        mode: settings.egress.mode, lastError: settings.egress.error ? 'EAC_EGRESS_UNRESPONSIVE' : '',
      } : null)
      const egressMessage = ({
        EAC_EGRESS_UNRESPONSIVE: t('eac.network.egressFailed'), EAC_EGRESS_AUTH_REQUIRED: t('eac.network.egressAuth'),
        EAC_EGRESS_INACTIVE: t('eac.network.egressInactive'), EAC_EGRESS_INVALID: t('eac.network.egressInvalid'),
      })[egress?.code ?? egress?.lastError] ?? ''
      const failed = Boolean(egressMessage || egress?.lastError)
      const gatewayText = ({ reachable: t('eac.network.reachable'), unreachable: t('eac.pillUnreachable'), unconfigured: t('eac.network.unconfigured') })[gateway] ?? t('eac.network.unknown')
      return h('div', { id: 'ofm-eac-diagnostics', className: 'ofm_eacdiag', 'aria-label': t('eac.network.title') },
        h('div', { className: 'ofm_row' },
          h('b', null, t('eac.network.title')),
          h(Pill, { tone: gateway === 'reachable' ? 'ok' : 'warn' }, gatewayText),
          h(Button, { kind: 'ghost', disabled: diagnosticsBusy, onClick: openDiagnostics }, diagnosticsBusy ? t('loading') : t('eac.network.open'))),
        diagnosticsOpen ? h('div', { className: 'ofm_eacdiagbody', role: 'status', 'aria-live': 'polite' },
          h('dl', { className: 'ofm_eacdiagreadings' },
            h('dt', null, t('eac.network.gateway')), h('dd', null, gatewayText),
            h('dt', null, t('eac.network.egress')), h('dd', null, egress === null ? t('eac.network.unknown')
              : egressMessage ? egressMessage : failed ? t('eac.network.egressFailedLabel') : egress.active ? t('eac.network.enabled') : t('eac.network.disabledLabel')),
            h('dt', null, t('eac.network.mode')), h('dd', null, egress?.mode === 'client' ? t('eac.network.mode.client') : egress?.mode === 'subscription' ? t('eac.network.mode.subscription') : t('eac.network.mode.system')),
            h('dt', null, t('eac.network.source')), h('dd', null, egress?.source === 'custom' ? t('eac.network.source.custom')
              : egress?.source === 'environment' ? t('eac.network.source.environment')
              : egress?.source === 'system' ? t('eac.network.source.system')
              : egress?.source === 'direct' ? t('eac.network.source.direct') : t('eac.network.unknown')),
            h('dt', null, t('eac.network.lastError')), h('dd', null, failed ? t('eac.network.egressFailedLabel') : t('eac.network.noError'))),
          h('p', { className: 'ofm_note' }, t('eac.network.region')),
          h('p', { className: 'ofm_note' }, t('eac.network.proxyHelp')),
          diagnosticsError ? h('p', { className: 'ofm_note', role: 'alert' }, diagnosticsError) : null,
          h('div', { className: 'ofm_row' },
            h(Button, { kind: 'ghost', disabled: diagnosticsBusy, onClick: openDiagnostics }, t('eac.network.retry')),
            h(Button, { kind: 'ghost', disabled: eacLogin.busy || auth?.available === false, onClick: eacLogin.pending ? eacLogin.refresh : eacLogin.login }, eacLogin.pending ? t('eac.recheck') : t('eac.login')))) : null)
    }

    function eacStatusBadges(auth, t) {
      if (auth === undefined) return h(Pill, null, t('loading'))
      return h(Fragment, null,
        typeof auth.authorized === 'boolean'
          ? h(Pill, { strong: true, tone: auth.authorized ? 'ok' : 'warn' }, auth.authorized ? t('eac.pillOk') : t('eac.pillLocked'))
          : null,
        h(Pill, { tone: !auth.unverified && auth.starred === true ? 'ok' : 'warn' },
          auth.unverified || typeof auth.starred !== 'boolean' ? t('eac.starUnknown') : auth.starred ? t('eac.starred') : t('eac.notStarred')),
        auth.unverified === true ? h(Pill, { tone: 'warn' }, auth.verificationFailure === 'gateway-unreachable'
          ? t('eac.pillUnreachable') : t('eac.pillUnverified')) : null)
    }

    function EacAuth(props) {
      const { t, auth, eacLogin, settings } = props
      const { busy, notice, pending, copied, setCopied, refresh, login, logout, cancel } = eacLogin
      const bodyAckKey = `ofm.eac.body-ack:v1:${API}`
      const [bodyAcknowledged, setBodyAcknowledged] = useState(() => {
        try { return Number(localStorage.getItem(bodyAckKey)) > 0 } catch { return false }
      })
      const [bodyAckFailed, setBodyAckFailed] = useState(false)
      const acknowledgeBody = () => {
        try {
          localStorage.setItem(bodyAckKey, String(Date.now()))
          setBodyAcknowledged(true); setBodyAckFailed(false)
        } catch { setBodyAckFailed(true) }
      }

      if (auth === undefined) return h('p', { className: 'ofm_note' }, t('loading'))
      if (auth.available === false && !auth.unverified) return h(Fragment, null,
        h('p', { className: 'ofm_note' }, t('eac.noLane')), h(EacNetworkDiagnostics, { t, auth, eacLogin, settings }))
      const repo = auth.repo !== undefined && auth.repo !== '' ? auth.repo : 'Ebony-Vinyl/dsh-our-free-model'
      return h(Fragment, null,
        h('div', { className: 'ofm_row' },
          eacStatusBadges(auth, t),
          auth.required === true ? h(Pill, { tone: 'err' }, t('eac.pillRequired')) : h(Pill, null, auth.required === false ? t('eac.pillCompat') : t('eac.pillUnknown'))),
        h('p', { className: 'ofm_note' }, t('eac.intro').replace('{repo}', repo)),
        h('div', { className: 'ofm_callout' },
          h('p', { className: 'ofm_note' }, t('eac.requestBodyNotice')),
          bodyAcknowledged
            ? h('p', { className: 'ofm_note', role: 'status' }, t('eac.requestBodyRecorded'))
            : h(Button, { kind: 'ghost', onClick: acknowledgeBody }, t('eac.requestBodyAck')),
          bodyAckFailed ? h('p', { className: 'ofm_note', role: 'alert' }, t('eac.requestBodySaveFailed')) : null),
        auth.authorized === true
          ? h('div', { className: 'ofm_row' },
            h('span', { className: 'ofm_note' }, t('eac.loggedIn').replace('{login}', auth.login !== '' && auth.login !== undefined ? auth.login : '—').replace('{when}', ago(auth.lastCheck, t.locale))),
            h(Button, { disabled: busy, onClick: refresh }, t('eac.recheck')),
            h(Button, { disabled: busy, onClick: logout }, t('eac.logout')))
          : h('div', { className: 'ofm_row' },
            auth.unverified ? h(Button, { disabled: busy, onClick: refresh }, t('eac.recheck')) : null,
            auth.available === true ? h(Button, { kind: 'primary', disabled: busy || pending !== null, onClick: login }, busy ? t('eac.starting') : t('eac.login')) : null,
            h(StarButton, { t, repo })),
        pending !== null
          ? h('div', { className: 'ofm_callout' },
            h('div', null,
              h('div', null, t('eac.waiting')),
              h(Button, { kind: 'ghost', disabled: busy, onClick: cancel }, t('eac.cancel')),
              h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 6 } },
                h('a', { href: pending.url, target: '_blank', rel: 'noreferrer noopener', className: 'ofm_mono', style: { padding: '4px 8px', flex: 1, minWidth: 0, overflowWrap: 'anywhere' } }, `${t('eac.error.openCurrent')}: ${pending.url}`),
                h(Button, { kind: 'ghost', onClick: () => copy(pending.url, ok => { if (ok) { setCopied(true); setTimeout(() => setCopied(false), 1600) } }) }, copied ? t('eac.copied') : t('eac.copy')))))
          : null,
        notice !== '' ? h('p', { className: 'ofm_note', role: 'status', 'aria-live': 'polite' }, notice) : null,
        h(EacNetworkDiagnostics, { t, auth, eacLogin, settings }))
    }

    function Dashboard(props) {
      const { stats, t } = props
      const days = useMemo(() => [...stats.days].sort((a, b) => a.day.localeCompare(b.day)), [stats.days])
      const recent = [...(stats.samples ?? [])].slice(-40)
      // 「最近一回合」跟着一个轻量轮询走（#26）：看板其余部分仍是页面加载时的
      // 快照，这一行单独刷新，让「刚发完一条消息」的用户不用整页重载就能看到
      // 这一回合的 token 去向。聊天窗属于宿主内核，插件无法在对话流里注入，
      // 这是插件表面能做到的最接近实时的位置。
      const [fresh, setFresh] = useState(null)
      useEffect(() => {
        let alive = true
        const timer = setInterval(() => api('/stats').then(data => { if (alive) setFresh(data) }).catch(() => {}), 60_000)
        return () => { alive = false; clearInterval(timer) }
      }, [])
      // The host already dropped the windows it could not measure and took out of
      // the numerator the tokens it never streamed. Averaging per-call rates
      // instead let one 1 ms window publish 63 000 tok/s and carry the whole card
      // to 2 493.
      const streamed = recent.filter(sample => sample.decodeMs > 0 && sample.tps !== null)
      const streamMs = streamed.reduce((sum, sample) => sum + sample.decodeMs, 0)
      const weightedTps = streamMs > 0
        ? streamed.reduce((sum, sample) => sum + (sample.decodeTokens ?? 0), 0) / (streamMs / 1000)
        : null
      const latencies = recent.filter(sample => sample.ttftMs !== null && sample.ttftMs !== undefined)
      const models = stats.models ?? []
      const [mode, setMode] = useState('tokens')
      const [metric, setMetric] = useState('total')

      const cumulative = useMemo(() => {
        let tokenRun = 0
        let requestRun = 0
        return days.map(row => {
          tokenRun += row.total
          requestRun += row.models.reduce((sum, m) => sum + m.calls, 0)
          return { ...row, total: mode === 'requests' ? requestRun : tokenRun }
        })
      }, [days, mode])

      const active = metric === 'total' ? undefined : models.find(m => m.model === metric)
      const color = metric === 'total'
        ? 'var(--dsw-alias-state-business-primary)'
        : SEASON[Math.max(0, models.findIndex(m => m.model === metric)) % SEASON.length]

      const headline = h('div', { className: 'ofm_stats' },
        stat(kilo(stats.grand.input + stats.grand.output), t('curve.tokens')),
        stat(kilo(stats.grand.output), t('stat.output')),
        stat(kilo(stats.grand.reasoning), t('stat.reasoning')),
        stat(String(stats.requests ?? 0), t('speed.calls')),
        stat(String(stats.requestFailures ?? stats.grand.failed ?? 0), t('speed.failed')),
        stat(String(stats.turns ?? stats.grand.turns ?? 0), t('speed.turns')),
        stat(String(stats.failedTurns ?? stats.grand.failedTurns ?? 0), t('speed.turnFailed')),
        stat(String(stats.recoveredTurns ?? stats.grand.recoveredTurns ?? 0), t('speed.recovered')))

      const heatmap = h(Panel, { title: t('heat.title') }, h(Heatmap, { days, t }))

      const legend = h('div', { className: 'ofm_chips' },
        chip(t('curve.total'), metric === 'total', SEASON[0], () => setMetric('total')),
        models.map((m, index) => chip(m.name, metric === m.model, SEASON[index % SEASON.length], () => setMetric(m.model))))

      const curve = h(Panel, { title: t('curve.title') },
        h('div', { className: 'ofm_row' },
          h('div', { className: 'ofm_seg' },
            segButton(t('curve.tokens'), mode === 'tokens', () => setMode('tokens')),
            segButton(t('curve.requests'), mode === 'requests', () => setMode('requests'))),
          legend),
        h(TrendChart, { series: cumulative, mode, metric, color }),
        active === undefined ? null : h('p', { className: 'ofm_note' },
          active.name, ' · ', String(active.calls), ' ', t('speed.calls'),
          active.tps === null || active.tps === undefined ? null : ' · ',
          active.tps === null || active.tps === undefined ? null : `${active.tps} ${t('unit.tokPerSec')}`))

      // 最近一回合（#26）：取最新一条调用样本，输入/输出 token、首帧、速度，
      // 失败的调用也如实标出。数据源优先用轮询到的新快照，退回页面加载时的。
      const lastSample = (fresh?.samples ?? stats.samples ?? []).slice(-1)[0] ?? null
      const nameOfModel = id => models.find(m => m.model === id)?.name ?? id
      const agoOf = at => {
        const seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
        if (seconds < 60) return t('last.justNow')
        if (seconds < 3600) return t('last.minAgo').replace('{n}', String(Math.floor(seconds / 60)))
        if (seconds < 86400) return t('last.hourAgo').replace('{n}', String(Math.floor(seconds / 3600)))
        return t('last.dayAgo').replace('{n}', String(Math.floor(seconds / 86400)))
      }
      const originOf = value => ({ chat: t('last.originChat'), harness: t('last.originHarness'), forward: t('last.originForward'), bench: t('last.originBench') })[value] ?? String(value ?? '')
      const lastTurnStrip = lastSample === null ? null : h('div',
        { className: 'ofm_row', style: { flexWrap: 'wrap', gap: 14, alignItems: 'baseline', paddingBottom: 10, marginBottom: 12, borderBottom: '1px solid var(--dsw-alias-border-l1)' } },
        h('b', { style: { fontSize: 13 } }, t('last.title')),
        h('b', { style: { fontSize: 13 } }, nameOfModel(lastSample.model)),
        h('span', { className: 'ofm_note' },
          `${originOf(lastSample.origin)} · ${t('last.input')} ${kilo(lastSample.input)} · ${t('col.output')} ${kilo(lastSample.output)} tok`
          + (lastSample.ttftMs != null ? ` · ${t('speed.ttft')} ${Math.round(lastSample.ttftMs)} ${t('unit.ms')}` : '')
          + (lastSample.tps != null ? ` · ${t('speed.tps')} ${Math.round(lastSample.tps)} ${t('unit.tokPerSec')}` : '')
          + (lastSample.ok === false ? ` · ${t('speed.failed')}` : '')),
        h('span', { className: 'ofm_note', style: { marginLeft: 'auto' } }, agoOf(lastSample.at)))

      const speed = h(Panel, { title: t('speed.title'), hint: recent.length + ' ' + t('speed.calls') },
        recent.length === 0
          ? h('p', { className: 'ofm_note' }, t('speed.none'))
          : h(Fragment, null,
            lastTurnStrip,
            h('div', { className: 'ofm_row', style: { gap: 24 } },
              sparkCell(t('speed.tps'), streamed.map(s => s.tps), SEASON[0], value => Math.round(value) + ' ' + t('unit.tokPerSec'), t, weightedTps),
              sparkCell(t('speed.ttft'), latencies.map(s => s.ttftMs), SEASON[2], value => Math.round(value) + ' ' + t('unit.ms'), t),
              sparkCell(t('stat.output'), recent.map(s => s.output), SEASON[1], value => kilo(value) + ' tok', t)),
            h('p', { className: 'ofm_note' }, t('speed.note')
              .replace('{n}', String(streamed.length))
              .replace('{total}', String(recent.length)))))

      const table = models.length === 0 ? null : h(Panel, { title: t('speed.model') },
        h('div', { className: 'ofm_tablewrap' }, h('table', { className: 'ofm_table' },
          h('thead', null, h('tr', null,
            h('th', null, t('speed.model')),
            num(t('speed.calls')), num(t('speed.turns')), num(t('speed.recovered')),
            num(t('speed.tps')), num(t('speed.ttft')), num(t('col.reason')),
            num(t('col.output')), num(t('speed.failed')), num(t('speed.turnFailed')))),
          h('tbody', null, [...models].sort((a, b) => b.output - a.output).map(m => h('tr', { key: m.model },
            h('td', { title: m.model }, m.name),
            numTd(m.calls),
            numTd(m.turns),
            numTd(m.recoveredTurns === 0 ? '—' : m.recoveredTurns),
            numTd(m.tps),
            numTd(m.avgTtftMs === null || m.avgTtftMs === undefined ? null : Math.round(m.avgTtftMs)),
            numTd(kilo(m.reasoning)),
            numTd(kilo(m.output)),
            numTd(m.failed === 0 ? '—' : m.failed),
            numTd(m.failedTurns === 0 ? '—' : m.failedTurns)))))))

      const historyNote = stats.logicalEstimated || stats.requestFailuresEstimated
        ? h('p', { className: 'ofm_note' }, t('speed.estimated'))
        : null
      return h(Fragment, null, headline, h('p', { className: 'ofm_note' }, t('speed.scope')), historyNote,
        h('div', { className: 'ofm_two' }, heatmap, curve), speed, table)
    }

