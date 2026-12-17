    function FeedbackPage(props) {
      const { t } = props
      const [auth, setAuth] = useState({ signedIn: false, login: '' })
      const [login, setLogin] = useState(undefined)
      const [kind, setKind] = useState('bug')
      const [title, setTitle] = useState('')
      const [detail, setDetail] = useState('')
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [status, setStatus] = useState('')
      const [sent, setSent] = useState('')
      // 轮询定时器与"还挂在页面上吗"的标记：设备码轮询会跨越多秒，页面切走
      // 之后 setState 属于泄漏的更新，清理函数必须把它们都停掉。
      const pollTimer = useRef(undefined)
      const live = useRef(true)
      useEffect(() => () => { live.current = false; clearTimeout(pollTimer.current) }, [])

      const readAuth = useCallback(async () => {
        try {
          const value = await api('/feedback')
          if (live.current) setAuth(value)
        } catch { /* 状态读取失败不该挡住表单；登录按钮会再报一次 */ }
      }, [])
      useEffect(() => { void readAuth() }, [readAuth])

      const signIn = async () => {
        if (busy) return
        setBusy('signin'); setError(''); setStatus('')
        try {
          const value = await post('/feedback/start', undefined, 30_000)
          if (!live.current) return
          setLogin(value)
          setStatus(t('fb.opened'))
          // 授权页在新标签打开：本页要保持可见，验证码还要照着输。
          try { window.open(value.verifyUrl, '_blank', 'noopener,noreferrer') } catch { /* 弹窗被拦，页面里还有链接 */ }
        } catch (reason) { if (live.current) setError(String(reason?.message ?? reason)) }
        finally { if (live.current) setBusy('') }
      }

      // 只在登录流程进行中轮询，成功后立刻停 —— 常驻轮询会让一台已经登录的机器
      // 每隔几秒向外部服务发一次毫无意义的请求。
      useEffect(() => {
        if (login === undefined) return undefined
        let cancelled = false
        const tick = async () => {
          try {
            const value = await post('/feedback/poll', { session: login.session }, 30_000)
            if (cancelled || !live.current) return
            if (value.status === 'ok') {
              setLogin(undefined); setAuth({ signedIn: true, login: value.login ?? '' })
              setStatus(t('fb.signedIn')); return
            }
            if (value.status === 'expired') { setLogin(undefined); setError(t('fb.expired')); return }
            if (value.status === 'denied') { setLogin(undefined); setError(t('fb.denied')); return }
            pollTimer.current = setTimeout(() => { void tick() }, 3000)
          } catch (reason) {
            if (cancelled || !live.current) return
            setLogin(undefined); setError(String(reason?.message ?? reason))
          }
        }
        pollTimer.current = setTimeout(() => { void tick() }, 3000)
        return () => { cancelled = true; clearTimeout(pollTimer.current) }
      }, [login, t])

      const signOut = async () => {
        setBusy('signout'); setError(''); setStatus('')
        try {
          const value = await post('/feedback/signout')
          if (live.current) { setAuth(value); setStatus(t('fb.signedOut')); setSent('') }
        } catch (reason) { if (live.current) setError(String(reason?.message ?? reason)) }
        finally { if (live.current) setBusy('') }
      }

      const submit = async () => {
        if (busy) return
        setBusy('submit'); setError(''); setStatus(''); setSent('')
        try {
          const result = await post('/feedback/submit', {
            kind, title, detail, platform: navigator.platform, page: 'feedback',
          }, 30_000)
          if (!live.current) return
          setTitle(''); setDetail(''); setSent(result.id)
          setStatus(t('fb.submitted'))
        } catch (reason) {
          if (!live.current) return
          // 401 是反馈令牌失效（收集端重启丢了内存会话，或到期），不是管理会话
          // 失效：留在本页、把登录态重置，正文留在输入框里，不必重打一遍。
          const stale = /登录已失效|sign-in has lapsed/.test(String(reason?.message ?? ''))
          if (stale) {
            setAuth({ signedIn: false, login: '' })
            setError(t('fb.stale'))
            return
          }
          setError(String(reason?.message ?? reason))
        }
        finally { if (live.current) setBusy('') }
      }

      const canSubmit = title.trim() !== '' && detail.trim() !== '' && busy === ''
      return h('div', { className: 'ofm_page' },
        h(PageHero, { title: t('fb.title'), sub: t('fb.sub') },
          auth.signedIn
            ? h(Button, { onClick: () => void signOut(), disabled: busy !== '' },
              t('fb.signOut').replace('{login}', auth.login))
            : h(Button, { onClick: () => void signIn(), disabled: busy !== '' },
              t('fb.signIn'))),

        error !== '' ? h('div', { className: 'ofm_callout ofm_error' }, h('div', null, error)) : null,
        status !== '' ? h('div', { className: 'ofm_callout' }, h('div', null, status)) : null,

        login !== undefined ? h('div', { className: 'ofm_panel ofm_fbcode' },
          h('div', { className: 'ofm_fbcodeval' }, login.userCode),
          h('p', { className: 'ofm_note' }, t('fb.code')),
          h('a', { className: 'ofm_linkbtn', href: login.verifyUrl, target: '_blank', rel: 'noopener noreferrer' },
            t('fb.openVerify')),
          h('p', { className: 'ofm_note' }, t('fb.waiting'))) : null,

        !auth.signedIn && login === undefined ? h('div', { className: 'ofm_panel ofm_fbgate' },
          h('h3', null, t('fb.gateTitle')),
          h('p', { className: 'ofm_note' }, t('fb.gateBody')),
          h(Button, { onClick: () => void signIn(), disabled: busy !== '' }, t('fb.signIn'))) : null,

        auth.signedIn ? h(Section, { title: t('fb.title'), hint: t('fb.note') },
          h('div', { className: 'ofm_panel ofm_fbform' },
            h('div', { className: 'ofm_row ofm_fbsegments', role: 'group', 'aria-label': t('fb.title') },
              h('button', {
                type: 'button', className: 'ofm_fbseg', 'data-on': kind === 'bug' ? 'true' : 'false',
                'aria-pressed': kind === 'bug' ? 'true' : 'false', disabled: busy !== '',
                onClick: () => setKind('bug'),
              }, t('fb.kind.bug')),
              h('button', {
                type: 'button', className: 'ofm_fbseg', 'data-on': kind === 'wish' ? 'true' : 'false',
                'aria-pressed': kind === 'wish' ? 'true' : 'false', disabled: busy !== '',
                onClick: () => setKind('wish'),
              }, t('fb.kind.wish'))),
            h('label', { className: 'ofm_fbfield' },
              h('span', null, t('fb.titleField')),
              h('input', {
                className: 'ofm_input', value: title, maxLength: 120, disabled: busy !== '',
                placeholder: t(kind === 'bug' ? 'fb.titlePlaceholderBug' : 'fb.titlePlaceholderWish'),
                onChange: event => setTitle(event.target.value),
              })),
            h('label', { className: 'ofm_fbfield' },
              h('span', null, t('fb.detailField')),
              h('textarea', {
                className: 'ofm_input ofm_fbtext', rows: 9, value: detail, maxLength: 8000, disabled: busy !== '',
                placeholder: t(kind === 'bug' ? 'fb.detailPlaceholderBug' : 'fb.detailPlaceholderWish'),
                onChange: event => setDetail(event.target.value),
              })),
            h('div', { className: 'ofm_row ofm_fbfoot' },
              h(Pill, null, `${t('fb.version')} v${props.version ?? ''}`),
              h('span', { className: 'ofm_note' }, `${detail.length} / 8000`)),
            sent !== '' ? h('p', { className: 'ofm_fbreceipt', role: 'status' },
              t('fb.sent').replace('{id}', sent)) : null,
            h('div', { className: 'ofm_row' },
              h(Button, { onClick: () => void submit(), disabled: !canSubmit },
                busy === 'submit' ? '…' : t('fb.submit'))))) : null)
    }

    // ── EAC router ────────────────────────────────────────────────────────
    // Real channel logos carried over from the upstream Channel Pack client (see
    // vendor/channel-pack/NOTICE.md) — the same artwork users know from those
    // products, embedded so no network fetch is involved. Channels without an
    // entry fall back to their two-letter tile.
