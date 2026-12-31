import { t } from './i18n.mjs'

/** @param {import('./types').ServiceSettings['egress']} egress */
function egressDraft(egress) {
  const subscriptionConfigured = egress?.hasUrl || egress?.hasMihomoPath || (egress?.subscriptionIntervalSeconds ?? 86400) !== 86400
  return {
    egressEnabled: egress?.enabled,
    egressMode: /** @type {'client' | 'subscription'} */ (egress?.mode === 'subscription' && subscriptionConfigured ? 'subscription' : 'client'),
    egressUrl: '',
    egressClearUrl: false,
    mihomoPath: '',
    clearMihomoPath: false,
    subscriptionIntervalSeconds: String(egress?.subscriptionIntervalSeconds ?? 86400),
  }
}

function changedFields(draft, baseline) {
  return Object.keys(baseline).some(key => draft[key] !== baseline[key])
}

/** @param {import('./types').ServiceSettings} settings */
export function settingsDraft(settings) {
  return {
    enabled: settings.enabled,
    exposeRegionModels: settings.exposeRegionModels,
    streamRecovery: settings.streamRecovery,
    standaloneProbe: settings.standaloneProbe,
    autoProbeModels: settings.autoProbeModels === true,
    defaultMaxTokens: String(settings.defaultMaxTokens),
    probeIntervalMinutes: String(settings.probeIntervalMinutes),
    // The free lane's exit pool. The server sends masked labels only, so the
    // draft starts empty: an edit means pasting the whole list again, the same
    // trade the desktop page makes for a credential-shaped field.
    laneExits: '',
    laneMaxTries: String(settings.freeLane?.maxTries ?? 3),
    // Optional HTTPS material for the local gateway. Absolute paths; empty
    // means HTTP. Env `OFM_TLS_CERT` / `OFM_TLS_KEY` override these.
    tlsCertPath: settings.tlsCertPath ?? '',
    tlsKeyPath: settings.tlsKeyPath ?? '',
    ...egressDraft(settings.egress),
  }
}

/** @param {ReturnType<typeof settingsDraft>} draft
 * @param {import('./types').ServiceSettings} saved */
export function settingsChanged(draft, saved) {
  return changedFields(draft, settingsDraft(saved))
}

/** 轮询可以更新基线，但不能覆盖草稿或正在保存的输入。
 * @param {{ saved: import('./types').ServiceSettings, draft: ReturnType<typeof settingsDraft> }} state
 * @param {import('./types').ServiceSettings} saved
 * @param {boolean} saving */
export function syncSettings(state, saved, saving) {
  if (!saving && !settingsChanged(state.draft, state.saved)) return { saved, draft: settingsDraft(saved) }
  // Keep only local edits as the server refreshes the other outlet fields.
  // Losing the management session must also discard any pending private fields.
  const previous = egressDraft(state.saved.egress)
  const incoming = egressDraft(saved.egress)
  const draft = { ...state.draft }
  for (const key of Object.keys(previous)) {
    if (!saved.egress || draft[key] === previous[key]) draft[key] = incoming[key]
  }
  return { saved, draft }
}

/** Only form-owned settings are submitted; preserve per-model choices made elsewhere.
 * @param {ReturnType<typeof settingsDraft>} draft
 * @param {import('./types').ServiceSettings} [saved] */
export function validateSettingsDraft(draft, saved) {
  /** @type {Partial<Record<'defaultMaxTokens' | 'probeIntervalMinutes' | 'laneMaxTries' | 'subscriptionIntervalSeconds' | 'mihomoPath' | 'tlsCertPath' | 'tlsKeyPath', string>>} */
  const errors = {}
  const previous = egressDraft(saved?.egress)
  const writeEgress = draft.egressEnabled !== undefined && (!saved || (saved.egress && changedFields(draft, previous)))
  const subscription = writeEgress && draft.egressMode === 'subscription'
  const path = (draft.mihomoPath ?? '').trim()
  if (subscription && !draft.clearMihomoPath && path.length > 2048) errors.mihomoPath = t('cfg.eacEgressPathLimit')
  const numbers = [
    ['defaultMaxTokens', 'cfg.maxTokens', 512, 131072],
    ['probeIntervalMinutes', 'cfg.interval', 1, 1440],
    ['laneMaxTries', 'cfg.laneMaxTries', 1, 8],
  ]
  if (subscription) numbers.push(['subscriptionIntervalSeconds', 'cfg.eacEgressInterval', 60, 604800])
  for (const [key, labelKey, min, max] of numbers) {
    const raw = String(draft[key] ?? '').trim()
    const value = Number(raw)
    if (!raw || !Number.isInteger(value) || value < min || value > max) {
      errors[key] = t.format('cfg.rangeError', { label: t(labelKey), min, max })
    }
  }
  const laneExits = String(draft.laneExits ?? '').split('\n').map(line => line.trim()).filter(line => line !== '')
  for (const [key, labelKey] of [['tlsCertPath', 'cfg.tlsCert'], ['tlsKeyPath', 'cfg.tlsKey']]) {
    const file = String(draft[key] ?? '').trim()
    if (file.length > 2048) errors[key] = t('cfg.tlsPathLimit')
    else if (file !== '' && !/^(?:[A-Za-z]:[\\/]|\/)/.test(file)) errors[key] = t.format('cfg.tlsPathAbsolute', { label: t(labelKey) })
  }
  if ((String(draft.tlsCertPath ?? '').trim() === '') !== (String(draft.tlsKeyPath ?? '').trim() === '')) {
    errors.tlsCertPath = t('cfg.tlsPair')
  }
  // An empty box means "keep the stored list", so the patch only carries the
  // exits when the owner actually typed some.
  const freeLane = { maxTries: Number(draft.laneMaxTries) }
  if (laneExits.length > 0) freeLane.proxies = laneExits
  return {
    errors,
    patch: Object.keys(errors).length ? null : {
      enabled: draft.enabled, exposeRegionModels: draft.exposeRegionModels,
      streamRecovery: draft.streamRecovery, standaloneProbe: draft.standaloneProbe,
      autoProbeModels: draft.autoProbeModels,
      defaultMaxTokens: Number(draft.defaultMaxTokens), probeIntervalMinutes: Number(draft.probeIntervalMinutes),
      tlsCertPath: String(draft.tlsCertPath ?? '').trim(),
      tlsKeyPath: String(draft.tlsKeyPath ?? '').trim(),
      freeLane,
      ...(writeEgress && { egress: {
        enabled: draft.egressEnabled === true,
        mode: draft.egressMode,
        ...(String(draft.egressUrl ?? '').trim() ? { url: String(draft.egressUrl).trim() } : {}),
        ...(draft.egressClearUrl === true ? { clearUrl: true } : {}),
        ...(subscription && (draft.clearMihomoPath || path) && { mihomoPath: draft.clearMihomoPath ? '' : path }),
        ...(subscription && draft.subscriptionIntervalSeconds !== previous.subscriptionIntervalSeconds && {
          subscriptionIntervalSeconds: Number(draft.subscriptionIntervalSeconds),
        }),
      } }),
    },
  }
}
