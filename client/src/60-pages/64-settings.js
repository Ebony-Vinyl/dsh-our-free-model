    function SettingsPage(props) {
      const tagged = props.locale === undefined ? props.t : Object.assign(x => props.t(x), { locale: props.locale })
      const t = tagged
      const [busy, setBusy] = useState(false)
      const [benches, setBenches] = useState({})
      const tests = useRef(new Map())
      useEffect(() => {
        const pending = tests.current
        return () => {
          for (const controller of pending.values()) controller.abort()
          pending.clear()
        }
      }, [])
      const summary = useAsync(() => api('/summary'), [])
      const stats = useAsync(() => api('/stats'), [])
      // GitHub 授权状态由这一层持有：模型卡的锁标记与 EAC 面板必须看到同一个
      // 判定，登录 / 退出后两边同时更新；60 秒轮询兜住别处（另一台机器）的变动。
      const [eacAuth, setEacAuth] = useState(undefined)
      // 登录流只有这一份：EAC 面板、页头的未授权按钮、上锁模型卡的「去授权」
      // 共享同一个进行中的会话（同一轮询、同一条提示），见 useEacLogin。
      const eacLogin = useEacLogin({ t, summary, onAuth: setEacAuth })

      const apply = async patch => {
        setBusy(true)
        try {
          await post('/settings', patch)
          summary.reload(); stats.reload()
          return true
        } catch (error) {
          // The route can refuse a patch — a routable forward bind, for one — and a
          // rejection nobody shows is a button that appears to do nothing.
          showToast({ title: t('settings.failed'), body: String(error?.message ?? error), tone: 'warn' })
          return false
        } finally { setBusy(false) }
      }
      const bench = async model => {
        const id = model.testModelId ?? model.id
        if (tests.current.has(id) || modelTestBlocked(model, eacAuth, summary.data?.settings)) return
        const controller = new AbortController()
        tests.current.set(id, controller)
        const finish = result => {
          if (tests.current.get(id) !== controller) return
          tests.current.delete(id)
          setBenches(current => ({ ...current, [id]: { running: false, result } }))
          if (!controller.signal.aborted) summary.reload()
        }
        const cancel = () => {
          controller.abort()
          finish(t('bench.cancelled'))
        }
        setBenches(current => ({ ...current, [id]: { running: true, cancel } }))
        try {
          // 默认档（balanced）而不是 deep：测速要回答的是“这个模型日常多快”，
          // 默认档就是日常档；deep 每次最多烧 32K 输出 token，且经常把固定
          // bench 会话自己打到 429。
          // The backend owns the 300s total budget; leave 30s for its final response.
          const result = await api('/bench', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: id }), signal: controller.signal, timeout: 330_000,
          })
          const metrics = t('bench.result').replace('{ttft}', result.ttftMs ?? '—')
            .replace('{tps}', result.tokensPerSecond ?? '—').replace('{reasoning}', result.reasoningTokens ?? '—')
          finish(metrics + (result.persisted === false ? ' · ' + t('bench.notSaved') : ''))
        } catch (error) {
          finish(error?.name === 'AbortError' || error?.name === 'TimeoutError' ? t('bench.timeout') : String(error?.message ?? error))
        }
      }

      if (summary.status === 'loading' && summary.data === undefined) return h('div', { className: 'ofm_root' }, h('p', { className: 'ofm_note' }, t('loading')))
      if (summary.status === 'error') {
        return h('div', { className: 'ofm_root' },
          h('div', { className: 'ofm_callout ofm_error' }, h('div', null, h('b', null, t('loadFailed')), h('div', null, summary.error))),
          h('div', null, h(Button, { onClick: () => summary.reload() }, t('retry'))))
      }
      const data = summary.data
      // 匿名免费与 Kilo 共用状态统计；清单条目不会被当成实测成功。
      const counts = freePoolView(data).counts
      return h(Shell, {
        t: tagged, data, counts, summary, stats, eacAuth, setEacAuth, eacLogin,
        busy, setBusy, apply, bench, benches, ctx: props.ctx,
      })
    }

    // ── the three-page shell ──────────────────────────────────────────────────
    // The settings section used to be one long scroll. It is now three pages
    // behind one glass navigation bar, because the three lanes answer three
    // different questions and mixing them pushed the model roster — the thing
    // people actually open this page for — below the fold:
    //   免费模型       the no-account lane (this plugin's own gateway),
    //   EAC 模型       the desktop co-paid lane behind GitHub auth,
    //   EAC router     the current enabled account channels and their logins.
    // The active page lives in localStorage so a reload — or the hot reload the
    // upgrader triggers — comes back to the page the user was reading.
