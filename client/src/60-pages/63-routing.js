    function ModelPicker(props) {
      const { t, models, chosen, onPick } = props
      const [query, setQuery] = useState('')
      const lanes = LANE_LABEL(t)
      const needle = query.trim().toLowerCase()
      const rows = models
        .filter(row => needle === '' || `${row.id} ${row.name}`.toLowerCase().includes(needle))
        .slice(0, 60)
      return h('div', { className: 'ofm_panel' },
        h('div', { className: 'ofm_paneltitle' }, t('routing.pickModel')),
        h('div', { className: 'ofm_row' },
          h('div', { className: 'ofm_field', style: { flex: '1 1 200px' } },
            h('span', null, t('routing.pickModel')),
            h('input', { className: 'ofm_input', value: query, placeholder: t('routing.searchModel'), onChange: event => setQuery(event.target.value) }))),
        rows.length === 0
          ? h('p', { className: 'ofm_note' }, t('routing.noModel'))
          : h('div', { className: 'ofm_picklist' }, rows.map(row => h('button', {
            key: row.id, type: 'button', className: 'ofm_pickrow',
            'aria-pressed': chosen.includes(row.id) ? 'true' : 'false',
            onClick: () => onPick(row.id),
          },
          h('span', { className: 'ofm_pickhead' }, h('b', { title: eacDisplayName(row.name) }, eacDisplayName(row.name ?? row.id))),
          h('span', { className: 'ofm_pickmeta' },
            h('span', { className: 'ofm_id' }, eacDisplayName(row.id)),
            h('span', { className: 'ofm_tag' }, lanes[row.channel] ?? row.channel),
            row.contextWindow > 0 ? h('span', { className: 'ofm_tag' }, `${t('tag.context')} ${kilo(row.contextWindow)}`) : null,
            row.maxOutput > 0 ? h('span', { className: 'ofm_tag' }, `${t('tag.output')} ${kilo(row.maxOutput)}`) : null,
            row.vision === true ? h('span', { className: 'ofm_tag' }, t('tag.vision')) : null)))))
    }

    function ChainCapacity({ capacity, t }) {
      if (!capacity || capacity.available === false || !Number.isFinite(capacity.contextWindow)) return null
      return h('div', { className: 'ofm_tags', 'aria-label': t('routing.capacity') },
        h('span', { className: 'ofm_note' }, t('routing.capacity')),
        h('span', { className: 'ofm_tag' }, `${t('tag.context')} ${kilo(capacity.contextWindow)}`),
        h('span', { className: 'ofm_tag' }, `${t('tag.output')} ${kilo(capacity.maxOutput)}`),
        h('span', { className: 'ofm_tag' }, capacity.vision ? t('tag.vision') : t('tag.text')))
    }

    /**
     * The chain editor.
     *
     * The member list is ordered and the order is the chain, so it is edited in
     * place (add / remove / move) rather than through a free-text field: a typo in
     * a text field is a link that silently never resolves, and the host has no way
     * to tell "you meant this model" from "this model is gone".
     */
    const strategyLabels = t => ({
      fallback: t('routing.strategy.fallback'),
      'round-robin': t('routing.strategy.roundRobin'),
      smart: t('routing.strategy.smart'),
      usage: t('routing.strategy.usage'),
      pace: t('routing.strategy.pace'),
      weight: t('routing.strategy.weight'),
      fast: t('routing.strategy.fast'),
    })
    const staysLabels = t => ({
      off: t('routing.stays.off'),
      turn: t('routing.stays.turn'),
      session: t('routing.stays.session'),
      strict: t('routing.stays.strict'),
    })
    const reasonLabels = t => ({
      'sticky-session': t('routing.reason.sticky-session'),
      'strict-session': t('routing.reason.strict-session'),
      sticky: t('routing.reason.sticky'),
      cooling: t('routing.reason.cooling'),
      exhausted: t('routing.reason.exhausted'),
      fastest: t('routing.reason.fastest'),
      'latency-order': t('routing.reason.latency-order'),
      'latency-unknown': t('routing.reason.latency-unknown'),
      'used-least': t('routing.reason.used-least'),
      'pace-first': t('routing.reason.pace-first'),
      'reset-soonest': t('routing.reason.reset-soonest'),
      health: t('routing.reason.health'),
      weighted: t('routing.reason.weighted'),
      rotation: t('routing.reason.rotation'),
      order: t('routing.reason.order'),
      'quota-unknown': t('routing.reason.quota-unknown'),
    })
    const chainDefinition = ({ id, name, models, strategy, stickyLimit, weights, enabled, stays, listed, context, compact }) =>
      ({ id, name, models, strategy: strategy ?? 'fallback', stickyLimit: stickyLimit ?? 1, weights: weights ?? {}, enabled: enabled !== false,
        ...(stays && stays !== 'off' ? { stays } : {}), ...(listed === false ? { listed: false } : {}),
        ...(context ? { context } : {}), ...(compact ? { compact } : {}) })
    function ChainEditor(props) {
      const { t, chain, models, onSave, onCancel } = props
      const [name, setName] = useState(chain.name ?? '')
      const [strategy, setStrategy] = useState(['fallback', 'round-robin', 'smart', 'usage', 'pace', 'weight', 'fast'].includes(chain.strategy) ? chain.strategy : 'fallback')
      const [stickyLimit, setStickyLimit] = useState(String(chain.stickyLimit ?? 1))
      const [weights, setWeights] = useState(chain.weights && typeof chain.weights === 'object' ? chain.weights : {})
      const [enabled, setEnabled] = useState(chain.enabled !== false)
      const [stays, setStays] = useState(chain.stays && ['off', 'turn', 'session', 'strict'].includes(chain.stays) ? chain.stays : 'off')
      const [listed, setListed] = useState(chain.listed !== false)
      const [context, setContext] = useState(chain.context ? String(chain.context) : '')
      const [compact, setCompact] = useState(chain.compact ? String(chain.compact) : '')
      const [members, setMembers] = useState(Array.isArray(chain.models) ? chain.models : [])
      const [picking, setPicking] = useState(false)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const byId = new Map(models.map(row => [row.id, row]))
      const lanes = LANE_LABEL(t)
      const maintenance = members.some(id => props.paused?.has(id))
      // Preview and save submit the same normalized weights: finite,
      // non-negative values for the current members only, defaulting to 1.
      const resolvedWeights = () => strategy === 'weight'
        ? Object.fromEntries(members.map(id => [id, Number.isFinite(Number(weights[id])) && Number(weights[id]) >= 0 ? Number(weights[id]) : 1]))
        : {}
      const preview = useAsync(() => !maintenance && members.length
        ? post('/combos/preview', { models: members, strategy, weights: resolvedWeights() })
        : Promise.resolve({ capacity: null }), [members, models, maintenance, strategy, weights])

      const move = (index, delta) => setMembers(current => {
        const next = [...current]
        const target = index + delta
        if (target < 0 || target >= next.length) return current
        const [row] = next.splice(index, 1)
        next.splice(target, 0, row)
        return next
      })
      const submit = async () => {
        if (maintenance) return
        setBusy(true)
        setError('')
        try {
          const limit = Number(stickyLimit)
          const size = value => String(value ?? '').trim() === '' ? undefined : Number(value)
          const ctx = size(context)
          const cmp = size(compact)
          for (const value of [ctx, cmp]) {
            if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > 100_000_000)) throw new Error(t('routing.sizeInvalid'))
          }
          await onSave({
            ...chain.id === undefined ? {} : { id: chain.id },
            name,
            models: members,
            strategy,
            stickyLimit: Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 1,
            weights: resolvedWeights(),
            enabled,
            ...(stays !== 'off' ? { stays } : {}),
            ...(listed === false ? { listed: false } : {}),
            ...(ctx !== undefined ? { context: ctx } : {}),
            ...(cmp !== undefined ? { compact: cmp } : {}),
          })
        } catch (failure) { setError(String(failure?.message ?? failure)) } finally { setBusy(false) }
      }

      return h('div', { className: 'ofm_panel ofm_rise' },
        h('div', { className: 'ofm_row' },
          h('div', { className: 'ofm_field', style: { flex: '1 1 180px' } },
            h('span', null, t('routing.name')),
            h('input', {
              className: 'ofm_input', value: name, placeholder: t('routing.namePlaceholder'), disabled: busy,
              onChange: event => setName(event.target.value),
            })),
          h('div', { className: 'ofm_field' },
            h('span', null, t('routing.strategy')),
            h('select', {
              className: 'ofm_input', value: strategy, disabled: busy,
              onChange: event => { if (!busy) setStrategy(event.target.value) },
            }, Object.entries(strategyLabels(t))
              .map(([value, label]) => h('option', { key: value, value }, label)))),
          (strategy === 'round-robin' || strategy === 'smart')
            ? h('div', { className: 'ofm_field' },
              h('span', null, t('routing.stickyLimit')),
              h('input', {
                className: 'ofm_input', type: 'number', min: 1, max: 100, style: { width: 96 },
                value: stickyLimit, disabled: busy,
                onChange: event => setStickyLimit(event.target.value),
              }))
            : null,
          h('div', { className: 'ofm_field' },
            h('span', null, t('routing.stays')),
            h('select', {
              className: 'ofm_input', value: stays, disabled: busy,
              onChange: event => { if (!busy) setStays(event.target.value) },
            }, Object.entries(staysLabels(t)).map(([value, label]) => h('option', { key: value, value }, label)))),
          h('div', { className: 'ofm_field' },
            h('span', null, t('routing.context')),
            h('input', {
              className: 'ofm_input', type: 'number', min: 1, style: { width: 112 },
              value: context, disabled: busy,
              onChange: event => setContext(event.target.value),
            })),
          h('div', { className: 'ofm_field' },
            h('span', null, t('routing.compact')),
            h('input', {
              className: 'ofm_input', type: 'number', min: 1, style: { width: 112 },
              value: compact, disabled: busy,
              onChange: event => setCompact(event.target.value),
            })),
          h(Switch, {
            checked: enabled && !maintenance, label: t('routing.enabled'), disabled: busy || maintenance,
            onChange: () => { if (!busy) setEnabled(value => !value) },
          })),
          h(Switch, {
            checked: listed, label: t('routing.listed'), disabled: busy,
            onChange: () => { if (!busy) setListed(value => !value) },
          }),
        strategy === 'smart' ? h('p', { className: 'ofm_note' }, t('routing.smartHint')) : null,
        strategy === 'round-robin' ? h('p', { className: 'ofm_note' }, t('routing.stickyHint')) : null,
        strategy === 'weight' ? h('p', { className: 'ofm_note' }, t('routing.weightHint')) : null,
        stays !== 'off' ? h('p', { className: 'ofm_note' }, t('routing.staysHint')) : null,
        h('div', { className: 'ofm_paneltitle' }, t('routing.members'),
          h('span', { className: 'ofm_sec_hint' }, t('routing.memberCount').replace('{n}', String(members.length)))),
        members.length === 0
          ? h('p', { className: 'ofm_note' }, t('routing.memberEmpty'))
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } }, members.map((id, index) => {
            const row = byId.get(id)
            return h('div', { key: `${id}#${index}`, className: 'ofm_member' },
              h('span', { className: 'ofm_id', title: eacDisplayName(id) }, eacDisplayName(row?.name ?? id)),
              h('span', { className: 'ofm_tag' }, lanes[row?.channel] ?? ''),
              row?.contextWindow > 0 ? h('span', { className: 'ofm_tag' }, `${t('tag.context')} ${kilo(row.contextWindow)}`) : null,
              strategy === 'weight' ? h('input', {
                className: 'ofm_input', type: 'number', min: 0, max: 1000, style: { width: 78 },
                'aria-label': t('routing.weight'), value: weights[id] ?? 1, disabled: busy,
                onChange: event => setWeights(current => ({ ...current, [id]: event.target.value })),
              }) : null,
              miniBtn('↑', () => move(index, -1), { disabled: busy || index === 0, title: t('routing.moveUp') }),
              miniBtn('↓', () => move(index, 1), { disabled: busy || index === members.length - 1, title: t('routing.moveDown') }),
              miniBtn(t('routing.removeMember'), () => {
                const next = members.filter((_, at) => at !== index)
                setMembers(next)
                setWeights(current => Object.fromEntries(Object.entries(current).filter(([id]) => next.includes(id))))
              }, { danger: true, disabled: busy }))
          })),
        maintenance ? h('p', { className: 'ofm_callout', role: 'status' }, t('eacModels.maintenance'))
          : preview.status === 'error'
            ? h('p', { className: 'ofm_note' }, t('routing.capacityUnavailable'))
            : preview.status === 'loading' && members.length ? h('p', { className: 'ofm_note' }, t('loading'))
              : h(ChainCapacity, { capacity: preview.data?.capacity, t }),
        !maintenance && preview.status === 'ready' && preview.data?.order?.length
          ? h('div', { className: 'ofm_tags', 'aria-label': t('routing.order') },
            h('span', { className: 'ofm_note' }, t('routing.order')),
            preview.data.order.map((row, index) => h('span', {
              className: 'ofm_tag', key: `${row.id}#${index}`, title: row.id,
            }, `${index + 1}. ${row.name || row.id}${row.reason ? ` · ${reasonLabels(t)[row.reason] ?? row.reason}` : ''}`)))
          : null,
        h('div', { className: 'ofm_row' },
          h(Button, { kind: 'ghost', disabled: busy, onClick: () => setPicking(value => !value) }, picking ? t('routing.cancel') : t('routing.addMember'))),
        picking ? h(ModelPicker, {
          t, models, chosen: members,
          onPick: id => setMembers(current => current.includes(id) ? current.filter(value => value !== id) : [...current, id]),
        }) : null,
        h('div', { className: 'ofm_row' },
          h(Button, { kind: 'primary', disabled: busy || maintenance || name.trim() === '' || members.length === 0, onClick: submit }, t('routing.save')),
          h(Button, { kind: 'ghost', disabled: busy, onClick: onCancel }, t('routing.cancel'))),
        error === '' ? null : h('div', { className: 'ofm_callout ofm_error' },
          h('div', null, h('b', null, t('routing.failed')), h('div', null, error))))
    }

    /**
     * One stored chain.
     *
     * A chain that resolves to nothing right now is *not* an error state: the host
     * keeps such a chain on purpose, because a link that reaches an EAC model is
     * still correct on a day that lane is closed, and rewriting the user's chain
     * for them is worse than showing it as unavailable. So the card names the
     * members that are not in the roster and says the chain is kept as written —
     * which is the difference between "your chain is fine" and "your chain is
     * broken", and the user is the only one who can tell which one it is.
     */
    function ChainCard(props) {
      const { t, chain, resolved, missing, lookup, onEdit, onDelete, confirming, index, capacity } = props
      const lanes = LANE_LABEL(t)
      const usable = chain.enabled !== false && resolved.length > 0
      return h('div', { className: 'ofm_card ofm_rise', style: { animationDelay: `${Math.min(index, 8) * 22}ms` } },
        h('div', { className: 'ofm_cardhead' },
          h('span', { className: 'ofm_cardname', title: chain.name }, chain.name),
          h(Pill, { tone: usable ? 'ok' : 'warn' }, usable ? t('routing.usable') : t('routing.notUsable'))),
        h('div', { className: 'ofm_metrics' },
          h('span', null, chain.id),
          h('span', null, strategyLabels(t)[chain.strategy] ?? strategyLabels(t).fallback),
          chain.stays && chain.stays !== 'off' ? h('span', null, staysLabels(t)[chain.stays] ?? chain.stays) : null,
          h('span', null, t('routing.memberCount').replace('{n}', String((chain.models ?? []).length)))),
        h(ChainCapacity, { capacity, t }),
        h('div', { className: 'ofm_row' },
          h('span', { className: 'ofm_note' }, t('routing.resolved')),
          resolved.length === 0
            ? h('span', { className: 'ofm_note' }, '—')
            : resolved.map(id => h('span', { key: id, className: 'ofm_tag' }, `${eacDisplayName(lookup.get(id)?.name ?? id)} · ${lanes[lookup.get(id)?.channel] ?? ''}`))),
        props.maintenance ? h('p', { className: 'ofm_callout', role: 'status' }, t('eacModels.maintenance'))
          : missing.length === 0 ? null : h(Fragment, null,
            h('p', { className: 'ofm_note' }, t('routing.missing').replace('{ids}', missing.map(eacDisplayName).join(', '))),
            h('p', { className: 'ofm_note' }, t('routing.notUsableWhy'))),
        h('div', { className: 'ofm_row' },
          miniBtn(t('routing.edit'), onEdit),
          onDelete === undefined ? null : miniBtn(confirming === true ? t('routing.deleteConfirm') : t('routing.delete'), onDelete, { danger: true })))
    }

    /**
     * 路由: the stored fallback chains and their editor.
     *
     * The resolution shown per chain is derived from the model list this page
     * already holds — the same intersection the host uses to build the virtual
     * catalog row — so it survives a reload, and the `usable` array a save answers
     * with is preferred when it is there.
     */
    function RoutingPage(props) {
      const { t } = props
      const panel = usePanel(() => api('/combos'), [])
      const [editing, setEditing] = useState(null)
      const [confirm, setConfirm] = useState('')
      const [ioBusy, setIoBusy] = useState('')
      const [ioError, setIoError] = useState('')
      const importInput = useRef(null)
      const downloads = useRef(new Map())
      const chains = panel.data?.combos ?? []
      const models = panel.data?.models ?? []
      const paused = new Set(panel.data?.paused)
      const lookup = useMemo(() => new Map(models.map(row => [row.id, row])), [models])

      useEffect(() => () => {
        for (const [url, timer] of downloads.current) {
          clearTimeout(timer)
          URL.revokeObjectURL(url)
        }
        downloads.current.clear()
      }, [])

      const resolvedOf = chain => {
        if (paused.has(chain.id)) return []
        const answered = (panel.data?.usable ?? []).find(row => row.id === chain.id)
        if (answered !== undefined) return answered.models ?? []
        return (chain.models ?? []).filter(id => lookup.has(id) && lookup.get(id).available !== false)
      }
      const missingOf = chain => (chain.models ?? []).filter(id => !lookup.has(id))
      const save = async row => {
        // The whole list is written back, because that is the route's shape: it
        // normalizes and replaces. An edit keeps its id, so a rename never changes
        // the model id a client may already be pinned to.
        const known = chains.some(chain => chain.id === row.id)
        const rows = known ? chains.map(chain => chain.id === row.id ? row : chain) : [...chains, row]
        const answer = await post('/combos', { combos: rows })
        panel.patch({ combos: answer.combos, paused: answer.paused, usable: answer.usable })
        panel.reload()
        setEditing(null)
        showToast({ title: t('routing.saved'), body: t('routing.savedBody'), holdMs: 3200 })
      }
      const remove = async id => {
        if (ioBusy !== '') return
        setIoBusy(`remove:${id}`); setIoError('')
        try {
          const answer = await post('/combos', { combos: chains.filter(chain => chain.id !== id) })
          panel.patch({ combos: answer.combos, paused: answer.paused, usable: answer.usable })
          panel.reload()
          showToast({ title: t('routing.saved'), body: t('routing.savedBody'), holdMs: 3200 })
        } catch (failure) {
          setIoError(String(failure?.message ?? failure))
        } finally {
          setIoBusy('')
          setConfirm('')
        }
      }
      const exportFile = () => {
        if (ioBusy !== '' || panel.status !== 'ready') return
        setIoBusy('export'); setIoError('')
        try {
          const blob = new Blob([JSON.stringify({ format: 'ofm-combos/v1', combos: chains.map(chainDefinition) }, null, 2)], { type: 'application/json' })
          if (blob.size > 2 * 1024 * 1024) { setIoError(t('routing.ioTooBig')); return }
          const url = URL.createObjectURL(blob)
          try {
            const link = document.createElement('a')
            link.href = url
            link.download = `ofm-combos-${new Date().toISOString().slice(0, 10)}.json`
            link.click()
            const timer = setTimeout(() => { URL.revokeObjectURL(url); downloads.current.delete(url) }, 60_000)
            downloads.current.set(url, timer)
          } catch (error) {
            URL.revokeObjectURL(url)
            throw error
          }
          showToast({ title: t('routing.ioExport'), body: t('routing.ioExported'), holdMs: 3200 })
        } catch (error) {
          setIoError(t('routing.ioExportFailed'))
        } finally {
          setIoBusy('')
        }
      }
      const importFile = event => {
        const selected = event.target.files?.[0]
        event.target.value = ''
        if (!selected || ioBusy !== '' || editing || panel.status !== 'ready') return
        setIoBusy('import'); setIoError('')
        return (async () => {
          try {
            if (selected.size > 2 * 1024 * 1024) { setIoError(t('routing.ioTooBig')); return }
            let payload
            try { payload = JSON.parse((await selected.text()).replace(/^\uFEFF/, '')) } catch {
              setIoError(t('routing.ioInvalid')); return
            }
            const rows = payload?.format === 'ofm-combos/v1' && Array.isArray(payload.combos)
              ? payload.combos
              : Array.isArray(payload) ? payload : null
            if (!rows?.length || rows.some(row => row === null || typeof row !== 'object'
              || typeof row.name !== 'string' || row.name.trim() === ''
              || !Array.isArray(row.models) || row.models.length === 0
              || row.models.length > 1000
              || row.models.some(id => typeof id !== 'string' || id.trim() === '' || id.length > 300))) {
              setIoError(t('routing.ioInvalid')); return
            }
            if (!window.confirm(t('routing.ioConfirm').replace('{n}', String(rows.length)))) return
            const answer = await post('/combos/import', { combos: rows.map(chainDefinition) })
            panel.patch({ combos: answer.combos, usable: answer.usable })
            panel.reload()
            showToast({ title: t('routing.ioImport'), body: t('routing.ioImported').replace('{n}', String(answer.imported)), holdMs: 3200 })
          } catch (error) {
            setIoError(error?.status === 409
              ? t('routing.ioConflict')
              : t('routing.ioImportFailed').replace('{reason}', String(error?.message ?? error)))
          } finally {
            setIoBusy('')
          }
        })()
      }
      // A fresh chain is the same editor with an empty draft: the fields, the
      // member list and the validation are identical, only the id is absent.
      const suggestion = panel.data?.suggestion
      const autoButton = h(Button, {
        kind: 'ghost', disabled: !suggestion,
        title: suggestion ? t('routing.autoHint') : t('routing.autoEmpty'),
        onClick: () => { if (suggestion) setEditing({ chain: suggestion }) },
      }, t('routing.auto'))
      const blank = { name: '', models: [], strategy: 'fallback', stickyLimit: 1, enabled: true }

      return h('div', { className: 'ofm_page' },
        h(PageHero, { title: t('routing.title'), sub: t('routing.sub') },
          h('div', { className: 'ofm_pills' },
            h(Pill, null, t('routing.chains') + ' ' + String(chains.length)),
            h(Button, { kind: 'ghost', disabled: ioBusy !== '' || panel.status !== 'ready' || !chains.length, busy: ioBusy === 'export', onClick: exportFile }, t('routing.ioExport')),
            h(Button, { kind: 'ghost', disabled: ioBusy !== '' || panel.status !== 'ready' || !!editing, busy: ioBusy === 'import', onClick: () => importInput.current?.click() }, t('routing.ioImport')),
            h('input', { ref: importInput, type: 'file', hidden: true, disabled: ioBusy !== '', accept: '.json,application/json', onChange: importFile }))),
        panel.status === 'loading' ? h(PanelSkeleton) : null,
        panel.status === 'error'
          ? h(PanelError, { t, title: t('routing.loadFailed'), message: panel.error, onRetry: panel.reload })
          : null,
        panel.status === 'ready'
          ? h(Section, { title: t('routing.chains'), hint: t('routing.chainsHint') },
            h('div', { className: 'ofm_row' }, h(EffectBadge, { t, kind: 'live' })),
            h('p', { className: 'ofm_note' }, t('routing.ioNote')),
            ioError === '' ? null : h('div', { className: 'ofm_callout ofm_error', role: 'alert' }, ioError),
            // The editor renders full width above the list rather than inside a
            // grid cell: a chain's member list and its picker need the room, and a
            // form squeezed into a 252 px column is a form nobody can order.
            editing !== null
              ? h(ChainEditor, {
                t, models, paused, chain: editing.chain,
                onSave: save, onCancel: () => setEditing(null),
              })
              : chains.length === 0
                ? h('div', { className: 'ofm_panel' },
                  h('div', { className: 'ofm_paneltitle' }, t('routing.empty')),
                  h('p', { className: 'ofm_note' }, t('routing.emptyHint')),
                  h('div', { className: 'ofm_row' },
                    autoButton,
                    h(Button, { kind: 'primary', onClick: () => setEditing({ chain: blank }) }, t('routing.newChain'))))
                : h('div', { className: 'ofm_row' },
                  autoButton,
                  h(Button, { kind: 'primary', onClick: () => setEditing({ chain: blank }) }, t('routing.newChain'))),
            chains.length === 0 ? null : h('div', { className: 'ofm_grid' }, chains.map((chain, index) => h(ChainCard, {
              key: chain.id, t, index, chain, lookup, maintenance: paused.has(chain.id),
              resolved: resolvedOf(chain), missing: missingOf(chain),
              capacity: (panel.data?.usable ?? []).find(row => row.id === chain.id),
              confirming: confirm === chain.id,
              onEdit: () => setEditing({ chain }),
              onDelete: () => { if (confirm === chain.id) void remove(chain.id); else setConfirm(chain.id) },
            }))),
            confirm === '' ? null : h('p', { className: 'ofm_note' }, t('routing.deleteWarn')))
          : null)
    }

    // ── settings page ─────────────────────────────────────────────────────────
