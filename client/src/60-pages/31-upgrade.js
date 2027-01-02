    const LEVEL_KEY = { info: 'level.info', update: 'level.update', warn: 'level.warn', urgent: 'level.urgent' }
    const UPDATE_SOURCE_KEYS = {
      auto: 'upgrade.source.auto',
      official: 'upgrade.source.official',
      github: 'upgrade.source.github',
      mirror: 'upgrade.source.mirror',
      npm: 'upgrade.source.npm',
    }

    function NewsPanel(props) {
      const { t } = props
      const news = useAsync(() => api('/announcements'), [])
      const [busy, setBusy] = useState(false)
      const [osError, setOsError] = useState('')
      // Collapsed by default: the header row carries the status, and the body
      // opens only while there is something unread to read.
      const [open, setOpen] = useState(false)
      const items = news.data?.items ?? []
      const unread = news.data?.unread ?? 0
      useEffect(() => {
        if (unread > 0) setOpen(true)
      }, [unread])
      // Live refresh: the push subscription broadcasts to window on arrival.
      useEffect(() => {
        const handler = () => news.reload()
        window.addEventListener('ofm:announcements', handler)
        return () => window.removeEventListener('ofm:announcements', handler)
      }, [news.reload])
      const notifyOs = news.data?.notifyOs === true
      const ack = async payload => {
        setBusy(true)
        try { await post('/announcements/ack', payload); news.reload() } finally { setBusy(false) }
      }
      const refresh = async () => {
        setBusy(true)
        try { await post('/announcements/refresh', undefined, 60_000); news.reload() } finally { setBusy(false) }
      }
      const enableOs = async () => {
        setOsError('')
        if (typeof Notification === 'undefined') { setOsError(t('news.osDenied')); return }
        let permission = 'default'
        try { permission = await Notification.requestPermission() } catch { permission = Notification.permission }
        if (permission !== 'granted') { setOsError(t('news.osDenied')); return }
        try { await post('/settings', { notifyOs: true }) } catch { /* server state lags; permission is the gate */ }
        news.reload()
      }
      return h(Panel, null,
        h('div', { className: 'ofm_row' },
          unread > 0 ? h('span', { className: 'ofm_pill strong' }, t('news.unread').replace('{n}', String(unread))) : null,
          news.data?.error ? h('span', { className: 'ofm_pill' }, h('span', { className: 'ofm_dot warn' }), t('news.fetchFailed')) : null,
          h('span', { className: 'ofm_pill' }, `${t('news.lastFetch')}: ${ago(news.data?.fetchedAt, t.locale)}`),
          h('span', { className: 'spacer', style: { marginLeft: 'auto' } }),
          h(Button, { kind: 'ghost', onClick: () => setOpen(value => !value) }, open ? t('news.collapse') : t('news.expand')),
          h(Button, { disabled: busy || news.status !== 'ready', onClick: refresh }, busy ? t('news.refreshing') : t('news.refresh'))),
        open ? h(Fragment, null,
          h('div', { className: 'ofm_row' },
            notifyOs
              ? h('span', { className: 'ofm_pill' }, h('span', { className: 'ofm_dot ok' }), t('news.osOn'))
              : h(Button, { onClick: enableOs }, t('news.osEnable')),
            osError !== '' ? h('span', { className: 'ofm_note' }, osError)
              : notifyOs ? null : h('span', { className: 'ofm_pill' }, h('span', { className: 'ofm_dot' }), t('news.osOff')),
            unread > 0 ? h('span', { style: { marginLeft: 'auto' } }, h(Button, { kind: 'ghost', disabled: busy, onClick: () => ack({ all: true }) }, t('news.allRead'))) : null),
          news.status === 'loading' && news.data === undefined ? h('p', { className: 'ofm_note' }, t('loading')) : null,
          news.status === 'error' ? h('p', { className: 'ofm_note' }, news.error) : null,
          news.status === 'ready' && items.length === 0 ? h('p', { className: 'ofm_note' }, t('news.empty'), ' ', h('span', { style: { color: 'var(--dsw-alias-label-tertiary)' } }, t('news.emptyHint'))) : null,
          h('div', { className: 'ofm_news' }, items.map(item => h(NewsItem, {
            key: item.id, item, t, locale: t.locale, busy,
            onAck: () => ack({ id: item.id }),
          })))) : null)
    }

    function NewsItem(props) {
      const { item, t, locale, busy, onAck } = props
      const body = useMemo(() => parseSafeHtml(item.html ?? ''), [item.html])
      const acknowledged = item.acked === true
      return h('article', { className: 'ofm_newsitem' + (acknowledged ? '' : ' unread') },
        acknowledged ? null : h('span', { className: 'ofm_newsdot', 'aria-hidden': 'true' }),
        h('div', { className: 'ofm_newshead' },
          h('span', { className: 'ofm_level ' + item.level }, t(LEVEL_KEY[item.level] ?? 'level.info')),
          h('span', { className: 'ofm_newstitle' }, item.title),
          acknowledged ? null : h(Button, { kind: 'ghost', disabled: busy, onClick: onAck }, t('news.markRead'))),
        h('div', { className: 'ofm_newsmeta' },
          h('span', null, item.createdAt > 0 ? new Date(item.createdAt).toLocaleDateString() : ''),
          h('span', null, ago(item.createdAt, locale)),
          item.pinned === true ? h('span', null, '📌') : null),
        h('div', { className: 'ofm_newsbody' }, ...htmlToReact(body)),
        item.link?.url ? h('div', null, h('a', { href: item.link.url, target: '_blank', rel: 'noopener noreferrer' }, item.link.label || t('news.link'))) : null)
    }

    // ── in-app upgrade ───────────────────────────────────────────────────────
    function syncUpgradeOwner(control, data) {
      const managed = data?.managed === true
      if (control.current.managed !== managed) {
        control.current.managed = managed
        control.current.generation += 1
        control.current.phase = ''
      }
    }
    // Status requests may overlap (SSE, an action, or a remount). Only the newest
    // mounted request may publish an installation owner or an error.
    function useUpgradeStatus(control) {
      const [state, setState] = useState({ status: 'loading', data: undefined, error: '' })
      const sequence = useRef(0)
      const mounted = useRef(true)
      const reload = useCallback(async () => {
        const request = ++sequence.current
        control.current.ready = false
        setState(current => ({ ...current, status: 'loading', error: '' }))
        try {
          const data = await api('/update/status')
          if (!mounted.current || request !== sequence.current) return
          syncUpgradeOwner(control, data)
          control.current.data = data
          control.current.ready = true
          setState({ status: 'ready', data, error: '' })
          return data
        } catch (error) {
          if (!mounted.current || request !== sequence.current) return
          setState(current => ({ ...current, status: 'error', error: String(error?.message ?? error) }))
        }
      }, [])
      useEffect(() => {
        mounted.current = true
        void reload()
        return () => { mounted.current = false; sequence.current += 1; control.current.generation += 1 }
      }, [reload])
      return { ...state, reload }
    }
    function upgradeNotice(t, data, error, checking) {
      const raw = String(error || data?.error || '')
      if (!raw && !data?.recoveryRequired) return null
      // Only show allowlisted codes. Native errors may include absolute paths
      // and transport errors may contain temporary download URLs.
      const codes = [...new Set(`${data?.errorCode ?? ''} ${raw}`.match(/\b(?:UPDATE_(?:FILE_LOCKED|WRITE_FAILED|ROLLBACK_INCOMPLETE)|EPERM|EBUSY|EACCES|ENOSPC|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|SOCKET)|HTTP [45]\d\d)\b/g) ?? [])]
      let reason = t('upgrade.retryHint')
      if (/signature|digest|sha256|integrity|verification failed/i.test(raw)) reason = t('upgrade.integrity')
      else if (codes.some(code => ['UPDATE_FILE_LOCKED', 'EPERM', 'EBUSY'].includes(code))) reason = t('upgrade.busyFile')
      else if (checking || /no manifest source answered|snapshot resolution failed/i.test(raw)) reason = t('upgrade.checkFailed')
      else if (/staging failed|fetch failed|network|timed? ?out/i.test(raw)) reason = t('upgrade.network')
      const title = data?.recoveryRequired ? t('upgrade.recovery')
        : reason === t('upgrade.checkFailed') ? reason : t('upgrade.failed').replace('{message}', reason)
      return h('div', { className: 'ofm_callout ofm_error ofm_update_issue', role: 'alert' },
        h('span', null, title),
        data?.recoveryRequired && data.recoveryBackup ? h('span', { className: 'ofm_note' }, `${t('upgrade.backup')}: ${data.recoveryBackup}`) : null,
        h('a', { href: 'https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/latest', target: '_blank', rel: 'noopener noreferrer' }, t('upgrade.official')),
        codes.length ? h('details', null, h('summary', null, t('upgrade.details')), h('code', null, codes.join(' · '))) : null)
    }
    // History is diagnostic text from an earlier process. Keep the allowlisted
    // codes and fixed copy, but never echo a native path or transport URL.
    function upgradeHistoryError(value) {
      const raw = String(value ?? '')
      const codes = [...new Set(raw.match(/\b(?:UPDATE_(?:FILE_LOCKED|WRITE_FAILED|ROLLBACK_INCOMPLETE)|EPERM|EBUSY|EACCES|ENOSPC|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|SOCKET)|HTTP [45]\d\d)\b/g) ?? [])]
      return codes.join(' · ')
    }

    function UpgradePanel(props) {
      const { t, settings, onApply, busy } = props
      const control = useRef({ managed: false, generation: 0, phase: '', ready: false })
      const status = useUpgradeStatus(control)
      const [phase, setPhase] = useState('')
      const [message, setMessage] = useState('')
      const [error, setError] = useState('')
      const data = status.data
      const managed = data?.managed === true
      syncUpgradeOwner(control, data)
      control.current.data = data
      control.current.ready = status.status === 'ready'
      useEffect(() => {
        setPhase(''); setMessage(''); setError('')
      }, [managed])
      useEffect(() => {
        const handler = event => {
          control.current.generation += 1
          control.current.phase = ''
          const version = event.detail?.version ?? ''
          setPhase(''); setError('')
          setMessage(control.current.managed || version === '' ? '' : event.detail?.restartRequired === true
           ? t('upgrade.restart').replace('{version}', version) : t('upgrade.done').replace('{version}', version))
          void status.reload()
        }
        window.addEventListener('ofm:upgraded', handler)
        return () => window.removeEventListener('ofm:upgraded', handler)
      }, [status.reload, t])
      const begin = next => {
        const snapshot = control.current.data
        if (control.current.managed || !control.current.ready || control.current.phase !== '' || snapshot?.applying === true) return null
        if (next !== 'checking' && snapshot?.recoveryRequired === true) return null
        if (next === 'applying' && snapshot?.available !== true) return null
        control.current.phase = next
        const token = ++control.current.generation
        setPhase(next); setError(''); setMessage('')
        return token
      }
      const current = token => token === control.current.generation && !control.current.managed
      const finish = token => {
        if (!current(token)) return false
        control.current.phase = ''; setPhase('')
        return true
      }
      const check = async () => {
        const token = begin('checking')
        if (token === null) return
        try {
          await post('/update/check', undefined, 60_000)
          if (finish(token)) void status.reload()
        } catch (err) {
          if (!finish(token)) return
          await status.reload()
          if (current(token)) setError({ checking: true, message: String(err?.message ?? err) })
        }
      }
      const applyUpgrade = async () => {
        const token = begin('applying')
        if (token === null) return
        setMessage(t('upgrade.phase.download'))
        try {
          const result = await post('/update/apply', {}, 600_000)
          // The response releases controls even when hot reload closes SSE.
          if (!finish(token)) return
          setMessage(result?.version === undefined ? t('upgrade.phase.install') : result.restartRequired === true
            ? t('upgrade.restart').replace('{version}', result.version) : t('upgrade.doneRefresh').replace('{version}', result.version))
          void status.reload()
        } catch (err) {
          if (!finish(token)) return
          setMessage('')
          await status.reload()
          if (current(token)) setError(String(err?.message ?? err))
        }
      }
      const reload = async () => {
        const token = begin('reloading')
        if (token === null) return
        setMessage(t('upgrade.phase.reload'))
        try { await post('/reload') } catch (err) {
          if (!current(token)) return
          setMessage('')
          await status.reload()
          if (current(token)) setError(String(err?.message ?? err))
        } finally { finish(token) }
      }
      const notes = useMemo(() => parseSafeHtml(data?.notes ?? ''), [data?.notes])
      const upToDate = !managed && !error && !data?.error && status.status === 'ready' && data !== undefined && data.latest !== '' && data.available === false
        && data.applying !== true && data.recoveryRequired !== true && data.versionMismatch !== true
      const updateSource = settings?.updateSource ?? 'auto'
      const [sourceChoice, setSourceChoice] = useState(updateSource)
      useEffect(() => { setSourceChoice(updateSource) }, [updateSource])
      const changeSource = async next => {
        setSourceChoice(next)
        const ok = await onApply({ updateSource: next })
        if (ok === false) { setSourceChoice(updateSource); return }
        // Probe the newly chosen transport once so the panel immediately shows
        // whether it can answer; a failure here does not discard the choice.
        try { await post('/update/check', undefined, 60_000) } catch { /* status carries the error */ }
        void status.reload()
      }
      return h(Panel, null,
        h('div', { className: 'ofm_upgradecards' },
          h(EffectBadge, { t, kind: 'hostDefined' }),
          h('span', { className: 'ofm_pill strong' }, `${t('upgrade.current')}: ${data?.current || '…'}`),
          data?.installedVersion !== undefined ? h('span', { className: 'ofm_pill' }, `${t('upgrade.installed')}: ${data.installedVersion || '…'}`) : null,
          data?.latest !== undefined && data.latest !== '' ? h('span', { className: 'ofm_pill' }, `${t('upgrade.latest')}: ${data.latest}`) : null,
          !managed && data?.available === true ? h('span', { className: 'ofm_pill' }, h('span', { className: 'ofm_dot warn' }), t('upgrade.available').replace('{version}', data.latest)) : null,
          upToDate ? h('span', { className: 'ofm_pill' }, h('span', { className: 'ofm_dot ok' }), t('upgrade.upToDate')) : null,
          h('span', { className: 'ofm_pill' }, `${t('upgrade.checkedAt')}: ${data?.checkedAt ? ago(data.checkedAt, t.locale) : t('upgrade.never')}`)),
        data?.hotReloadAvailable === false || data?.restartRequired === true ? h('div', { className: 'ofm_callout', role: 'status' }, t('upgrade.restartHint')) : null,
         h('div', { className: 'ofm_row' },
          h(Button, { disabled: managed || phase !== '' || status.status !== 'ready' || data?.applying === true, onClick: check }, !managed && phase === 'checking' ? t('upgrade.checking') : t('upgrade.check')),
          data?.available === true ? h(Button, { kind: 'primary', disabled: managed || status.status !== 'ready' || phase !== '' || data.applying === true || data.recoveryRequired === true, onClick: applyUpgrade }, !managed && phase === 'applying' ? t('upgrade.applying') : t('upgrade.apply')) : null,
          h('a', {
            className: 'ofm_btn ofm_starlink',
            href: 'https://github.com/Ebony-Vinyl/dsh-our-free-model',
            target: '_blank',
            rel: 'noopener noreferrer',
          }, h('span', { 'aria-hidden': 'true' }, '\u2606'), t('upgrade.star'))),
        managed ? h('div', { className: 'ofm_callout', role: 'status' }, t('upgrade.managed')) : null,
        status.status === 'error' ? h('div', { className: 'ofm_callout ofm_error', role: 'alert' }, t('loadFailed'), h(Button, { onClick: status.reload }, t('retry'))) : null,
        !managed && phase === 'applying' ? h('div', { className: 'ofm_prog', role: 'progressbar', 'aria-label': t('upgrade.applying') }, h('i')) : null,
        !managed && data?.versionMismatch === true ? h('div', { className: 'ofm_callout' }, t('upgrade.mismatch')) : null,
        !managed && message !== '' ? h('p', { className: 'ofm_note' }, message) : null,
        !managed && phase === '' ? upgradeNotice(t, data, error.message ?? error, error.checking) : null,
        !managed && data?.latest && (notes.length || data.available) ? h('div', { className: 'ofm_release' },
          h('strong', null, t('upgrade.notes'), ' · v', data.latest),
          notes.length ? h('details', { key: data.latest },
            h('summary', null, h('span', { className: 'ofm_show' }, t('upgrade.expand')),
              h('span', { className: 'ofm_hide' }, t('upgrade.less'))),
            h('div', { className: 'ofm_upnotes ofm_newsbody' }, ...htmlToReact(notes)))
            : h('a', { href: releaseUrl(data.latest),
              target: '_blank', rel: 'noopener noreferrer' }, t('upgrade.release'))) : null,
        !managed && !data?.latest && notes.length > 0 ? h('div', { className: 'ofm_sec', style: { gap: 4 } },
          h('span', { className: 'ofm_note' }, t('upgrade.notes')),
          h('div', { className: 'ofm_upnotes ofm_newsbody' }, ...htmlToReact(notes))) : null,
        !managed ? h('div', { className: 'ofm_row' },
          h('label', { className: 'ofm_note', htmlFor: 'ofm-update-source' }, t('upgrade.source')),
          h('select', {
            id: 'ofm-update-source', className: 'ofm_input', value: sourceChoice,
            disabled: busy || phase !== '' || status.status !== 'ready' || data?.applying === true,
            onChange: event => void changeSource(event.target.value),
          }, ['auto', 'official', 'github', 'mirror', 'npm'].map(value => h('option', { key: value, value }, t(UPDATE_SOURCE_KEYS[value]))))) : null,
        !managed ? h('p', { className: 'ofm_note' }, t('upgrade.sourceHint')) : null,
        data?.lastApplied !== undefined ? h('p', { className: 'ofm_note' },
          `${t('upgrade.history')}: ${data.lastApplied.ok === true ? '✓' : '✗'} `,
          t('upgrade.from').replace('{from}', data.lastApplied.from ?? '?'),
          ` → ${data.lastApplied.to ?? '?'} · ${ago(data.lastApplied.at, t.locale)}`,
          data.lastApplied.ok === false && data.lastApplied.error
            ? ` — ${upgradeHistoryError(data.lastApplied.error) || t('upgrade.retryHint')}` : '') : null,
        !managed ? h('p', { className: 'ofm_note' }, (settings.updateCheckHours ?? 0) > 0 ? t('upgrade.auto').replace('{n}', String(settings.updateCheckHours)) : t('upgrade.autoOff')) : null,
        h('div', { className: 'ofm_row' },
          h(Button, { disabled: managed || data?.hotReloadAvailable === false || data?.restartRequired === true || status.status !== 'ready' || phase !== '' || data?.applying === true || data?.recoveryRequired === true, onClick: reload }, phase === 'reloading' && !managed ? t('reload.reloading') : t('reload.now')),
          h(Switch, { checked: !managed && data?.autoReloadWatch === true, disabled: managed || data?.hotReloadAvailable === false || status.status !== 'ready' || phase !== '' || busy, label: t('reload.auto'), onChange: () => { if (!control.current.managed && control.current.ready && control.current.data?.hotReloadAvailable !== false && control.current.phase === '' && !busy) onApply({ autoReloadWatch: !(control.current.data?.autoReloadWatch === true) }) } }),
          managed ? null : h('span', { className: 'ofm_note' }, t('reload.done').replace('{n}', String(settings.reloadCount ?? 0)))))
    }

    function UpgradePage(props) {
      const { t, settings, onApply, busy } = props
      return h('div', { className: 'ofm_page' },
        h(PageHero, { title: t('section.upgrade'), sub: t('section.upgradeHint') }),
        h(UpgradePanel, { t, settings, onApply, busy }))
    }

    // ── 推荐项目页 ────────────────────────────────────────────────────────────
    // 这一页只有一个任务：让人点开仓库、点下 Star。所以文案是「说清它解决什么
    // 问题」，动作是「一眼能看到的星按钮」，数字是宿主 /picks 取回的真实 Star /
    // Fork / 最近提交——拿不到就整块不显示，绝不用占位数字凑版面（这块页面的
    // 全部说服力都在数字是真的）。每张卡片的文案按语言直写 t('字面量')，字典
    // 保持可 grep；各仓库的地址与「第二个动作」在这里各写一份。
