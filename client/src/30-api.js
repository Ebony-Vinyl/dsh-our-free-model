    // ── helpers ───────────────────────────────────────────────────────────────
    // 用页面 base 解析，而不是 origin-absolute 的「/api/...」：DSH 挂在反向代理
    // 子路径下（https://<host>/<prefix>/）时，前导斜杠会把 <prefix> 丢掉，请求
    // 直接打到站点根被前置网关 404，设置面板报「无法连接插件后端」（#54）。
    // 相对路径随页面 base 走，根路径部署下与原值完全一致。解析不了（无 document
    // 的宿主、非常规 base）就退回根路径原值——行为不比修复前差。
    const API = (() => {
      try { return new URL('api/our-free-model', document.baseURI).pathname } catch { return '/api/our-free-model' }
    })()
    const SEASON = ['#4C8DFF', '#3ECFA0', '#F2A65A', '#E36AA6', '#8B7BF0', '#39B8C4', '#D9743E', '#7BB24A']

    const abortError = (message, name) => typeof DOMException === 'function'
      ? new DOMException(message, name)
      : Object.assign(new Error(message), { name })

    async function api(path, options) {
      // 8 秒超时兜底：后端路由未注册/挂起时 fetch 不再永久挂起——此前全部 api 调用
      // （onboarding /announcement、设置页 /announcements /update/status、面板 /summary /stats
      // /forward/key 等）无任何超时，一个不响应端点即可阻塞 settings.onboarding 协调流程
      // 并长期占用同源连接池。超时按 TimeoutError 抛给调用方，并带上明确原因，
      // 避免浏览器/WebView 抛出「signal is aborted without reason」。
      // 慢路由按需放宽（options.timeout，毫秒）：/bench 要等一整段真实生成（本车道
      // 首帧动辄数十秒），/update/apply 要下载+校验+安装整包，/refresh /reprobe 要
      // 跑完一整轮探测——8 秒兜底套在它们身上只会“前端报失败、后端继续烧”，
      // 测速按钮因此几乎必失败而配额照付。
      const { timeout = 8000, signal, ...fetchOptions } = options ?? {}
      const ctrl = new AbortController()
      let timer
      let timedOut = false
      const cancel = () => {
        clearTimeout(timer)
        ctrl.abort(signal?.reason !== undefined ? signal.reason : abortError('Aborted', 'AbortError'))
      }
      if (signal?.aborted) cancel()
      else {
        signal?.addEventListener('abort', cancel, { once: true })
        timer = setTimeout(() => {
          timedOut = true
          ctrl.abort(abortError('Request timed out', 'TimeoutError'))
        }, timeout)
      }
      try {
        const response = await fetch(`${API}${path}`, { ...fetchOptions, redirect: 'error', signal: ctrl.signal })
        const text = await response.text()
        let payload
        try { payload = text === '' ? {} : JSON.parse(text) } catch { payload = { error: text.slice(0, 200) } }
        // 只有排行榜把错误放在 {error:{code,message,retryAfter}}，三项各自读取，缺一项不影响其它。
        const nested = /^\/leaderboard(?:[/?]|$)/.test(path) && typeof payload?.error === 'object' ? payload.error : undefined
        const message = nested?.message ?? payload?.error
        const code = nested?.code ?? payload?.code
        if (!response.ok) throw Object.assign(new Error(typeof message === 'string' && (message !== '' || !nested) ? message : `HTTP ${response.status}`), {
          status: response.status,
          code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : '',
          ...Number.isSafeInteger(nested?.retryAfter) && nested.retryAfter >= 0 ? { retryAfter: nested.retryAfter } : {},
          detail: typeof payload?.detail === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(payload.detail) ? payload.detail : '',
          gatewayStatus: Number.isInteger(payload?.gatewayStatus) ? payload.gatewayStatus : undefined,
        })
        return payload
      } catch (error) {
        // 旧 WebView 可能忽略 abort(reason)；兜底把超时或外部取消的原始原因还原出来。
        if (timedOut && ctrl.signal.aborted && error?.name === 'AbortError') {
          throw abortError('Request timed out', 'TimeoutError')
        }
        if (error?.name === 'AbortError' && /aborted without reason/i.test(String(error?.message ?? ''))) {
          if (signal?.aborted && signal.reason !== undefined) throw signal.reason
          throw abortError('Aborted', 'AbortError')
        }
        throw error
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
      }
    }

    const post = (path, body, timeout) => api(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      ...body === undefined ? {} : { body: JSON.stringify(body) },
      ...timeout === undefined ? {} : { timeout },
    })

    function useAsync(loader, deps) {
      const [state, setState] = useState({ status: 'loading', data: undefined, error: '' })
      const owner = useRef(null)
      const latest = useRef(null)
      const run = useCallback(async () => {
        if (owner.current !== run) return
        const request = {}
        latest.current = request
        setState(current => ({ ...current, status: 'loading' }))
        try {
          const data = await loader()
          if (latest.current === request) setState({ status: 'ready', data, error: '' })
        } catch (error) {
          if (latest.current === request) setState({ status: 'error', data: undefined, error: String(error?.message ?? error) })
        }
      }, deps)
      useEffect(() => {
        owner.current = run
        void run()
        // Cleanup owns manual reloads too, including callbacks retained by an old dependency set.
        return () => { owner.current = null; latest.current = null }
      }, [run])
      return { ...state, reload: run }
    }

