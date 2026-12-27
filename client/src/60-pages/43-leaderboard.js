    // ── 排行榜 ────────────────────────────────────────────────────────────────
    // 公共榜单只读服务端 DTO；个人面板只读本机账本。两者都不把令牌带进浏览器，
    // 也不把未知值画成 0：缺字段一律显示 —。
    const LB_PERIODS = ['today', 'yesterday', 'week', 'month', 'all']
    const LB_PERIOD_KEY = { today: 'lb.period.today', yesterday: 'lb.period.yesterday', week: 'lb.period.week', month: 'lb.period.month', all: 'lb.period.all' }
    const LB_MEDAL = ['ofm_lb_rank_1', 'ofm_lb_rank_2', 'ofm_lb_rank_3']
    const LB_EMPTY_FORM = { contribute: false, public: false, nickname: '' }
    const lbCompact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 })
    const lbNumber = value => value === null || value === undefined || value === '' ? '—'
      : Number.isFinite(Number(value)) ? lbCompact.format(Number(value)) : '—'
    const lbExact = value => value === null || value === undefined || value === '' ? '—'
      : Number.isFinite(Number(value)) ? Number(value).toLocaleString() : '—'
    const lbShare = value => Number.isFinite(Number(value)) ? `${Math.round(Number(value) * 1000) / 10}%` : '—'
    const lbTime = value => {
      const at = typeof value === 'number' ? value : Date.parse(String(value ?? ''))
      return Number.isFinite(at) && at > 0 ? new Date(at).toLocaleString() : '—'
    }
    const lbHttpUrl = value => {
      try {
        const url = new URL(String(value ?? ''))
        return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined
      } catch { return undefined }
    }
    const lbFailure = (t, error, fallback) => {
      const message = String(error?.message ?? error ?? '')
      if (error?.name === 'TimeoutError' || /timed out/i.test(message)) return t('lb.error.timeout')
      if (error?.status === 503 || /HTTP 503/.test(message)) return t('lb.error.unavailable')
      if (error?.status === 401 || /HTTP 401/.test(message)) return t('lb.auth.failedHint')
      if (/^HTTP \d{3}$/.test(message)) return fallback
      return message || fallback
    }
    const lbEntryName = (entry, t) => String(entry?.nickname ?? entry?.name ?? '').trim() || t('lb.common.unknown')
    const lbTrend = value => value === null || value === undefined ? '—' : value > 0 ? `↑${value}` : value < 0 ? `↓${Math.abs(value)}` : '·'
    const lbNicknameIssue = value => {
      const text = String(value ?? '')
      const length = Array.from(text).length
      if (length === 0) return 'short'
      if (text !== text.trim()) return 'format'
      if (/[\u0000-\u001f\u007f-\u009f]/u.test(text) || text.includes('@') || text.includes('://') || /www\./iu.test(text)) return 'format'
      return length < 2 ? 'short' : length > 24 ? 'long' : null
    }
    const lbNicknameText = (t, issue) => issue === 'short' ? t('lb.account.nicknameShort')
      : issue === 'long' ? t('lb.account.nicknameLong')
        : issue === 'format' ? t('lb.account.nicknameFormat') : ''

    /** 一页三份公共读 + 一份本机个人汇总。quiet 保留旧数据，首次失败才显示错误。 */
    function useLeaderboardResource(makeLoader, deps) {
      const loader = useRef(makeLoader)
      loader.current = makeLoader
      const [state, setState] = useState({ status: 'loading', data: undefined, error: undefined })
      const owner = useRef(0)
      const load = useCallback(async (quiet = false) => {
        const started = ++owner.current
        if (!quiet) setState(current => ({ ...current, status: current.data === undefined ? 'loading' : 'ready' }))
        try {
          const data = await loader.current()
          if (started === owner.current) { setState({ status: 'ready', data, error: undefined }); return true }
          return false
        } catch (error) {
          if (started !== owner.current) return false
          setState(current => ({ ...current, status: current.data === undefined ? 'error' : 'ready', error }))
          return false
        }
      }, deps)
      useEffect(() => {
        setState({ status: 'loading', data: undefined, error: undefined })
        void load()
        return () => { owner.current++ }
      }, [load])
      return { ...state, reload: load }
    }

    /** CSS bars only; no plotting dependency. */
    function LeaderboardBars({ rows, valueOf, labelOf, title, empty }) {
      if (!rows?.length) return h('p', { className: 'ofm_note' }, empty)
      const peak = Math.max(1, ...rows.map(row => Number(valueOf(row)) || 0))
      return h('div', { className: 'ofm_lb_chart', role: 'img', 'aria-label': title },
        h('div', { className: 'ofm_lb_bars', style: { display: 'flex', alignItems: 'flex-end', gap: 5, height: 112 } },
          rows.map((row, index) => h('div', {
            key: `${labelOf(row)}-${index}`, className: 'ofm_lb_bar',
            title: `${labelOf(row)} · ${lbExact(valueOf(row))}`,
            style: { flex: 1, minWidth: 0, height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' },
          },
          h('i', { style: {
            display: 'block', borderRadius: 4, background: 'var(--dsw-alias-state-business-primary)',
            height: (Number(valueOf(row)) || 0) > 0 ? `${Math.max(2, 100 * (Number(valueOf(row)) || 0) / peak)}%` : '0%',
          } }),
          h('span', { className: 'ofm_note', style: { fontSize: 9, textAlign: 'center', whiteSpace: 'nowrap' } }, labelOf(row))))))
    }

    function LeaderboardSpark({ values, title, empty }) {
      if (!values?.length) return h('p', { className: 'ofm_note' }, empty)
      const width = 320
      const height = 86
      const pad = 5
      const peak = Math.max(1, ...values)
      const points = values.map((value, index) => [
        pad + index * (width - pad * 2) / Math.max(1, values.length - 1),
        height - pad - (Math.max(0, Number(value) || 0) / peak) * (height - pad * 2),
      ])
      const line = points.map(([x, y], index) => `${index ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join(' ')
      const last = points[points.length - 1][0].toFixed(1)
      const first = points[0][0].toFixed(1)
      return h('svg', {
        className: 'ofm_lb_spark', viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: 'none',
        role: 'img', 'aria-label': title, style: { width: '100%', height: 86 },
      },
      h('path', { d: `${line} L${last} ${height - pad} L${first} ${height - pad} Z`, fill: 'var(--dsw-alias-state-business-primary)', opacity: 0.12 }),
      h('path', { d: line, fill: 'none', stroke: 'var(--dsw-alias-state-business-primary)', strokeWidth: 2, vectorEffect: 'non-scaling-stroke' }))
    }

    function LeaderboardShare({ title, hint, rows, empty }) {
      const visible = (rows ?? []).slice(0, 9)
      return h('div', { className: 'ofm_lb_share' },
        h('div', { className: 'ofm_lb_vizhead' }, h('h4', null, title), hint ? h('span', { className: 'ofm_note' }, hint) : null),
        visible.length === 0 ? h('p', { className: 'ofm_note' }, empty)
          : visible.map(row => h('div', { key: row.name, className: 'ofm_lb_sharerow' },
            h('span', { title: row.name }, row.name),
            h('span', { className: 'ofm_lb_track' }, h('i', { style: { width: `${Math.max(0, Math.min(100, Number(row.share) * 100 || 0))}%` } })),
            h('b', null, lbShare(row.share)))))
    }

    function LeaderboardPodium({ t, entries, mine }) {
      const order = [entries[1], entries[0], entries[2]].filter(Boolean)
      return h('div', { className: 'ofm_lb_podium' }, order.map(entry => h('article', {
        key: entry.rank, className: `ofm_card ofm_lb_podiumcard ${LB_MEDAL[entry.rank - 1] ?? ''}`,
      },
      h('div', { className: 'ofm_lb_podiumtop' },
        h('span', { className: 'ofm_lb_place' }, `#${entry.rank}`),
        h('span', { className: 'ofm_note', title: t('lb.col.trend') }, lbTrend(entry.trend))),
      h('strong', { className: 'ofm_lb_podiumname' }, lbEntryName(entry, t)),
      mine(entry) ? h('span', { className: 'ofm_lb_you' }, t('lb.board.you')) : null,
      h('div', { className: 'ofm_lb_podiumtokens' }, h('b', null, lbNumber(entry.tokens)), h('span', { className: 'ofm_note' }, t('lb.unit.tokens'))))))
    }

    function LeaderboardRows({ t, entries, mine }) {
      if (!entries.length) return null
      return h('div', { className: 'ofm_tablewrap' }, h('table', { className: 'ofm_table' },
        h('thead', null, h('tr', null,
          h('th', { key: 'rank' }, t('lb.col.rank')),
          h('th', { key: 'name' }, t('lb.col.contributor')),
          h('th', { key: 'tokens' }, t('lb.col.tokens')),
          h('th', { key: 'trend' }, t('lb.col.trend')))),
        h('tbody', null, entries.map(entry => h('tr', { key: entry.rank, className: mine(entry) ? 'ofm_lb_mine' : '' },
          h('td', { className: 'ofm_num' }, `#${entry.rank}`),
          h('td', null, lbEntryName(entry, t), mine(entry) ? h('span', { className: 'ofm_lb_you' }, t('lb.board.you')) : null),
          h('td', { className: 'ofm_num', title: lbExact(entry.tokens) }, lbNumber(entry.tokens)),
          h('td', { className: 'ofm_num' }, lbTrend(entry.trend)))))))
    }

    function LeaderboardOverview({ t, overview }) {
      const data = overview.data
      if (overview.status === 'loading' && !data) {
        return h('div', { className: 'ofm_kpis' }, [0, 1, 2].map(index =>
          h('div', { key: index, className: 'ofm_skel', style: { minHeight: 92 } })))
      }
      if (!data) {
        return h('div', { className: 'ofm_callout ofm_error', role: 'alert' },
          h('div', { style: { flex: 1 } }, h('b', null, t('lb.hero.unavailable')), h('div', null, lbFailure(t, overview.error, t('lb.error.overview')))),
          h(Button, { kind: 'ghost', onClick: () => void overview.reload() }, t('lb.common.retry')))
      }
      const today = data.today ?? {}
      const trend = data.trend7d ?? []
      const growth = data.growth30d ?? []
      const split = data.split ?? { input: 0, output: 0 }
      const trendTotal = trend.reduce((sum, row) => sum + (Number(row.tokens) || 0), 0)
      const growthValues = growth.map(row => Number(row.contributors) || 0)
      const growthLast = growthValues[growthValues.length - 1] ?? 0
      const splitTotal = (Number(split.input) || 0) + (Number(split.output) || 0)
      return h(Fragment, null,
        h('div', { className: 'ofm_kpis' },
          h(KpiCard, { label: t('lb.hero.todayTokens'), value: lbNumber(today.tokens), sub: t('lb.hero.tokenExact').replace('{n}', lbExact(today.tokens)) }),
          h(KpiCard, { label: t('lb.hero.public'), value: lbExact(today.publicContributors) }),
          h(KpiCard, { label: t('lb.hero.anonymous'), value: lbExact(today.anonymousContributors) })),
        h('div', { className: 'ofm_lb_viz' },
          h('div', { className: 'ofm_card ofm_lb_vizcard' },
            h('div', { className: 'ofm_lb_vizhead' }, h('h4', null, t('lb.hero.trend7d')), h('span', { className: 'ofm_note' }, t('lb.hero.trendTotal').replace('{n}', lbNumber(trendTotal)))),
            h(LeaderboardBars, {
              rows: trend, valueOf: row => row.tokens, labelOf: row => String(row.day ?? '').slice(5),
              title: t('lb.hero.trendAria').replace('{values}', trend.map(row => `${row.day} ${lbExact(row.tokens)}`).join('; ')),
              empty: t('lb.hero.noData'),
            })),
          h('div', { className: 'ofm_card ofm_lb_vizcard' },
            h('div', { className: 'ofm_lb_vizhead' }, h('h4', null, t('lb.hero.growth30d')), h('span', { className: 'ofm_note' }, t('lb.hero.growthDelta').replace('{n}', lbExact(Math.max(0, growthLast - (growthValues[0] ?? 0)))))),
            h(LeaderboardSpark, {
              values: growthValues,
              title: t('lb.hero.growthAria').replace('{from}', growth[0]?.day ?? '—').replace('{to}', growth[growth.length - 1]?.day ?? '—').replace('{n}', lbExact(growthLast)),
              empty: t('lb.hero.noData'),
            }),
            h('p', { className: 'ofm_note' }, `${t('lb.hero.contributors')} ${lbExact(growthLast)}`)),
          h('div', { className: 'ofm_card ofm_lb_vizcard' },
            h('div', { className: 'ofm_lb_vizhead' }, h('h4', null, t('lb.hero.split')), h('span', { className: 'ofm_note' }, t('lb.hero.splitSub'))),
            h('div', { className: 'ofm_lb_split' },
              h('div', { className: 'ofm_lb_splitbar' },
                h('i', { style: { width: splitTotal > 0 ? `${100 * Number(split.input) / splitTotal}%` : '0%' } }),
                h('i', { style: { width: splitTotal > 0 ? `${100 * Number(split.output) / splitTotal}%` : '0%' } }))),
            h('p', { className: 'ofm_note' }, `${t('lb.hero.input')} ${lbNumber(split.input)} · ${t('lb.hero.output')} ${lbNumber(split.output)}`))),
        h('p', { className: 'ofm_note' }, t('lb.hero.generated').replace('{time}', lbTime(data.generatedAt))),
        overview.error ? h('p', { className: 'ofm_note' }, lbFailure(t, overview.error, t('lb.error.overview'))) : null)
    }

    function LeaderboardRank({ t, status, me, period }) {
      const signedIn = status.data?.signedIn === true
      const data = me.data
      return h('section', { className: 'ofm_card ofm_lb_rank' },
        h('div', { className: 'ofm_lb_cardhead' },
          h('h3', null, t('lb.rank.kickerFor').replace('{period}', t(LB_PERIOD_KEY[period])))),
        me.status === 'loading' && !data ? h('div', { className: 'ofm_skel', style: { minHeight: 76 } })
          : me.error && !data ? h('p', { className: 'ofm_note' }, lbFailure(t, me.error, t('lb.rank.unavailable')))
            : !signedIn ? h('p', { className: 'ofm_note' }, t('lb.personal.lockedTitle'))
              : data?.public !== true ? h('p', { className: 'ofm_note' }, t('lb.rank.notPublic'))
                : data.rank === null || data.rank === undefined ? h('p', { className: 'ofm_note' }, t('lb.rank.noRank'))
                  : h(Fragment, null,
                    h('strong', { className: 'ofm_lb_bigrank' }, `#${data.rank}`),
                    h('p', { className: 'ofm_note' }, t('lb.rank.position').replace('{rank}', lbExact(data.rank)).replace('{total}', lbExact(data.participants)))),
        me.error && data ? h('p', { className: 'ofm_note' }, lbFailure(t, me.error, t('lb.rank.unavailable'))) : null)
    }

    function LeaderboardPersonal({ t, me }) {
      const data = me.data
      const personal = data?.personal
      if (me.status === 'loading' && !data) {
        return h(Section, { title: t('lb.personal.title'), hint: t('lb.personal.sub') },
          h('div', { className: 'ofm_skel', style: { minHeight: 180 } }))
      }
      if (!personal) {
        return h(Section, { title: t('lb.personal.title'), hint: t('lb.personal.sub') },
          h('div', { className: 'ofm_callout ofm_error', role: 'alert' },
            h('div', { style: { flex: 1 } }, h('b', null, t('lb.personal.unavailable')), h('div', null, lbFailure(t, me.error, t('lb.personal.unavailableHint')))),
            h(Button, { kind: 'ghost', onClick: () => void me.reload() }, t('lb.common.retry'))))
      }
      const totals = personal.totals ?? {}
      const days = personal.days ?? []
      const success = personal.success ?? {}
      const models = personal.models ?? []
      const hasUsage = Number(totals.all?.tokens) > 0 || Number(totals.all?.requests) > 0
      const successRate = success.rate === null || success.rate === undefined ? '—' : `${Math.round(Number(success.rate) * 1000) / 10}%`
      return h(Section, { title: t('lb.personal.title'), hint: t('lb.personal.sub') },
        h('div', { className: 'ofm_card ofm_lb_personal' },
          h('div', { className: 'ofm_lb_cardhead' },
            h('div', null, h('h3', null, t('lb.personal.kicker')), h('span', { className: 'ofm_note' }, t('lb.personal.asOf')
              .replace('{time}', lbTime(personal.asOf)).replace('{zone}', personal.timeZone ?? 'UTC+8'))),
            h('span', { className: 'ofm_lb_you' }, t('lb.personal.localOnly'))),
          h('div', { className: 'ofm_kpis' }, [
            ['today', t('lb.period.today')], ['week', t('lb.period.week')], ['month', t('lb.period.month')], ['all', t('lb.period.all')],
          ].map(([key, label]) => h('div', { key, className: 'ofm_kpi' },
            h('span', { className: 'ofm_kpilabel' }, label),
            h('b', { className: 'ofm_kpivalue' }, lbNumber(totals[key]?.tokens)),
            h('span', { className: 'ofm_kpisub' }, t('lb.personal.requests').replace('{n}', lbExact(totals[key]?.requests)))))),
          h('div', { className: 'ofm_lb_facts' },
            h('div', null, h('span', null, t('lb.personal.success')), h('b', null, successRate),
              h('small', null, t('lb.personal.successDetail').replace('{calls}', lbExact(success.calls)).replace('{failed}', lbExact(success.failed)))),
            h('div', null, h('span', null, t('lb.personal.topModel')), h('b', { title: personal.topModel?.name ?? '' }, personal.topModel?.name ?? '—'),
              h('small', null, personal.topModel ? t('lb.personal.topDetail').replace('{tokens}', lbNumber(personal.topModel.tokens)).replace('{calls}', lbExact(personal.topModel.calls)) : t('lb.personal.noUsage'))),
            h('div', null, h('span', null, t('lb.personal.topChannel')), h('b', { title: personal.topChannel?.name ?? '' }, personal.topChannel?.name ?? '—'),
              h('small', null, personal.topChannel ? t('lb.personal.topDetail').replace('{tokens}', lbNumber(personal.topChannel.tokens)).replace('{calls}', lbExact(personal.topChannel.calls)) : t('lb.personal.noUsage')))),
          personal.trustedDays === false ? h('p', { className: 'ofm_note' }, t('lb.personal.approximate')) : null,
          Number(personal.unknownCalls) > 0 ? h('p', { className: 'ofm_note' }, t('lb.personal.unknownCalls').replace('{n}', lbExact(personal.unknownCalls))) : null,
          h('h4', null, t('lb.personal.chartTitle')),
          h(LeaderboardBars, {
            rows: days, valueOf: day => day.tokens, labelOf: day => String(day.day ?? '').slice(5),
            title: t('lb.personal.chartAria').replace('{from}', days[0]?.day ?? '—').replace('{to}', days[days.length - 1]?.day ?? '—'),
            empty: t('lb.personal.chartEmpty'),
          }),
          hasUsage ? null : h('p', { className: 'ofm_note' }, t('lb.personal.chartEmpty')),
          h('div', { className: 'ofm_lb_sharegrid' },
            h(LeaderboardShare, { title: t('lb.personal.modelsTitle'), hint: t('lb.personal.modelsCount').replace('{n}', lbExact(models.length)), rows: models, empty: t('lb.personal.modelsEmpty') }),
            h(LeaderboardShare, { title: t('lb.personal.topChannel'), hint: t('lb.personal.localOnly'), rows: personal.channels, empty: t('lb.personal.noUsage') }))))
    }

    function LeaderboardLogin({ t, status, device, busy, onStart, onCancel }) {
      const configured = status.data?.configured !== false
      const localOnly = status.data?.localOnly === true
      const verifyUrl = device ? lbHttpUrl(device.verificationUri) : undefined
      return h(Section, { title: t('lb.auth.title'), hint: t('lb.auth.sub') },
        h('div', { className: 'ofm_card ofm_lb_account' },
          status.status === 'loading' && !status.data ? h('div', { className: 'ofm_skel', style: { minHeight: 96 } })
            : status.error && !status.data ? h('div', { className: 'ofm_callout ofm_error', role: 'alert' },
              h('div', { style: { flex: 1 } }, h('b', null, t('lb.auth.failed')), h('div', null, lbFailure(t, status.error, t('lb.error.status')))),
              h(Button, { kind: 'ghost', onClick: () => void status.reload() }, t('lb.common.retry')))
              : !configured || localOnly ? h('p', { className: 'ofm_note' }, localOnly ? t('lb.account.localOnly') : t('lb.account.notConfigured'))
                : device ? h(Fragment, null,
                  h('p', { className: 'ofm_note' }, t('lb.auth.codeLabel')),
                  h('div', { className: 'ofm_lb_code' }, device.userCode),
                  verifyUrl ? h('a', { className: 'ofm_linkbtn', href: verifyUrl, target: '_blank', rel: 'noopener noreferrer' }, t('lb.auth.open'))
                    : h('p', { className: 'ofm_note' }, t('lb.auth.openFallback')),
                  h('p', { className: 'ofm_note' }, t('lb.auth.codeHint')),
                  h('div', { className: 'ofm_row' },
                    h('span', { className: 'ofm_note' }, t('lb.auth.expires').replace('{time}', lbTime(device.expiresAt))),
                    h(Button, { kind: 'ghost', disabled: busy !== '', onClick: onCancel }, busy === 'cancel' ? '…' : t('lb.auth.cancel'))))
                  : h(Fragment, null,
                    h('p', { className: 'ofm_note' }, t('lb.auth.copy')),
                    h(Button, { disabled: busy !== '', onClick: onStart }, busy === 'start' ? t('lb.auth.starting') : t('lb.auth.signIn')),
                    h('p', { className: 'ofm_note' }, t('lb.auth.security')))))
    }

    function LeaderboardConsent({ t, status, form, editForm, busy, onSave, onLogout, onDelete, confirmDelete, setConfirmDelete }) {
      const user = status.data?.user
      const nicknameIssue = form.nickname ? lbNicknameIssue(form.nickname) : null
      const publicBlocked = form.public && (!form.contribute || Boolean(nicknameIssue) || form.nickname.trim() === '')
      const publicLabel = form.public ? t('lb.account.publicOn') : form.contribute ? t('lb.account.publicOff') : t('lb.account.anonymous')
      return h(Section, { title: t('lb.account.title'), hint: t('lb.account.sub') },
        h('div', { className: 'ofm_card ofm_lb_account' },
          h('div', { className: 'ofm_lb_cardhead' },
            h('div', null, h('h3', null, form.nickname.trim() || t('lb.account.member')), h('span', { className: 'ofm_note' },
              user?.createdAt ? t('lb.account.joined').replace('{time}', lbTime(user.createdAt)) : t('lb.auth.signedIn'))),
            h('span', { className: 'ofm_lb_you' }, publicLabel)),
          h('label', { className: 'ofm_lb_check' },
            h('input', { type: 'checkbox', checked: form.contribute, disabled: busy !== '', onChange: event => editForm({ contribute: event.target.checked, public: event.target.checked ? form.public : false }) }),
            h('span', null, t('lb.account.contribute'))),
          h('p', { className: 'ofm_note' }, t('lb.account.contributeHint')),
          h('label', { className: 'ofm_lb_check' },
            h('input', { type: 'checkbox', checked: form.public, disabled: busy !== '' || !form.contribute, onChange: event => editForm({ public: event.target.checked }) }),
            h('span', null, t('lb.account.public'))),
          h('p', { className: 'ofm_note' }, publicBlocked ? t('lb.account.publicBlocked') : t('lb.account.publicHint')),
          h('label', { className: 'ofm_lb_field' }, h('span', null, t('lb.account.nickname')),
            h('input', {
              className: 'ofm_input', value: form.nickname, maxLength: 24, disabled: busy !== '',
              placeholder: t('lb.account.nicknamePlaceholder'), 'aria-invalid': nicknameIssue ? 'true' : undefined,
              onChange: event => editForm({ nickname: event.target.value }),
            })),
          nicknameIssue ? h('p', { className: 'ofm_note' }, lbNicknameText(t, nicknameIssue)) : h('p', { className: 'ofm_note' }, t('lb.account.nicknameHint')),
          h('div', { className: 'ofm_row' },
            h(Button, { disabled: busy !== '', onClick: onSave }, busy === 'consent' ? t('lb.account.saving') : t('lb.account.save'))),
          status.data?.lastError ? h('p', { className: 'ofm_note' }, t('lb.account.lastError').replace('{message}', String(status.data.lastError.message ?? status.data.lastError.code ?? ''))) : null,
          h('div', { className: 'ofm_row' },
            h(Button, { kind: 'ghost', disabled: busy !== '', onClick: onLogout }, busy === 'logout' ? t('lb.account.loggingOut') : t('lb.account.logout'))),
          h('div', { className: 'ofm_lb_danger' },
            h('div', null, h('b', null, t('lb.account.delete')), h('p', { className: 'ofm_note' }, t('lb.account.deleteHint'))),
            confirmDelete ? h('div', { className: 'ofm_row' },
              h('span', { className: 'ofm_note' }, t('lb.account.deleteConfirm')),
              h(Button, { kind: 'ghost', disabled: busy !== '', onClick: onDelete }, busy === 'delete' ? t('lb.account.deleting') : t('lb.account.confirmDelete')),
              h(Button, { kind: 'ghost', disabled: busy !== '', onClick: () => setConfirmDelete(false) }, t('lb.common.cancel')))
              : h(Button, { kind: 'ghost', disabled: busy !== '', onClick: onDelete }, t('lb.account.deleteAction')))))
    }

    function LeaderboardPage(props) {
      const { t } = props
      const [period, setPeriod] = useState('today')
      const status = useLeaderboardResource(() => api('/leaderboard/status', { timeout: 15000 }), [])
      const overview = useLeaderboardResource(() => api('/leaderboard/overview', { timeout: 20000 }), [])
      const top = useLeaderboardResource(() => api(`/leaderboard/top?period=${encodeURIComponent(period)}`, { timeout: 20000 }), [period])
      const me = useLeaderboardResource(() => api(`/leaderboard/me?period=${encodeURIComponent(period)}`, { timeout: 20000 }), [period])
      const [form, setForm] = useState(LB_EMPTY_FORM)
      const [formDirty, setFormDirty] = useState(false)
      const [device, setDevice] = useState(undefined)
      const [deviceDismissed, setDeviceDismissed] = useState(false)
      const [busy, setBusy] = useState('')
      const [refreshing, setRefreshing] = useState(false)
      const [notice, setNotice] = useState('')
      const [actionError, setActionError] = useState('')
      const [confirmDelete, setConfirmDelete] = useState(false)
      const signedIn = status.data?.signedIn === true
      const deviceNow = deviceDismissed ? undefined : device ?? status.data?.device ?? undefined
      const myRank = me.data?.public === true && Number.isSafeInteger(me.data.rank) ? me.data.rank : null
      const stale = Boolean(overview.data?.stale || top.data?.stale)
      const staleTime = top.data?.stale ? top.data.fetchedAt : overview.data?.stale ? overview.data.fetchedAt : undefined
      const entries = top.data?.entries ?? []
      const mine = entry => myRank !== null && entry?.rank === myRank

      useEffect(() => {
        if (formDirty) return
        const user = status.data?.user
        setForm(user ? { contribute: user.contribute === true, public: user.public === true, nickname: user.nickname ?? '' } : LB_EMPTY_FORM)
      }, [status.data?.user, formDirty])

      // 只在设备登录挂起时轮询；页面卸载、成功或取消都会清掉这唯一一个 interval。
      useEffect(() => {
        if (!deviceNow) return undefined
        let alive = true
        let polling = false
        const tick = async () => {
          if (polling || document.hidden) return
          polling = true
          try {
            const value = await api('/leaderboard/auth/poll', { timeout: 20000 })
            if (!alive) return
            if (value?.status === 'ok') {
              setDeviceDismissed(true); setDevice(undefined); setNotice(t('lb.auth.success')); setActionError('')
              await status.reload(true)
              void overview.reload(true); void top.reload(true); void me.reload(true)
            } else if (value?.status === 'idle' || value?.status === 'expired' || value?.status === 'denied') {
              setDeviceDismissed(true); setDevice(undefined)
              if (value.status !== 'idle') setActionError(value.status === 'expired' ? t('lb.auth.expiredHint') : t('lb.auth.deniedHint'))
              await status.reload(true)
            } else if (value?.status === 'pending' && Number(value.interval) > 0 && Number(value.interval) !== Number(deviceNow.interval)) {
              setDevice({ ...deviceNow, interval: Number(value.interval) })
            }
          } catch (error) {
            if (!alive) return
            setActionError(lbFailure(t, error, t('lb.error.authPoll')))
            if (error?.status === 401 || error?.status === 404) {
              setDeviceDismissed(true); setDevice(undefined); await status.reload(true)
            }
          } finally { polling = false }
        }
        const timer = setInterval(() => { void tick() }, Math.max(3, Number(deviceNow.interval) || 5) * 1000)
        return () => { alive = false; clearInterval(timer) }
      }, [deviceNow, status.reload, overview.reload, top.reload, me.reload, t])

      const refresh = async () => {
        if (refreshing) return
        setRefreshing(true); setNotice(''); setActionError('')
        try {
          await Promise.all([status.reload(true), overview.reload(true), top.reload(true), me.reload(true)])
        } finally { setRefreshing(false) }
      }

      const act = async (name, fallback, work) => {
        if (busy !== '') return
        setBusy(name); setActionError(''); setNotice('')
        try { await work() } catch (error) { setActionError(lbFailure(t, error, fallback)) } finally { setBusy('') }
      }

      const startLogin = () => act('start', t('lb.error.authStart'), async () => {
        const value = await post('/leaderboard/auth/start', undefined, 30000)
        setDeviceDismissed(false); setDevice(value)
        const verifyUrl = lbHttpUrl(value?.verificationUri)
        if (verifyUrl) try { window.open(verifyUrl, '_blank', 'noopener,noreferrer') } catch { /* 弹窗被拦时下面仍保留链接 */ }
        void status.reload(true)
      })

      const cancelLogin = () => act('cancel', t('lb.error.authCancel'), async () => {
        await post('/leaderboard/auth/cancel', undefined, 20000)
        setDeviceDismissed(true); setDevice(undefined)
        await status.reload(true)
      })

      const editForm = patch => {
        setFormDirty(true)
        setForm(current => ({ ...current, ...patch }))
      }

      const saveConsent = () => {
        const nickname = form.nickname.trim()
        const issue = form.nickname ? lbNicknameIssue(form.nickname) : null
        if (issue) { setActionError(lbNicknameText(t, issue)); return }
        if (form.public && (!form.contribute || nickname === '')) { setActionError(t('lb.account.publicBlocked')); return }
        return act('consent', t('lb.error.consent'), async () => {
          const value = await post('/leaderboard/consent', {
            contribute: form.contribute, public: form.contribute && form.public, nickname: nickname || null,
          }, 20000)
          const user = value?.user
          if (user) setForm({ contribute: user.contribute === true, public: user.public === true, nickname: user.nickname ?? '' })
          setNotice(t('lb.account.saved'))
          if (await status.reload(true)) setFormDirty(false)
          void overview.reload(true); void top.reload(true); void me.reload(true)
        })
      }

      const logout = () => act('logout', t('lb.error.logout'), async () => {
        await post('/leaderboard/logout', undefined, 20000)
        setDeviceDismissed(true); setDevice(undefined); setForm(LB_EMPTY_FORM); setFormDirty(false); setConfirmDelete(false)
        setNotice(t('lb.account.loggedOut'))
        await status.reload(true)
        void overview.reload(true); void top.reload(true); void me.reload(true)
      })

      const removeData = () => {
        if (!confirmDelete) { setConfirmDelete(true); setActionError(''); return }
        return act('delete', t('lb.error.delete'), async () => {
          await post('/leaderboard/delete', undefined, 30000)
          setDeviceDismissed(true); setDevice(undefined); setForm(LB_EMPTY_FORM); setFormDirty(false); setConfirmDelete(false)
          setNotice(t('lb.account.deleted'))
          await status.reload(true)
          void overview.reload(true); void top.reload(true); void me.reload(true)
        })
      }

      const serviceLabel = status.status === 'loading' && !status.data ? t('lb.status.connecting')
        : status.data?.configured === false || status.data?.localOnly === true ? t('lb.status.notConfigured')
          : status.status === 'error' && !status.data ? t('lb.status.unknown')
            : stale ? t('lb.status.stale') : t('lb.status.live')
      const serviceTone = stale || status.data?.configured === false || status.data?.localOnly === true || status.status === 'error' ? 'warn' : 'ok'
      return h('div', { className: 'ofm_page ofm_lb' },
        h(PageHero, { title: t('lb.title'), sub: t('lb.sub') },
          h('div', { className: 'ofm_row' },
            h(Pill, { tone: serviceTone }, serviceLabel),
            h(Pill, null, signedIn ? t('lb.auth.signedIn') : t('lb.auth.title')),
            h(Button, { disabled: refreshing, onClick: () => void refresh() }, refreshing ? t('lb.refreshing') : t('lb.refresh')))),
        actionError !== '' ? h('div', { className: 'ofm_callout ofm_error', role: 'alert' },
          h('div', { style: { flex: 1 } }, actionError),
          h(Button, { kind: 'ghost', onClick: () => setActionError('') }, t('lb.common.dismiss'))) : null,
        notice !== '' ? h('div', { className: 'ofm_callout', role: 'status' }, h('div', null, notice)) : null,
        stale ? h('div', { className: 'ofm_callout', role: 'status' },
          h('div', { style: { flex: 1 } }, h('b', null, t('lb.stale.title')), h('div', null, t('lb.stale.detail').replace('{time}', lbTime(staleTime)))),
          h(Button, { kind: 'ghost', onClick: () => void refresh() }, t('lb.common.retry'))) : null,
        h(Section, { title: t('lb.hero.title') }, h(LeaderboardOverview, { t, overview })),
        h('div', { className: 'ofm_lb_layout' },
          h('div', { className: 'ofm_lb_main' },
            h(Section, { title: t('lb.board.title'), hint: t('lb.board.sub') },
              h('div', { className: 'ofm_card ofm_lb_board' },
                h('div', { className: 'ofm_row ofm_lb_controls' },
                  h('div', { className: 'ofm_seg', role: 'group', 'aria-label': t('lb.tabs.period') },
                    LB_PERIODS.map(value => h('button', {
                      key: value, type: 'button', 'aria-pressed': period === value ? 'true' : 'false',
                      onClick: () => setPeriod(value),
                    }, t(LB_PERIOD_KEY[value])))),
                  h('span', { className: 'ofm_note' }, t('lb.board.count').replace('{n}', lbExact(entries.length)))),
                top.error && top.data ? h('div', { className: 'ofm_callout ofm_error', role: 'alert' },
                  h('div', { style: { flex: 1 } }, lbFailure(t, top.error, t('lb.error.board'))),
                  h(Button, { kind: 'ghost', onClick: () => void top.reload() }, t('lb.common.retry'))) : null,
                top.status === 'loading' && !top.data ? h('div', { className: 'ofm_lb_skeleton' }, [0, 1, 2].map(index =>
                  h('div', { key: index, className: 'ofm_skel', style: { minHeight: 118 } })))
                  : !top.data ? h('div', { className: 'ofm_callout ofm_error', role: 'alert' },
                    h('div', { style: { flex: 1 } }, h('b', null, t('lb.board.unavailable')), h('div', null, lbFailure(t, top.error, t('lb.board.unavailableHint')))),
                    h(Button, { kind: 'ghost', onClick: () => void top.reload() }, t('lb.common.retry')))
                    : entries.length === 0 ? h('div', { className: 'ofm_callout' },
                      h('div', null, h('b', null, t('lb.empty.usersTitle')), h('div', null, t('lb.empty.usersCopy'))))
                      : h(Fragment, null,
                        h(LeaderboardPodium, { t, entries: entries.slice(0, 3), mine }),
                        h(LeaderboardRows, { t, entries: entries.slice(3), mine }),
                        h('p', { className: 'ofm_note' },
                          `${t('lb.board.showing').replace('{n}', lbExact(Math.min(100, entries.length)))} · ${t('lb.board.generated').replace('{time}', lbTime(top.data.generatedAt))}`)),
                top.data?.stale ? h('p', { className: 'ofm_note' }, t('lb.stale.detail').replace('{time}', lbTime(top.data.fetchedAt))) : null,
                top.status === 'loading' && top.data ? h('p', { className: 'ofm_note' }, t('lb.loading.board')) : null))),
          h('aside', { className: 'ofm_lb_side' },
            h(LeaderboardRank, { t, status, me, period }),
            signedIn ? h(LeaderboardConsent, { t, status, form, editForm, busy, onSave: saveConsent, onLogout: logout, onDelete: removeData, confirmDelete, setConfirmDelete })
              : h(LeaderboardLogin, { t, status, device: deviceNow, busy, onStart: startLogin, onCancel: cancelLogin }),
            h(LeaderboardPersonal, { t, me }))),
        h('footer', { className: 'ofm_note ofm_lb_foot' },
          h('span', null, t('lb.footnote.privacy')),
          h('span', null, t('lb.footnote.ranking')),
          h('span', null, t('lb.footnote.time'))))
    }
