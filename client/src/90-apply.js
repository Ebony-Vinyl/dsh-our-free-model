    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, { zh: DICT.zh, en: DICT.en, ru: DICT.ru }), 'our-free-model: dictionaries')

      ctx.effect(() => {
        const style = document.createElement('style')
        style.setAttribute('data-plugin', 'dsh-our-free-model')
        style.textContent = CSS
        document.head.appendChild(style)
        return () => style.remove()
      }, 'our-free-model: styles')

      ctx.effect(() => installClientInteractions(), 'our-free-model: interactions')

      // ── push subscription ───────────────────────────────────────────────────
      // One EventSource for the whole app surface: new announcements become
      // toasts (and OS notifications when opted in), urgent ones open a modal,
      // update availability and completed upgrades broadcast onto window so
      // whichever panel is mounted can refresh itself. EventSource reconnects
      // by itself; the hot reload closes every stream server-side, so a swap
      // simply shows up as a fresh `hello` a second later.
      let updatePromptSeen = ''
      let updatePromptRetryTimer
      function clearUpdatePromptRetry() {
        if (updatePromptRetryTimer !== undefined) {
          clearTimeout(updatePromptRetryTimer)
          updatePromptRetryTimer = undefined
        }
      }
      function scheduleUpdatePromptRetry(status) {
        clearUpdatePromptRetry()
        if (status === null || typeof status !== 'object' || status.managed === true || status.available !== true) return
        const until = Number(status.prompt?.snoozedUntil ?? 0)
        if (!Number.isFinite(until) || until <= Date.now()) return
        updatePromptRetryTimer = setTimeout(() => {
          updatePromptRetryTimer = undefined
          void retryUpdatePrompt()
        }, Math.min(until - Date.now() + 250, 0x7fffffff))
        updatePromptRetryTimer.unref?.()
      }
      async function retryUpdatePrompt() {
        try {
          const status = await api('/update/status')
          if (!updatePromptDue(status)) { scheduleUpdatePromptRetry(status); return }
          updatePromptSeen = status.latest
          showUpdateToast(status, t)
          showUpdatePrompt(status, t, {
            onResolved: (_action, next) => { scheduleUpdatePromptRetry(next ?? status) },
          })
        } catch { /* backend absent; the next page load tries again */ }
      }
      ctx.effect(() => {
        if (typeof EventSource !== 'function') return
        let osEnabled = false
        let disposed = false
        let source
        let retryTimer
        // 重连轮次必须活在 open() 之外：open() 每次重连都会重入，计数器若在里面
        // 会被清零，退避就永远是第一档而不是 30s 翻倍到 5 分钟。
        let retries = 0
        api('/announcements').then(payload => { osEnabled = payload?.notifyOs === true }).catch(() => {})
        const open = () => {
          if (disposed) return
          source = new EventSource(`${API}/events`)
          // 断连保护：服务端不可达时 EventSource 默认无限自动重连（持续占连接池）。
          // 连续失败达到上限先关闭让出连接，但按退避（30s 翻倍、封顶 5 分钟）定时
          // 重新打开——永久关闭让公告/更新/升级推送在宿主重启或休眠后整体静默失效，
          // 只有刷新页面才能恢复；退避重连在恢复连接性的同时保住连接池。
          let errCount = 0
          source.onopen = () => { errCount = 0; retries = 0 }
          source.onerror = () => {
            errCount += 1
            if (errCount < 5) return
            try { source.close() } catch { /* 已关闭 */ }
            if (disposed || retryTimer !== undefined) return
            retryTimer = setTimeout(() => {
              retryTimer = undefined
              open()
            }, Math.min(30_000 * 2 ** retries, 300_000))
            retries += 1
          }
          source.addEventListener('announcements', event => {
            errCount = 0
            let data
            try { data = JSON.parse(event.data) } catch { return }
            for (const item of data.items ?? []) {
              // `muted` means the host is holding a stale copy of the feed: it
              // may still list the item, but it may not open a full-screen
              // modal on the strength of a snapshot that could be out of date.
              // That is how a retracted urgent announcement (one whose
              // expiresAt was added after this install cached it) stops
              // interrupting people. The list entry stays; only the
              // interruption is withheld.
              if (item.muted === true) continue
              osNotify(t('toast.annTitle'), item.title)
              if (item.level === 'urgent') {
                if (urgentShownIds.has(item.id)) continue
                urgentShownIds.add(item.id)
                showUrgentModal({
                  title: `${t('news.urgentTitle')} · ${item.title}`,
                  html: item.html ?? '',
                  confirmLabel: t('news.gotIt'),
                  holdMs: (item.holdSeconds ?? 0) * 1000,
                  holdHint: t('news.holdHint'),
                  onClose: () => post('/announcements/ack', { id: item.id }),
                })
              } else {
                showToast({ title: t('toast.annTitle'), body: item.title, tone: item.level === 'warn' ? 'warn' : undefined })
              }
            }
            window.dispatchEvent(new CustomEvent('ofm:announcements', { detail: data }))
          })
          source.addEventListener('update', event => {
            let data
            try { data = JSON.parse(event.data) } catch { return }
            if (updatePromptDue(data)) {
              osNotify(t('toast.updateTitle'), t('toast.updateBody').replace('{latest}', data.latest ?? '').replace('{current}', data.current ?? ''))
              showUpdateToast(data, t)
              if (updatePromptSeen !== data.latest) {
                updatePromptSeen = data.latest
                showUpdatePrompt(data, t, {
                  onResolved: (_action, next) => { scheduleUpdatePromptRetry(next ?? data) },
                })
              }
            } else {
              scheduleUpdatePromptRetry(data)
            }
            window.dispatchEvent(new CustomEvent('ofm:update', { detail: data }))
          })
          source.addEventListener('upgraded', event => {
            let data
            try { data = JSON.parse(event.data) } catch { data = {} }
            updatePromptSeen = ''
            clearUpdatePromptRetry()
            dismissUpdateToasts()
            window.dispatchEvent(new CustomEvent('ofm:upgraded', { detail: data }))
          })
          source.addEventListener('hello', event => {
            let data
            try { data = JSON.parse(event.data) } catch { data = {} }
            window.dispatchEvent(new CustomEvent('ofm:hello', { detail: data }))
          })
        }
        // 升级场景：公告在页面关闭期间到达（插件重启后的首轮轮询），到达推送
        // 没有任何观看者。打开流之前补一次已读检查——最新一条未确认的 urgent
        // 照样弹层，关闭即 ack。显示过的一律不重复（本次页面生命周期内）。
        void (async () => {
          try {
            const view = await api('/announcements')
            // `muted` 与上面那条到达推送同义：宿主手里是过期快照，可以继续列
            // 出条目，但不能凭它弹全屏层。撤销公告正是走这条路生效的。
            const candidates = (view?.items ?? []).filter(item => item.level === 'urgent' && item.muted !== true && item.acked !== true && urgentShownIds.has(item.id) === false)
            const item = candidates.sort((left, right) => Number(right.createdAt ?? 0) - Number(left.createdAt ?? 0))[0]
            if (item === undefined || disposed === true) return
            urgentShownIds.add(item.id)
            showUrgentModal({
              title: `${t('news.urgentTitle')} · ${item.title}`,
              html: item.html ?? '',
              confirmLabel: t('news.gotIt'),
              holdMs: (item.holdSeconds ?? 0) * 1000,
              holdHint: t('news.holdHint'),
              onClose: () => post('/announcements/ack', { id: item.id }),
            })
          } catch { /* the modal is best effort; the center still lists it */ }
        })()
        open()
        return () => {
          disposed = true
          if (retryTimer !== undefined) { clearTimeout(retryTimer); retryTimer = undefined }
          try { source?.close() } catch { /* already closed */ }
          clearUrgentModal?.()
          clearUpdatePromptRetry()
          dismissUpdatePrompt()
        }
      }, 'our-free-model: push subscription')

      // An old install should hear about a newer release while it is in use,
      // even before the host's first delayed automatic check fires. When the
      // server has no check snapshot yet, ask once now (unless auto checks are
      // disabled) and reuse the returned status for the prompt.
      ctx.effect(() => {
        let alive = true
        void (async () => {
          try {
            let status = await api('/update/status')
            if (!alive || status?.managed === true) return
            if ((typeof status?.latest !== 'string' || status.latest === '') && status?.autoCheck === true) {
              try {
                const checked = await post('/update/check', undefined, 60_000)
                status = checked?.status ?? await api('/update/status')
              } catch { return }
            }
            if (!alive) return
            if (!updatePromptDue(status)) { scheduleUpdatePromptRetry(status); return }
            if (updatePromptSeen === status.latest) return
            updatePromptSeen = status.latest
            let resolved = false
            showUpdatePrompt(status, t, {
              onResolved: (_action, next) => { resolved = true; scheduleUpdatePromptRetry(next ?? status) },
              onUpgraded: () => { resolved = true },
              onClose: () => { if (alive && !resolved) showUpdateToast(status, t) },
            })
          } catch { /* backend absent; the SSE stream owns later attempts */ }
        })()
        return () => { alive = false; clearUpdatePromptRetry(); dismissUpdatePrompt() }
      }, 'our-free-model: update prompt')

      // A hot reload or in-app upgrade swaps this bundle while the page stays
      // open. The server records the acknowledgement, so the successor
      // announces what happened exactly once across every origin.
      ctx.effect(() => {
        void (async () => {
          try {
            const meta = await api('/meta')
            let cached = ''
            try { cached = window.localStorage?.getItem('ofm.reloadedAt') ?? '' } catch { /* storage unavailable */ }
            await announceReloadNotice(meta, cached, {
              show: () => showToast({
                title: meta.version !== '' ? `Our Free Model ${meta.version}` : 'Our Free Model',
                body: t('reload.done').replace('{n}', String(meta.reloadCount ?? 0)),
                actions: [{ label: t('reload.refresh'), onClick: () => { try { window.location.reload() } catch { /* top-level navigation refused */ } } }],
                holdMs: 12000,
              }),
              ack: at => post('/reload-notice/ack', { at }),
              remember: at => { try { window.localStorage?.setItem('ofm.reloadedAt', String(at)) } catch { /* ignore */ } },
            })
          } catch { /* backend absent */ }
        })()
        return () => {}
      }, 'our-free-model: reload notice')

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'our-free-model',
        order: 35,
        label: () => t('nav'),
        locale: NS,
      }, props => h(SettingsPage, { ...props, locale: localeTag(ctx), ctx })))

      // The left sidebar's entry and the main-area page it opens. The page is
      // the same SettingsPage the Settings shell hosts, so both entrances share
      // one implementation; selecting the entry never touches the current
      // Session. The sidebar owns the row, its label and the selected state.
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: 'our-free-model',
        locale: NS,
      }, props => h('div', { className: 'ofm_mainpanel' }, h(SettingsPage, { ...props, locale: localeTag(ctx), ctx }))))

      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: 'our-free-model',
        order: 20,
        label: () => t('nav'),
        locale: NS,
      }, OurFreeModelIcon))

      ctx.slots.inject('settings.onboarding', () => ctx.slots.register({
        name: 'settings.onboarding',
        id: 'our-free-model-announcement',
        order: -50,
        locale: NS,
      }, props => h(AnnouncementGate, { ...props, t: Object.assign(x => t(x), { locale: localeTag(ctx) }) })))
    }
    /**
     * The sidebar row's icon. The sidebar owns the button, its accessible
     * label and the selected state; this only draws the 16px spark in the
     * inherited text colour, as a direct inline glyph inside the row.
     */
    function OurFreeModelIcon(props) {
      const size = props?.size ?? 16
      return h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true', focusable: 'false' },
        h('path', { d: 'M6.9 1.7 8 5l3.3 1.1L8 7.2 6.9 10.5 5.8 7.2 2.5 6.1 5.8 5 6.9 1.7Z', fill: 'currentColor' }),
        h('path', { d: 'M11.8 8.9 12.5 11l2.1.7-2.1.7-.7 2.1-.7-2.1-2.1-.7 2.1-.7.7-2.1Z', fill: 'currentColor' }))
    }
    /**
     * Owns the announcement's readiness.
     *
     * The onboarding coordinator mounts one ordered step at a time and waits for
     * the registrant to either show something or call `complete`. This renders
     * null until the ack state is known — a step that paints a skeleton then
     * removes it is worse than one that waits — and completes immediately when
     * the user already acknowledged the current copy version.
     */
    function AnnouncementGate(props) {
      const { t, complete, openSection, explicit } = props
      const [ack, setAck] = useState(undefined)
      const [summary, setSummary] = useState(undefined)
      const [page, setPage] = useState(0)
      useEffect(() => {
        let alive = true
        api('/announcement')
          .then(payload => { if (alive) setAck(payload) })
          .catch(() => { if (alive) setAck({ acknowledged: true, version: '' }) })
        api('/summary').then(payload => { if (alive) setSummary(payload) }).catch(() => {})
        // 超时兜底：3 秒拿不到 ack（后端挂起/超时/异常）→ 当作已 ack 主动放行——
        // 本组件是 settings.onboarding 协调器最先执行的 step（order:-50），complete 依赖 ack；
        // ack 永远 undefined 会永久卡住 onboarding 流程（连带阻塞后续 step 与主题启动画面）。
        const timer = setTimeout(() => {
          if (alive) setAck(current => current ?? { acknowledged: true, version: '' })
        }, 3000)
        return () => { alive = false; clearTimeout(timer) }
      }, [])
      const acknowledged = ack?.acknowledged === true && explicit !== true
      useEffect(() => {
        if (ack === undefined) return
        if (acknowledged) complete?.()
      }, [ack, acknowledged, complete])
      if (ack === undefined || acknowledged) return null
      return h(Announcement, { t, complete, openSection, page, setPage, summary, version: ack.version, acknowledged: false })
    }
