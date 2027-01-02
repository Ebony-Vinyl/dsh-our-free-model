    // ── 排行榜 ────────────────────────────────────────────────────────────────
    // 登录、授权门禁、轮询与清空时机都在共用的 src/leaderboard-session.js，
    // 这里只负责显示。服务没给的值显示 —，不补 0，也不猜哪一行是本人。
    // 限流时间放在页面外，重新打开页面不会提前重试。
    const LB_LIMITS = new Map()
    const LB_PERIOD_KEY = { today: 'lb.period.today', yesterday: 'lb.period.yesterday', week: 'lb.period.week', month: 'lb.period.month', all: 'lb.period.all' }
    const LB_PLACE = ['ofm_lb_place_1', 'ofm_lb_place_2', 'ofm_lb_place_3']
    const LB_ISSUE_KEY = { short: 'lb.account.nicknameShort', long: 'lb.account.nicknameLong', format: 'lb.account.nicknameFormat', reserved: 'lb.account.nicknameReserved' }
    const lbCompact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 })
    const lbKnown = value => typeof value === 'number' && Number.isFinite(value)
    const lbNumber = value => lbKnown(value) ? lbCompact.format(value) : '—'
    const lbExact = value => lbKnown(value) ? value.toLocaleString() : '—'
    const lbTime = value => {
      const at = Date.parse(value ?? '')
      return Number.isFinite(at) ? new Date(at).toLocaleString() : '—'
    }
    const lbFailure = (t, failure) => t(`lb.error.${failure.kind}`)
    // 按契约 409 表示没有删除；没收到明确答复时，结果未知。
    const lbDeleteText = (t, failure) => failure.kind === 'conflict' ? t('lb.delete.changed')
      : (['timeout', 'unavailable', 'unauthorized', 'unknown'].includes(failure.kind) ? t('lb.delete.unconfirmed') : t('lb.delete.failed')).replace('{reason}', lbFailure(t, failure))
    const lbActionText = (t, { action, failure }) => action === 'delete' ? lbDeleteText(t, failure) : action === 'logout' ? `${t('lb.error.logout')} ${lbFailure(t, failure)}`
      : action === 'cancel' ? `${t('lb.error.authCancel')} ${lbFailure(t, failure)}`
        // 设置类错误原样带上服务端提示，它会指出具体违反了哪条规则。
        : `${t('lb.error.settings')} ${failure.message !== '' && ['invalid', 'conflict'].includes(failure.kind)
          ? t('lb.error.server').replace('{message}', () => failure.message) : lbFailure(t, failure)}`
    const lbTrend = (t, value) => value === null ? ['—', t('lb.trend.none')]
      : value > 0 ? [`↑${value}`, t('lb.trend.up').replace('{n}', lbExact(value))]
        : value < 0 ? [`↓${-value}`, t('lb.trend.down').replace('{n}', lbExact(-value))] : ['0', t('lb.trend.flat')]
    const lbVerifyUrl = value => {
      try {
        const url = new URL(String(value ?? ''))
        return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined
      } catch { return undefined }
    }

    /** 到 at 为止的剩余秒数；没有可倒数的就不开计时器。 */
    function useLeaderboardCountdown(at) {
      const [now, setNow] = useState(() => Date.now())
      useEffect(() => {
        if (at === null) return undefined
        setNow(Date.now())
        const timer = setInterval(() => {
          setNow(Date.now())
          if (Date.now() >= at) clearInterval(timer)
        }, 1000)
        return () => clearInterval(timer)
      }, [at])
      return at === null ? 0 : Math.max(0, Math.ceil((at - now) / 1000))
    }

    function LeaderboardRetry({ t, failure, onRetry }) {
      const left = useLeaderboardCountdown(failure?.retryAt ?? null)
      return h(Button, { disabled: left > 0, onClick: onRetry }, left > 0 ? t('lb.common.retryIn').replace('{n}', left) : t('lb.common.retry'))
    }

    function LeaderboardProblem({ t, title, failure, onRetry }) {
      return h('div', { className: 'ofm_callout ofm_error', role: 'alert' },
        h('div', { style: { flex: 1 } }, title === undefined ? null : h('b', null, title), failure ? h('div', null, lbFailure(t, failure)) : null),
        h(LeaderboardRetry, { t, failure, onRetry }))
    }

    function LeaderboardActionError({ t, error, onDismiss }) {
      const left = useLeaderboardCountdown(error.failure.retryAt)
      return h('div', { className: 'ofm_callout ofm_error', role: 'alert' },
        h('div', { style: { flex: 1 } }, lbActionText(t, error), left > 0 ? ` ${t('lb.common.retryIn').replace('{n}', left)}` : null),
        h(Button, { kind: 'ghost', onClick: onDismiss }, t('lb.common.dismiss')))
    }

    /** 正在核实或修改授权时，数据已从页面撤下。 */
    const lbChecking = state => state.loading || state.busy !== ''

    const LeaderboardSkeleton = ({ label, height }) => h('div', { className: 'ofm_skel', role: 'status', 'aria-label': label, style: { minHeight: height } })

    /** 纯 CSS 柱图。未知的一天不画柱子，0 画一条细线，两者能分清。 */
    function LeaderboardBars({ rows, valueOf, title, empty, labels }) {
      const values = rows.map(valueOf)
      if (!values.some(lbKnown)) return h('p', { className: 'ofm_note' }, empty)
      const peak = Math.max(1, ...values.filter(lbKnown))
      return h('div', null,
        h('div', { className: 'ofm_lb_bars', role: 'img', 'aria-label': title }, rows.map((row, index) => h('span', {
          key: row.day, title: `${row.day} · ${lbExact(values[index])}`,
        }, lbKnown(values[index]) ? h('i', { style: { height: `${Math.max(2, 100 * values[index] / peak)}%` } }) : null))),
        h('div', { className: 'ofm_lb_axis', 'aria-hidden': 'true' }, (labels === 'ends' ? [rows[0], rows[rows.length - 1]] : rows)
          .map((row, index) => h('span', { key: index }, row.day.slice(5).replace('-', '/')))))
    }

    function LeaderboardShares({ title, value, empty }) {
      const rows = leaderboardRows(value)
      return h('div', { className: 'ofm_card ofm_lb_viz' }, h('h4', null, title),
        rows.length === 0 ? h('p', { className: 'ofm_note' }, empty) : rows.map((row, index) => h('div', { key: index, className: 'ofm_lb_share' },
          h('span', { title: leaderboardName(row.name) }, leaderboardName(row.name)),
          h('b', { title: lbExact(row.tokens) }, lbKnown(row.share) ? `${Math.round(row.share * 1000) / 10}%` : '—'),
          h('span', { className: 'ofm_lb_track' }, h('i', { style: { width: `${lbKnown(row.share) ? row.share * 100 : 0}%` } })))))
    }

    function LeaderboardOverview({ t, state, onRetry }) {
      const { data, loading, error } = state.overview
      if (!data) {
        return loading || lbChecking(state) ? h(LeaderboardSkeleton, { label: t('lb.loading.overview'), height: 180 })
          : h(LeaderboardProblem, { t, title: t('lb.hero.unavailable'), failure: error, onRetry })
      }
      const { today, trend7d, growth30d, split } = data
      const latest = growth30d[growth30d.length - 1]?.contributors
      const total = lbKnown(split.input) && lbKnown(split.output) ? split.input + split.output : 0
      const series = (rows, valueOf) => rows.map(row => `${row.day} ${lbExact(valueOf(row))}`).join('; ')
      return h(Fragment, null,
        error ? h(LeaderboardProblem, { t, failure: error, onRetry }) : null,
        h('div', { className: 'ofm_kpis' },
          h(KpiCard, { label: t('lb.hero.todayTokens'), value: lbNumber(today.tokens), sub: `${lbExact(today.tokens)} ${t('lb.unit.tokens')}` }),
          h(KpiCard, { label: t('lb.hero.public'), value: lbExact(today.publicContributors) }),
          h(KpiCard, { label: t('lb.hero.anonymous'), value: lbExact(today.anonymousContributors) })),
        h('div', { className: 'ofm_lb_vizzes' },
          h('div', { className: 'ofm_card ofm_lb_viz' }, h('h4', null, t('lb.hero.trend7d')),
            h(LeaderboardBars, { rows: trend7d, valueOf: row => row.tokens, empty: t('lb.hero.noData'),
              title: t('lb.hero.trendAria').replace('{values}', series(trend7d, row => row.tokens)) })),
          h('div', { className: 'ofm_card ofm_lb_viz' }, h('h4', null, t('lb.hero.growth30d'),
            lbKnown(latest) ? h('span', { className: 'ofm_note' }, t('lb.hero.latest').replace('{n}', lbExact(latest))) : null),
          h(LeaderboardBars, { rows: growth30d, valueOf: row => row.contributors, empty: t('lb.hero.noData'), labels: 'ends',
            title: t('lb.hero.growthAria').replace('{values}', series(growth30d, row => row.contributors)) })),
          h(LeaderboardShares, { title: t('lb.hero.modelShare'), value: data.modelShare, empty: t('lb.hero.noData') }),
          h(LeaderboardShares, { title: t('lb.hero.channelShare'), value: data.channelShare, empty: t('lb.hero.noData') }),
          h('div', { className: 'ofm_card ofm_lb_viz' }, h('h4', null, t('lb.hero.split')),
            total > 0 ? h('div', { className: 'ofm_lb_split', 'aria-hidden': 'true' },
              h('i', { style: { width: `${100 * split.input / total}%` } }), h('i', { style: { width: `${100 * split.output / total}%` } })) : null,
            split.input === null && split.output === null ? h('p', { className: 'ofm_note' }, t('lb.hero.noData'))
              : h('div', { className: 'ofm_lb_facts' },
                h('div', null, h('span', null, t('lb.hero.input')), h('b', { title: lbExact(split.input) }, lbNumber(split.input))),
                h('div', null, h('span', null, t('lb.hero.output')), h('b', { title: lbExact(split.output) }, lbNumber(split.output)))))),
        h('p', { className: 'ofm_note' }, t('lb.hero.generated').replace('{time}', lbTime(data.generatedAt))))
    }

    function LeaderboardRank({ t, state, onRetry }) {
      const { data, loading, error } = state.rank
      const hidden = state.user?.public !== true
      return h('section', { className: 'ofm_card' },
        h('h3', null, t('lb.rank.title').replace('{period}', t(LB_PERIOD_KEY[state.period]))),
        !data ? loading || lbChecking(state) ? h(LeaderboardSkeleton, { label: t('lb.loading.rank'), height: 62 })
          : h(LeaderboardProblem, { t, title: t('lb.rank.unavailable'), failure: error, onRetry })
          : data.public !== true ? h('div', null, h('b', null, hidden ? t('lb.rank.notPublic') : t('lb.rank.none')),
            h('p', { className: 'ofm_note' }, hidden ? t('lb.rank.notPublicHint') : t('lb.rank.noneHint')))
            : h('div', { className: 'ofm_lb_rankrow' },
              h('div', null, h('strong', { className: 'ofm_lb_bigrank' }, `#${lbExact(data.rank)}`),
                h('span', { className: 'ofm_note' }, t('lb.rank.participants').replace('{n}', lbExact(data.participants)))),
              h('div', { className: 'ofm_lb_facts' },
                h('div', null, h('span', null, t('lb.col.tokens')), h('b', { title: lbExact(data.tokens) }, lbNumber(data.tokens))),
                h('div', null, h('span', null, t('lb.rank.requests')), h('b', null, lbExact(data.requests))))))
    }

    const lbName = (t, entry) => String(entry.nickname ?? '').trim() || t('lb.common.unknown')
    const lbChannel = entry => leaderboardName(entry.topChannel).toUpperCase()

    function LeaderboardPodium({ t, entries }) {
      return h('ol', { className: 'ofm_lb_podium' }, entries.map((entry, index) => {
        const [mark, label] = lbTrend(t, entry.trend)
        return h('li', { key: index, className: `ofm_card ofm_lb_podiumcard ${LB_PLACE[index]}` },
          h('div', { className: 'ofm_lb_cardhead' }, h('span', { className: 'ofm_lb_medal' }, `#${lbExact(entry.rank)}`),
            h('span', { className: 'ofm_note', title: label, 'aria-label': label, role: 'img' }, mark)),
          h('strong', { className: 'ofm_lb_name', title: lbName(t, entry) }, lbName(t, entry)),
          h('div', null, h('b', { className: 'ofm_lb_tokens', title: lbExact(entry.tokens) }, lbNumber(entry.tokens)), ` ${t('lb.unit.tokens')}`),
          h('div', { className: 'ofm_lb_facts' },
            h('div', null, h('span', null, t('lb.col.requests')), h('b', null, lbExact(entry.requests))),
            h('div', null, h('span', null, t('lb.col.topModel')), h('b', { title: leaderboardName(entry.topModel) }, leaderboardName(entry.topModel))),
            h('div', null, h('span', null, t('lb.col.topChannel')), h('b', null, lbChannel(entry)))))
      }))
    }

    function LeaderboardRows({ t, entries }) {
      return h('div', { className: 'ofm_tablewrap', tabIndex: 0, role: 'region', 'aria-label': t('lb.board.title') }, h('table', { className: 'ofm_table' },
        h('thead', null, h('tr', null, [t('lb.col.rank'), t('lb.col.contributor'), t('lb.col.tokens'), t('lb.col.requests'), t('lb.col.topModel'), t('lb.col.topChannel'), t('lb.col.trend')]
          .map(label => h('th', { key: label, scope: 'col' }, label)))),
        h('tbody', null, entries.map((entry, index) => {
          const [mark, label] = lbTrend(t, entry.trend)
          return h('tr', { key: `${entry.rank}:${index}` },
            h('td', null, `#${lbExact(entry.rank)}`),
            h('td', { title: lbName(t, entry) }, lbName(t, entry)),
            h('td', { title: lbExact(entry.tokens) }, lbNumber(entry.tokens)),
            h('td', null, lbExact(entry.requests)),
            h('td', { title: leaderboardName(entry.topModel) }, leaderboardName(entry.topModel)),
            h('td', null, lbChannel(entry)),
            h('td', { title: label }, mark))
        }))))
    }

    function LeaderboardBoard({ t, state, session, onRetry }) {
      const { data, loading, error } = state.top
      const entries = leaderboardRows(data?.entries)
      const podium = entries.length >= 3 ? entries.slice(0, 3) : []
      const rest = entries.slice(podium.length)
      return h(Section, { title: t('lb.board.title'), hint: t('lb.board.sub') },
        h('div', { className: 'ofm_lb_board' },
          h('div', { className: 'ofm_row' },
            h('div', { className: 'ofm_seg', role: 'group', 'aria-label': t('lb.tabs.period') }, LEADERBOARD_PERIODS.map(value => h('button', {
              key: value, type: 'button', 'aria-pressed': state.period === value ? 'true' : 'false', onClick: () => session.setPeriod(value),
            }, t(LB_PERIOD_KEY[value])))),
            data ? h('span', { className: 'ofm_note' }, t('lb.board.count').replace('{n}', lbExact(entries.length))) : null),
          !data ? loading || lbChecking(state) ? h(LeaderboardSkeleton, { label: t('lb.loading.board'), height: 260 })
            : h(LeaderboardProblem, { t, title: t('lb.board.unavailable'), failure: error, onRetry })
            : h(Fragment, null,
              error ? h(LeaderboardProblem, { t, failure: error, onRetry }) : null,
              entries.length === 0 ? h('div', { className: 'ofm_card' }, h('b', null, t('lb.board.emptyTitle')), h('p', { className: 'ofm_note' }, t('lb.board.emptyCopy'))) : null,
              podium.length > 0 ? h(LeaderboardPodium, { t, entries: podium }) : null,
              rest.length > 0 ? h(LeaderboardRows, { t, entries: rest }) : null,
              h('p', { className: 'ofm_note' }, t('lb.board.generated').replace('{time}', lbTime(data.generatedAt))))))
    }

    const LeaderboardScope = ({ t }) => h('div', { className: 'ofm_lb_scope' }, h('h3', null, t('lb.scope.title')),
      h('ul', null, h('li', null, t('lb.scope.collect')), h('li', null, t('lb.scope.public')), h('li', null, t('lb.scope.never')), h('li', null, t('lb.scope.leave'))))

    /** 登录码留在页面上，由用户自己复制并打开 GitHub，不自动弹窗盖住它。 */
    function LeaderboardDevice({ t, login, session }) {
      const [copied, setCopied] = useState('')
      const left = useLeaderboardCountdown(login.deadline)
      const retry = useLeaderboardCountdown(login.retryAt)
      useEffect(() => {
        if (copied !== 'done') return undefined
        const timer = setTimeout(() => setCopied(''), 2000)
        return () => clearTimeout(timer)
      }, [copied])
      const url = lbVerifyUrl(login.device.verificationUri)
      return h('div', { className: 'ofm_lb_device' },
        h('span', { className: 'ofm_note' }, t('lb.auth.codeLabel')),
        h('code', { className: 'ofm_lb_code' }, login.device.userCode),
        h('div', { className: 'ofm_row' },
          h(Button, { onClick: () => copy(login.device.userCode, ok => setCopied(ok ? 'done' : 'failed')) }, copied === 'done' ? t('lb.auth.copied') : t('lb.auth.copyCode')),
          url ? h('a', { className: 'ofm_btn primary ofm_lb_open', href: url, target: '_blank', rel: 'noopener noreferrer' }, t('lb.auth.open'))
            : h('span', { className: 'ofm_note' }, t('lb.auth.openFallback'))),
        copied === 'failed' ? h('p', { className: 'ofm_lb_bad', role: 'alert' }, t('lb.auth.copyFailed')) : null,
        h('p', { className: 'ofm_note' }, t('lb.auth.codeHint')),
        h('div', { className: 'ofm_row' },
          h('span', { className: 'ofm_note', role: 'status' }, login.error && retry > 0
            ? (login.error.kind === 'rateLimited' ? t('lb.auth.limited') : t('lb.auth.retrying')).replace('{n}', retry) : t('lb.auth.waiting')),
          h('span', { className: 'ofm_note' }, t('lb.auth.remaining').replace('{time}', `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`)),
          h(Button, { kind: 'ghost', onClick: () => session.cancelLogin() }, t('lb.auth.cancel'))))
    }

    function LeaderboardLogin({ t, state, session }) {
      const { login } = state
      const left = useLeaderboardCountdown(login.retryAt)
      const starting = login.phase === 'starting'
      const ended = !starting && login.phase !== 'idle' && login.phase !== 'waiting'
      return h('div', { className: 'ofm_card ofm_lb_gate' },
        h('div', { className: 'ofm_lb_gatemain' },
          h('h3', null, t('lb.gate.title')), h('p', null, t('lb.gate.copy')),
          h('div', { className: 'ofm_callout' }, t('lb.auth.sameAccount')),
          login.phase === 'waiting' ? h(LeaderboardDevice, { key: login.device.userCode, t, login, session })
            : h(Fragment, null,
              ended ? h('div', { role: 'alert' }, h('b', null, t(`lb.auth.${login.phase}`)),
                h('p', { className: 'ofm_note' }, login.error ? lbFailure(t, login.error) : t(`lb.auth.${login.phase}Hint`))) : null,
              h(Button, { kind: 'primary', busy: starting, disabled: left > 0 || state.busy !== '', onClick: () => session.startLogin() },
                starting ? t('lb.auth.starting') : left > 0 ? t('lb.common.retryIn').replace('{n}', left) : ended ? t('lb.auth.again') : t('lb.auth.signIn'))),
          h('p', { className: 'ofm_note' }, t('lb.auth.security'))),
        h(LeaderboardScope, { t }))
    }

    /** 弹窗由登录会话掌管，页面上换成另一次登录时会自己关掉。 */
    function LeaderboardDelete({ t, state, session }) {
      const dialog = useRef(null)
      const busy = state.busy === 'delete'
      const failure = state.actionError?.action === 'delete' ? state.actionError.failure : null
      const left = useLeaderboardCountdown(failure?.retryAt ?? null)
      useEffect(() => {
        const node = dialog.current
        // 取消是第一个按钮，默认焦点落在它上面。
        node?.querySelector('button')?.focus()
        const keydown = event => {
          if (event.key !== 'Escape' || [...document.querySelectorAll('.ofm_scrim [aria-modal="true"]')].at(-1) !== node) return
          event.preventDefault()
          event.stopImmediatePropagation()
          session.closeDelete()
        }
        window.addEventListener('keydown', keydown, true)
        return () => window.removeEventListener('keydown', keydown, true)
      }, [])
      return ReactDOM.createPortal(h('div', { className: 'ofm_scrim' },
        h('div', { ref: dialog, className: 'ofm_modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('lb.delete.title'), tabIndex: -1 },
          h('div', { className: 'ofm_modalhead' }, t('lb.delete.title')),
          h('div', { className: 'ofm_modalbody' }, h('p', null, t('lb.delete.copy')),
            failure ? h('p', { className: 'ofm_lb_bad', role: 'alert' }, lbDeleteText(t, failure)) : null),
          h('div', { className: 'ofm_modalfoot' },
            h(Button, { disabled: busy, onClick: session.closeDelete }, t('lb.common.cancel')),
            h(Button, { kind: 'ofm_lb_danger', busy, disabled: left > 0 || state.loading, onClick: () => session.deleteAccount() },
              busy ? t('lb.delete.busy') : left > 0 ? t('lb.common.retryIn').replace('{n}', left) : t('lb.delete.confirm'))))), document.body)
    }

    function LeaderboardSettings({ t, state, session }) {
      const { user } = state
      const saved = user.nickname ?? ''
      const [draft, setDraft] = useState(saved)
      useEffect(() => setDraft(saved), [saved])
      const busy = lbChecking(state)
      const issue = draft === '' ? null : leaderboardNicknameIssue(draft)
      const keep = draft === '' && user.public
      const canPublish = user.contribute && draft !== '' && issue === null
      const nicknameOff = busy || issue !== null || keep || draft === saved
      return h(Section, { title: t('lb.account.title') },
        h('div', { className: 'ofm_card ofm_lb_settings' },
          h('div', { className: 'ofm_lb_cardhead' }, h('strong', { className: 'ofm_lb_name' }, saved || t('lb.account.member')),
            h(Pill, { tone: user.contribute ? 'ok' : undefined }, user.public ? t('lb.account.statePublic') : user.contribute ? t('lb.account.stateAnonymous') : t('lb.account.stateOff'))),
          h('div', null, h(Switch, { label: t('lb.account.contribute'), checked: user.contribute, disabled: busy, busy: state.busy === 'contribute', onChange: () => session.setContribute(!user.contribute) }),
            h('p', { className: 'ofm_note' }, t('lb.account.contributeHint'))),
          h('div', null, h(Switch, { label: t('lb.account.public'), checked: user.public, disabled: busy || (!user.public && !canPublish), busy: state.busy === 'public', onChange: () => session.setPublic(!user.public, draft) }),
            h('p', { className: 'ofm_note' }, user.public || canPublish ? t('lb.account.publicHint') : t('lb.account.publicBlocked'))),
          h('form', { className: 'ofm_lb_field', onSubmit: event => { event.preventDefault(); if (!nicknameOff) void session.saveNickname(draft) } },
            h('label', null, h('span', null, t('lb.account.nickname')),
              h('input', {
                className: 'ofm_input', value: draft, disabled: state.busy !== '', autoComplete: 'off', spellCheck: false, placeholder: t('lb.account.nicknamePlaceholder'),
                'aria-invalid': issue !== null || keep ? 'true' : undefined, 'aria-describedby': 'ofm-lb-nickname-hint', onChange: event => setDraft(event.target.value),
              })),
            h('p', { id: 'ofm-lb-nickname-hint', className: issue !== null || keep ? 'ofm_lb_bad' : 'ofm_note' },
              keep ? t('lb.account.nicknameKeep') : issue !== null ? t(LB_ISSUE_KEY[issue]) : t('lb.account.nicknameHint')),
            h(Button, { disabled: nicknameOff, busy: state.busy === 'nickname', onClick: () => session.saveNickname(draft) },
              state.busy === 'nickname' ? t('lb.account.saving') : t('lb.account.save'))),
          h('div', { className: 'ofm_lb_exit' },
            h(Button, { disabled: busy, onClick: () => session.logout() }, t('lb.account.logout')),
            h('p', { className: 'ofm_note' }, t('lb.account.deleteHint')),
            h(Button, { kind: 'ofm_lb_dangerline', disabled: busy, onClick: session.askDelete }, t('lb.account.delete')))))
    }

    function LeaderboardPage(props) {
      const { t } = props
      const session = useMemo(() => createLeaderboardSession({
        limits: LB_LIMITS,
        call: (path, body, { signal, timeoutMs }) => body === undefined
          ? api(`/leaderboard${path}`, { signal, timeout: timeoutMs }) : post(`/leaderboard${path}`, body, timeoutMs),
      }), [])
      const [state, setState] = useState(session.getState)
      useEffect(() => {
        const stop = session.subscribe(() => setState(session.getState()))
        const visible = () => { if (!document.hidden) session.visible() }
        document.addEventListener('visibilitychange', visible)
        session.open()
        return () => { stop(); document.removeEventListener('visibilitychange', visible); session.close() }
      }, [session])
      const { view, busy, notice, actionError } = state
      const refresh = () => session.refresh()
      const refreshing = state.loading || state.top.loading || state.rank.loading || state.overview.loading
      return h('div', { className: 'ofm_page ofm_lb', 'data-view': view },
        h(PageHero, { title: t('lb.title'), sub: t('lb.sub') },
          h('div', { className: 'ofm_lb_refresh' }, h(Button, { disabled: refreshing || busy !== '', onClick: refresh }, refreshing ? t('lb.refreshing') : t('lb.refresh')))),
        notice === '' ? null : h('div', { className: 'ofm_callout ofm_lb_notice', role: 'status' },
          h('div', { style: { flex: 1 } }, t(`lb.notice.${notice}`)), h(Button, { kind: 'ghost', onClick: session.dismiss }, t('lb.common.dismiss'))),
        actionError === null || state.deletion !== null ? null : h(LeaderboardActionError, { t, error: actionError, onDismiss: session.dismiss }),
        state.statusError ? h(LeaderboardProblem, { t, title: view === 'unavailable' ? t('lb.unavailable.title') : undefined, failure: state.statusError, onRetry: refresh }) : null,
        view === 'loading' ? h(LeaderboardSkeleton, { label: t('lb.loading.status'), height: 180 }) : null,
        view === 'signed-out' ? h(LeaderboardLogin, { t, state, session }) : null,
        view !== 'idle' && view !== 'active' ? null : h('div', { className: 'ofm_lb_layout' },
          h('div', { className: 'ofm_lb_main' }, view === 'idle'
            ? h('div', { className: 'ofm_card ofm_lb_gate' },
              h('div', { className: 'ofm_lb_gatemain' }, h('h3', null, t('lb.join.title')), h('p', null, t('lb.join.copy')),
                h(Button, { kind: 'primary', disabled: lbChecking(state), busy: busy === 'contribute', onClick: () => session.setContribute(true) }, t('lb.join.action')),
                h('p', { className: 'ofm_note' }, t('lb.join.wait'))),
              h(LeaderboardScope, { t }))
            : h(Fragment, null,
              h(LeaderboardRank, { t, state, onRetry: refresh }),
              h(Section, { title: t('lb.hero.title') }, h(LeaderboardOverview, { t, state, onRetry: refresh })),
              h(LeaderboardBoard, { t, state, session, onRetry: refresh }))),
          h('aside', { className: 'ofm_lb_side' }, h(LeaderboardSettings, { key: state.sessionVersion, t, state, session }))),
        state.deletion === null ? null : h(LeaderboardDelete, { t, state, session }))
    }
