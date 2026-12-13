    function LaneExits(props) {
      const { summary, t, onApply, busy } = props
      const freeLane = summary?.freeLane ?? {}
      const exits = Array.isArray(freeLane.exits) ? freeLane.exits : []
      const configured = freeLane.proxyConfigured === true
      const [draft, setDraft] = useState('')
      const [maxTries, setMaxTries] = useState(Number(freeLane.maxTries) || 3)
      const [pending, setPending] = useState('')
      const [note, setNote] = useState('')
      const [ipByExit, setIpByExit] = useState({})
      const locked = busy === true || pending !== ''

      useEffect(() => { setMaxTries(Number(freeLane.maxTries) || 3) }, [freeLane.maxTries])

      const lines = () => draft.split('\n').map(line => line.trim()).filter(line => line !== '')

      const apply = () => {
        // An empty box with exits already saved would otherwise read as "clear
        // them", so an empty draft keeps the stored list untouched.
        const patch = { maxTries: Number(maxTries) || 3 }
        const next = lines()
        if (next.length > 0) patch.proxies = next
        onApply({ freeLane: patch })
        setDraft('')
        setNote('')
      }

      const test = async index => {
        setPending(`test:${index}`)
        setNote('')
        try {
          const payload = await post('/lane/echo', { proxy: exits[index].label })
          setIpByExit(current => ({ ...current, [index]: String(payload?.ip ?? '') }))
        } catch (error) {
          setIpByExit(current => ({ ...current, [index]: '' }))
          setNote(t('laneExits.testFail').replace('{message}', String(error?.message ?? error).slice(0, 120)))
        } finally {
          setPending('')
        }
      }

      const clearAll = async () => {
        setPending('clear')
        try {
          const payload = await post('/lane/clear')
          // `/lane/clear` answers both halves: `exits` is how many exit
          // cooldowns went away, `cleared` whether the lane breaker itself was
          // released. Reporting only the exit count said "cleared 0 exit(s)"
          // while doing the one thing the user asked for.
          const released = payload?.cleared === true
          setNote(released
            ? t('laneLock.released')
            : t('laneExits.cleared').replace('{count}', String(payload?.exits ?? 0)))
          summary.reload?.()
        } catch (error) {
          setNote(t('laneExits.testFail').replace('{message}', String(error?.message ?? error).slice(0, 120)))
        } finally {
          setPending('')
        }
      }

      const stateOf = exit => {
        if (exit.coolingMs > 0) return t('laneExits.cooling').replace('{seconds}', String(Math.ceil(exit.coolingMs / 1000)))
        if (exit.pool === true) return t('laneExits.pool')
        return t('laneExits.ok')
      }

      return h(Panel, null,
        h('div', { className: 'ofm_row' }, h(EffectBadge, { t, kind: 'nextConnection' })),
        configured && exits.length > 0
          ? h('div', { className: 'ofm_sec', style: { gap: 6 } },
            ...exits.map((exit, index) => h('div', { className: 'ofm_row', key: `${exit.label}:${index}` },
              h('span', { className: 'ofm_note', style: { minWidth: 200 } }, t('laneExits.status')),
              h('code', { className: 'ofm_mono', style: { padding: '4px 8px', flex: 1, minWidth: 180 } }, exit.label),
              h('span', { className: 'ofm_pill' },
                h('span', { className: `ofm_dot ${exit.coolingMs > 0 ? 'err' : 'ok'}` }),
                stateOf(exit)),
              h(Button, { kind: 'ghost', disabled: locked, onClick: () => test(index) },
                pending === `test:${index}` ? t('laneExits.testing') : t('laneExits.test')),
              ipByExit[index]
                ? h('span', { className: 'ofm_note' }, t('laneExits.testOk').replace('{ip}', ipByExit[index]))
                : null,
              exit.lastError ? h('span', { className: 'ofm_note' }, exit.lastError) : null)))
          : h('div', { className: 'ofm_note' }, t('laneExits.none')),
        field(t('laneExits.list'), h('textarea', {
          className: 'ofm_input',
          style: { flex: 1, minWidth: 'min(320px, 100%)', minHeight: 76, fontFamily: 'monospace' },
          value: draft,
          placeholder: t('laneExits.placeholder'),
          disabled: locked,
          onChange: event => setDraft(event.target.value),
        })),
        h('div', { className: 'ofm_note' }, t('laneExits.hint')),
        h('div', { className: 'ofm_row' },
          field(t('laneExits.maxTries'), h('input', {
            className: 'ofm_input',
            style: { maxWidth: 90 },
            inputMode: 'numeric',
            value: maxTries,
            disabled: locked,
            onChange: event => setMaxTries(Number(String(event.target.value).replace(/\D/g, '')) || 1),
          })),
          h('span', { className: 'ofm_note' }, t('laneExits.maxTriesHint'))),
        h('div', { className: 'ofm_row' },
          h(Button, { kind: 'primary', disabled: locked || lines().length === 0, onClick: apply }, t('laneExits.apply')),
          // Enabled when there is an exit to cool down OR a breaker to release.
          // The old condition was `exits.every(exit => exit.coolingMs === 0)`,
          // and `[].every(…)` is `true`: with no lane exits configured — the
          // default, and the state the user in front of a locked lane is in —
          // the only control that clears the lock was permanently greyed out.
          // `/lane/clear` clears both, so the button's own name is the only
          // thing the exit list should govern. `summary` is the `useAsync`
          // wrapper, so the gate lives under `.data` (same bug as the banner).
          h(Button, {
            kind: 'ghost',
            disabled: locked || (exits.every(exit => exit.coolingMs === 0) && (summary?.data ?? summary)?.laneGate?.ok !== false),
            onClick: clearAll,
          }, t('laneExits.clear'))),
        note ? h('div', { className: 'ofm_note', role: 'status' }, note) : null,
        h('div', { className: 'ofm_note' }, t('laneExits.never')))
    }

