    function GatewayPage(props) {
      const { t, ctx } = props
      const { available, rpc } = useChannelRpc(ctx)
      const [status, setStatus] = useState(undefined)
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState('')
      const [keyShown, setKeyShown] = useState(false)
      const [relay, setRelay] = useState(undefined)
      const [relayKey, setRelayKey] = useState('')
      const [relayBusy, setRelayBusy] = useState(false)
      const [gatewayKeys, setGatewayKeys] = useState([])
      const [gatewayKeysError, setGatewayKeysError] = useState('')
      const [newGatewayKey, setNewGatewayKey] = useState('')
      const [keyLabel, setKeyLabel] = useState('')
      const [keyModels, setKeyModels] = useState('')
      const [keyScopes, setKeyScopes] = useState(['models:read', 'chat:write'])
      const [keyLimits, setKeyLimits] = useState({ rpm: '', tpm: '', concurrency: '' })
      const [keyBusy, setKeyBusy] = useState(false)
      // 免费车道转发端口的接入配方。它和上面这块网关是两条独立监听：这里的地址与
      // 密钥由宿主按实际绑定的端口生成，端口没开就只给一句说明而不是一堆会骗人的
      // 配方（未启用时 /clients 回的是占位端口与占位 Key）。
      const clients = usePanel(() => api('/clients'), [])

      const loadGateway = useCallback(async () => {
        if (!available) return
        try { setStatus(await rpc('gateway.getEnabled', {}, 30_000)) } catch (error) { setNotice(String(error?.message ?? error)) }
      }, [available, rpc])
      const loadRelay = useCallback(async () => {
        try { setRelay(await api('/chan-gateway')) } catch { setRelay(null) }
      }, [])
      const loadGatewayKeys = useCallback(async () => {
        try {
          const value = await api('/gateway/keys', { timeout: 20000 })
          setGatewayKeys(Array.isArray(value.keys) ? value.keys : [])
          setGatewayKeysError('')
        } catch (error) { setGatewayKeysError(String(error?.message ?? error)) }
      }, [])
      useEffect(() => { void loadGateway(); void loadRelay(); void loadGatewayKeys() }, [loadGateway, loadRelay, loadGatewayKeys])

      const toggleGateway = async enabled => {
        setBusy(true); setNotice('')
        try { setStatus(await rpc('gateway.setEnabled', { enabled }, 60_000)) } catch (error) { setNotice(String(error?.message ?? error)) } finally { setBusy(false) }
      }
      const applyRelay = async patch => {
        setRelayBusy(true); setNotice('')
        try { setRelay(await post('/chan-gateway/apply', patch)) } catch (error) { setNotice(String(error?.message ?? error)) } finally { setRelayBusy(false) }
      }
      const showRelayKey = async () => {
        try { setRelayKey((await api('/chan-gateway/key')).key ?? '') } catch { setRelayKey('') }
      }
      const createKey = async () => {
        if (keyBusy) return
        setGatewayKeysError('')
        setKeyBusy(true)
        try {
          const modelsList = keyModels.split(/[\s,]+/).map(value => value.trim()).filter(Boolean)
          const limits = Object.fromEntries(Object.entries(keyLimits).map(([key, value]) => [key, Number(value)])
            .filter(([, value]) => Number.isSafeInteger(value) && value > 0))
          const value = await post('/gateway/keys', { label: keyLabel.trim(), scopes: keyScopes, ...(modelsList.length ? { models: modelsList } : {}), ...(Object.keys(limits).length ? { limits } : {}) }, 20000)
          setNewGatewayKey(value.key ?? '')
          setGatewayKeys(Array.isArray(value.keys) ? value.keys : [])
          setKeyLabel('')
        } catch (error) { setGatewayKeysError(String(error?.message ?? error)) }
        finally { setKeyBusy(false) }
      }
      const revokeKey = async id => {
        if (!window.confirm(t('gw.keysRevokeConfirm'))) return
        try {
          const value = await post('/gateway/keys/revoke', { id }, 20000)
          setGatewayKeys(Array.isArray(value.keys) ? value.keys : [])
        } catch (error) { setGatewayKeysError(String(error?.message ?? error)) }
      }

      // The RPC returns structured values, not strings: `address` is
      // { host, port } and `apiKey` is { value, fromEnv, path } — rendering
      // either directly hands React an object, which is a crash (#31), not a
      // wrong sentence.
      const address = status?.address ?? null
      const gatewayUrl = address !== null && typeof address === 'object'
        ? `http://${address.host}:${address.port}/v1`
        : ''
      const apiKeyInfo = typeof status?.apiKey === 'object' && status?.apiKey !== null ? status.apiKey : null
      const apiKeyValue = apiKeyInfo?.value ?? ''
      const models = status?.models ?? []
      return h('div', { className: 'ofm_page' },
        h(PageHero, { title: t('gw.title'), sub: t('gw.sub') },
          h(Button, { onClick: () => { void loadGateway(); void loadRelay() } }, t('dash.refresh'))),
        notice !== '' ? h('div', { className: 'ofm_callout ofm_error' }, h('div', null, notice)) : null,
        h(Section, { title: t('gw.gatewayTitle'), hint: t('gw.gatewayHint') },
          status === undefined ? h('div', { className: 'ofm_skel', style: { minHeight: 96 } })
            : h('div', { className: 'ofm_panel' },
              h('div', { className: 'ofm_row' },
                h(Pill, { strong: true, tone: status.running === true ? 'ok' : 'warn' }, status.running === true ? t('gw.running') : t('gw.stopped')),
                status.blockedByEnv === true ? h(Pill, { tone: 'err' }, t('gw.envBlocked')) : null,
                h(Switch, { checked: status.enabled === true, label: t('gw.switch'), onChange: () => void toggleGateway(status.enabled !== true), disabled: busy })),
              h('div', { className: 'ofm_row' },
                h('span', { className: 'ofm_note' }, t('gw.endpoint')),
                gatewayUrl === '' ? h('span', { className: 'ofm_note' }, '—')
                  : h(Fragment, null, h('code', { className: 'ofm_mono' }, gatewayUrl), h(Button, { kind: 'ghost', onClick: () => copy(gatewayUrl, () => {}) }, t('eac.copy')))),
              h('div', { className: 'ofm_row' },
                h('span', { className: 'ofm_note' }, t('gw.key')),
                apiKeyValue === '' ? h('span', { className: 'ofm_note' }, t('gw.keyNone'))
                  : h(Fragment, null,
                    h('code', { className: 'ofm_mono' }, keyShown ? apiKeyValue : '••••••••••••••••'),
                    h(Button, { kind: 'ghost', onClick: () => setKeyShown(value => !value) }, keyShown ? t('gw.hide') : t('gw.show')),
                    h(Button, { kind: 'ghost', onClick: () => copy(apiKeyValue, () => {}) }, t('eac.copy'))),
                h('span', { className: 'ofm_note' }, apiKeyInfo === null ? t('gw.keyNoneHint') : t('gw.keyNote'))),
              h('div', { className: 'ofm_row' },
                h('span', { className: 'ofm_note' }, `${t('gw.models')} ${models.length}`),
                h('span', { className: 'ofm_note' }, t('gw.portNote'))))),
        h(Section, { title: t('gw.relayTitle'), hint: t('gw.relayHint') },
          /* `loadRelay` records a failed read as `null`, not `undefined` — an
             older host without /chan-gateway used to crash the whole page on
             `relay.relay`. Null means "the host does not expose it", which is a
             sentence, not a skeleton and not a dereference. */
          relay === null ? h('p', { className: 'ofm_note' }, t('gw.relayUnavailable'))
            : relay === undefined ? h('div', { className: 'ofm_skel', style: { minHeight: 96 } })
            : h('div', { className: 'ofm_panel' },
              h('div', { className: 'ofm_row' },
                h(Pill, { strong: true, tone: relay.relay?.running === true ? 'ok' : 'warn' }, relay.relay?.running === true ? t('gw.running') : t('gw.stopped')),
                h(Switch, {
                  checked: relay.relay?.enabled === true, label: t('gw.relaySwitch'), disabled: relayBusy,
                  onChange: () => void applyRelay({ enabled: relay.relay?.enabled !== true }),
                })),
              relay.relay?.error ? h('div', { className: 'ofm_callout ofm_error' }, h('div', null, relay.relay.error)) : null,
              h('div', { className: 'ofm_row' },
                h('div', { className: 'ofm_field' }, h('span', null, t('gw.relayBind')),
                  h('select', {
                    className: 'ofm_input', value: relay.relay?.host ?? '127.0.0.1',
                    onChange: event => void applyRelay({ host: event.target.value }),
                  },
                  h('option', { value: '127.0.0.1' }, t('gw.bindLocal')),
                  h('option', { value: '0.0.0.0' }, t('gw.bindLan')))),
                h('div', { className: 'ofm_field' }, h('span', null, t('gw.relayPort')),
                  h('input', {
                    className: 'ofm_input', type: 'number', min: 0, max: 65535, style: { width: 120 },
                    defaultValue: relay.relay?.port ?? 18326,
                    onBlur: event => { const port = Number(event.target.value); if (Number.isInteger(port) && port >= 0 && port <= 65535 && port !== (relay.relay?.port ?? 0)) void applyRelay({ port }) },
                  }))),
              relay.relay?.running === true ? h('div', { className: 'ofm_row' },
                h('span', { className: 'ofm_note' }, t('gw.relayUrl')),
                h('code', { className: 'ofm_mono' }, `http://${relay.relay.host === '0.0.0.0' || relay.relay.host === '::' ? '<lan-ip>' : relay.relay.host}:${relay.relay.port}/v1`),
                h(Button, { kind: 'ghost', onClick: () => copy(`http://${relay.relay.host}:${relay.relay.port}/v1`, () => {}) }, t('eac.copy'))) : null,
              h('div', { className: 'ofm_row' },
                h('span', { className: 'ofm_note' }, t('gw.relayKey')),
                h('code', { className: 'ofm_mono' }, relayKey === '' ? '••••••••••••••••' : relayKey),
                h(Button, { kind: 'ghost', onClick: () => { if (relayKey === '') void showRelayKey(); else setRelayKey('') } }, relayKey === '' ? t('gw.show') : t('gw.hide')),
                relayKey === '' ? null : h(Button, { kind: 'ghost', onClick: () => copy(relayKey, () => {}) }, t('eac.copy')),
                h(Button, {
                  kind: 'ghost', disabled: relayBusy,
                  onClick: async () => { try { setRelayKey((await post('/chan-gateway/rotate')).key ?? '') } catch (error) { setNotice(String(error?.message ?? error)) } },
                }, t('gw.rotate'))),
              h('p', { className: 'ofm_note' }, t('gw.relayNote')),
              h('p', { className: 'ofm_note' }, t('gw.freeLaneNote')))),
        h(Section, { title: t('gw.keysTitle'), hint: t('gw.keysHint') },
          h('div', { className: 'ofm_panel' },
            gatewayKeysError !== '' ? h('div', { className: 'ofm_callout ofm_error', role: 'alert' }, gatewayKeysError) : null,
            h('div', { className: 'ofm_row' },
              h('div', { className: 'ofm_field', style: { flex: '1 1 200px' } }, h('span', null, t('gw.keysLabel')),
                h('input', { className: 'ofm_input', value: keyLabel, maxLength: 80, placeholder: t('gw.keysLabelPlaceholder'), onChange: event => setKeyLabel(event.target.value) })),
              h('div', { className: 'ofm_field', style: { flex: '1 1 220px' } }, h('span', null, t('gw.keysModels')),
                h('input', { className: 'ofm_input', value: keyModels, placeholder: 'vendor/model, vendor/model-2', onChange: event => setKeyModels(event.target.value) }))),
            h('div', { className: 'ofm_row' }, ['models:read', 'chat:write', 'responses:write', 'messages:write'].map(scope =>
              h('label', { key: scope, className: 'ofm_note' }, h('input', { type: 'checkbox', checked: keyScopes.includes(scope), onChange: () => setKeyScopes(current => current.includes(scope) ? current.filter(value => value !== scope) : [...current, scope]) }), ` ${scope}`))),
            h('div', { className: 'ofm_row' }, [['rpm', t('gw.keysRpm')], ['tpm', t('gw.keysTpm')], ['concurrency', t('gw.keysConcurrency')]].map(([key, label]) =>
              h('div', { className: 'ofm_field', style: { flex: '1 1 120px' }, key }, h('span', null, label),
                h('input', { className: 'ofm_input', inputMode: 'numeric', value: keyLimits[key], placeholder: t('gw.keysUnlimited'), onChange: event => setKeyLimits(current => ({ ...current, [key]: event.target.value.replace(/[^\d]/g, '') })) })))),
            h('div', { className: 'ofm_row' }, h('button', { type: 'button', className: 'ofm_btn', disabled: keyBusy || keyLabel.trim() === '' || keyScopes.length === 0, onClick: () => void createKey() }, t('gw.keysCreate'))),
            newGatewayKey !== '' ? h('div', { className: 'ofm_callout' }, h('div', null, t('gw.keysOnce')), h('code', { className: 'ofm_mono' }, newGatewayKey), h(Button, { kind: 'ghost', onClick: () => copy(newGatewayKey, () => {}) }, t('eac.copy'))) : null,
            h('div', { className: 'ofm_tablewrap' }, h('table', { className: 'ofm_table' },
              h('thead', null, h('tr', null, h('th', null, t('gw.keysName')), h('th', null, t('gw.keysScopes')), h('th', null, t('gw.keysModelsColumn')), h('th', null, t('gw.keysLimits')), h('th', null, t('gw.keysUsage')), h('th', null, t('gw.keysCreated')), h('th', null, ''))),
              h('tbody', null, gatewayKeys.map(key => h('tr', { key: key.id },
                h('td', null, key.label, h('div', { className: 'ofm_note' }, key.prefix + '…')),
                h('td', null, (key.scopes ?? []).join(', ')),
                h('td', null, key.models?.length ? key.models.join(', ') : t('gw.keysAllModels')),
                h('td', null, key.limits ? [key.limits.rpm ? `RPM ${key.limits.rpm}` : '', key.limits.tpm ? `TPM ${key.limits.tpm}` : '', key.limits.concurrency ? `${t('gw.keysConcurrency')} ${key.limits.concurrency}` : ''].filter(Boolean).join(' · ') : t('gw.keysUnlimited')),
                h('td', null, key.usage ? `${key.usage.requests} / ${key.usage.failed} · ~${key.usage.tokens}${key.usage.estimatedTokens ? ' (est.)' : ''}` : t('gw.keysNoUsage')),
                h('td', null, new Date(key.createdAt).toLocaleString()),
                h('td', null, h('button', { type: 'button', className: 'ofm_btn ghost', onClick: () => void revokeKey(key.id) }, t('gw.keysRevoke'))))))))))) ,
        h(Section, { title: t('gw.clientsTitle'), hint: t('gw.clientsHint') },
          clients.status === 'loading' ? h('div', { className: 'ofm_skel', style: { minHeight: 96 } })
            : clients.status === 'error'
              ? h(PanelError, { t, title: t('gw.clientsTitle'), message: clients.error, onRetry: clients.reload })
              // The recipes are generated from the port that actually bound, so a
              // listener that is off has nothing honest to print: the route answers
              // with a placeholder port and a placeholder key, and a pasted
              // placeholder is a client that silently fails to connect.
              : clients.data?.running !== true
                ? h('div', { className: 'ofm_callout ofm_rise' },
                  h('div', null, h('b', null, t('gw.clientsOff')), h('div', null, t('gw.clientsOffHint'))))
                : h('div', { className: 'ofm_panel ofm_rise' },
                  h('div', { className: 'ofm_row' },
                    h('span', { className: 'ofm_note' }, t('forward.baseUrl')),
                    h('code', { className: 'ofm_mono' }, clients.data.baseUrl),
                    h(CopyButton, { t, text: clients.data.baseUrl }),
                    h('span', { className: 'ofm_note' }, t('gw.clientsModels').replace('{n}', String((clients.data.models ?? []).length)))),
                  clients.data.lanUrl === '' ? null
                    : h('div', { className: 'ofm_row' },
                      h('span', { className: 'ofm_note' }, t('forward.lanUrl')),
                      h('code', { className: 'ofm_mono' }, clients.data.lanUrl),
                      h(CopyButton, { t, text: clients.data.lanUrl })),
                  h('div', { className: 'ofm_duo' }, (clients.data.snippets ?? []).map((snippet, index) => h('div', {
                    key: snippet.id, className: 'ofm_card ofm_rise',
                    style: { animationDelay: `${Math.min(index, 8) * 22}ms` },
                  },
                  h('div', { className: 'ofm_cardhead' },
                    h('span', { className: 'ofm_cardname' }, snippet.name),
                    h('span', { className: 'ofm_tag' }, snippet.language)),
                  h('pre', { className: 'ofm_snippet' }, snippet.body),
                  h('div', { className: 'ofm_row' }, h(CopyButton, { t, text: snippet.body })))))))
    }

    /** Shared page hero for the three gateway-console pages. The caller
     *  renders the copy: literal t() calls stay visible to the copy lint. */
