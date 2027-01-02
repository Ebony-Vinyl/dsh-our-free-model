/**
 * Plugin-owned durable state: user settings, usage history, probe results, and
 * the forward proxy's key ring.
 *
 * Storage is a plain JSON file under the harness home rather than a harness
 * service on purpose. The settings seam changed shape between the two kernel
 * lines this plugin has to run on (the older one exposes a registrable
 * namespace, the newer one projects volatile plugin config), and the storage
 * domain needs composition rows a bare profile may not mount. A file the plugin
 * owns behaves identically on both, and usage history is high-cardinality
 * telemetry that does not belong in a configuration document anyway.
 *
 * Writes are coalesced and land through a temp file + rename, so a crash mid
 * write cannot leave a truncated store.
 *
 * @module src/store.js
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { restrictPermissions } from './open-external.js'

/** Same resolution the harness home-paths helper uses: `$DSH_HOME` else `~/.dsh`. */
export function resolveDshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return path.join(os.homedir(), '.dsh')
}

export const DATA_DIR_NAME = 'our-free-model'

/** Bumped when the shape or the meaning of a stored field changes. */
export const STATS_VERSION = 3

function backupCorruptJson(file) {
  const backup = `${file}.corrupt-${Date.now()}-${process.pid}`
  try {
    fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL)
  } catch (error) {
    if (error?.code === 'ENOENT' && !fs.existsSync(file)) return
    throw error
  }
  restrictPermissions(backup)
  return backup
}

export class JsonStore {
  /**
   * @param {string} file - absolute path
   * @param {object} initial - value used when the file does not exist yet
   * @param {{log?: (message: string) => void, migrate?: (value: object, onRepair: () => void) => object}} [options]
   */
  constructor(file, initial, { log, migrate } = {}) {
    this.file = file
    this.value = initial
    this.dirty = false
    this.timer = undefined
    this.disposed = false
    this.log = log
    this.migrate = migrate
    this.backupBeforeWrite = false
    this.writeFailed = false
    this.load()
  }

  load() {
    let parsed
    try {
      parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      if (!isStoredRow(parsed)) throw new TypeError('expected a JSON object')
    } catch (error) {
      if (error?.code === 'ENOENT') return
      // Even stores without a migration must preserve the original before a
      // scheduled flush replaces it with defaults. Retry at flush on failure.
      this.backupBeforeWrite = true
      try {
        backupCorruptJson(this.file)
        this.backupBeforeWrite = false
      } catch { /* retain the original and keep using the in-memory defaults */ }
      return
    }
    const loaded = { ...this.value, ...parsed }
    const restored = this.migrate?.(loaded, () => { this.backupBeforeWrite = true }) ?? loaded
    this.value = restored
    if (restored !== loaded) this.schedule()
  }

  get() {
    return this.value
  }

  /** Merge a patch in and schedule the write. Returns the new value. */
  update(patch) {
    if (this.disposed) return this.value
    this.value = { ...this.value, ...patch }
    this.schedule()
    return this.value
  }

  /** Mutate through a callback; used for read-modify-write on nested state. */
  edit(mutate) {
    if (this.disposed) return this.value
    const next = mutate(structuredClone(this.value))
    if (next !== undefined) this.value = next
    this.schedule()
    return this.value
  }

  schedule(delayMs = 800) {
    if (this.disposed) return
    this.dirty = true
    if (this.timer !== undefined) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.flush()
    }, delayMs)
    // Telemetry must never hold the process open.
    this.timer.unref?.()
  }

  flush() {
    if (!this.dirty || this.disposed) return
    this.dirty = false
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      if (this.backupBeforeWrite) {
        const backup = backupCorruptJson(this.file)
        this.backupBeforeWrite = false
        if (backup !== undefined) this.log?.(`our-free-model: saved the original ${path.basename(this.file)} as ${path.basename(backup)} before repairing it`)
      }
      const temp = `${this.file}.${process.pid}.tmp`
      fs.writeFileSync(temp, JSON.stringify(this.value, undefined, 2), { mode: 0o600 })
      restrictPermissions(temp)
      fs.renameSync(temp, this.file)
      this.writeFailed = false
    } catch (error) {
      // fail-soft: the next mutation retries, and nothing downstream depends on
      // it — but a home that cannot be written to loses every statistic and
      // every acknowledged setting, so the first failure gets said out loud
      // instead of rotting silently (repeat failures stay quiet: one line per
      // incident, not one per scheduled flush).
      // Re-arm `dirty`: it was cleared before the attempt, so dispose()'s
      // final flush would otherwise skip a write that never landed and drop
      // the session's last changes silently.
      this.dirty = true
      if (!this.writeFailed) {
        this.writeFailed = true
        this.log?.(`our-free-model: could not persist ${path.basename(this.file)} (${error?.message ?? error}); changes are kept in memory only`)
      }
    }
  }

  dispose() {
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined }
    // Persist what this generation changed, THEN lock the store: late callbacks
    // from a hot-reloaded-away generation (an in-flight feed poll, a pending
    // update check) must never write over the successor generation's state.
    // The disposal order makes this safe — the successor's stores are created
    // only after the previous generation's disposers have run.
    this.flush()
    this.disposed = true
    this.dirty = false
  }
}

/** `YYYY-MM-DD` in the machine's own calendar, which is what a heatmap needs. */
export function dayKey(at = Date.now()) {
  const date = new Date(at)
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export const VISIBILITY_LANES = Object.freeze([
  'free', 'kilo', 'eac', 'aggregate', 'subscription', 'combo', 'account', 'extension',
])
const VISIBILITY_LANE_ORDER = new Map(VISIBILITY_LANES.map((lane, index) => [lane, index]))
const VISIBILITY_LANE_SET = new Set(VISIBILITY_LANES)

export const SETTINGS_INITIAL = {
  version: 1,
  /** Master switch: when off the routes stay registered but serve nothing. */
  enabled: true,
  /** Allow installing unsigned local plugin packages from disk. Off by
   *  default: the signed marketplace is the trust root, and a local package is
   *  an explicit developer action with its own warning and badge. */
  developerPlugins: false,
  /** Install extension updates automatically once the registry tick runs and
   *  the newer version has soaked past its supply-chain window (see
   *  AUTO_UPDATE_SOAK_MS in src/extensions.js). Off by default: the update
   *  badge is the prompt, the button is the decision. */
  autoUpdateExtensions: false,
  /** Show region-limited models in the picker as soon as they answer. */
  exposeRegionModels: true,
  /** Advertisement only: retain catalog entries and historical model resolution. */
  hiddenModelIds: [],
  hideFreeModels: false,
  hideEacModels: false,
  /** Optional bulk rule layered over the legacy exact/group rules. In
   *  allowlist mode an unselected row stays advertised only if no other
   *  visibility rule hides it. */
  visibilityPolicy: {
    mode: 'blocklist',
    hiddenLanes: [],
    visibleIds: [],
  },
  /** Minutes between background catalog refreshes. Automatic availability
   *  probing is disabled by owner policy; only the manual reprobe button sends
   *  probe requests. Since 2.8.1 this cadence also cannot re-fetch the listing
   *  more often than once a listing window (see src/core/runtime.js). */
  probeIntervalMinutes: 15,
  /**
   * Opt-in automatic availability probing. Off by default: a periodic probe
   * spends one request per model on the upstream's quota. When on, the same
   * interval also re-tests models and lets the catalog drop the ones that
   * answer "model not found" (see src/model-test.js).
   */
  autoProbeModels: false,
  /**
   * The OpenCode lane's own exit pool (issue #708's method).
   *
   * The free tier's usage ceiling is counted per egress IP, so moving this
   * lane's requests through another exit is the one lever that moves the
   * counter. One address is not enough: a burned IP answers with a multi-hour
   * `Retry-After`, and the lane needs somewhere to go within the same turn.
   *
   *   `proxies`  one address per entry; `http`/`https`/`socks5`/`socks5h`, and
   *              a `#pool` (or `pool+`) suffix marks a rotating pool endpoint
   *              that is never cooled. Empty means the global outlet when one
   *              runs, then the HTTP(S)_PROXY environment, then direct.
   *   `maxTries` how many distinct exits one request may walk.
   *
   * `proxyUrl` is the pre-pool single-address field, kept so an older settings
   * file still works: it is folded into `proxies` when the list is empty.
   * Nothing here rotates on its own — an exit is skipped only after the upstream
   * said that exit is spent.
   */
  freeLane: { proxies: [], proxyUrl: '', maxTries: 3 },
  /** Scoped gateway credentials. Only SHA-256 digests and public prefixes persist. */
  gatewayKeys: [],
  /** User-defined channel directory order and hidden entries. */
  channelPreferences: { order: [], hidden: [] },
  /** Serve the OpenAI-compatible forward listener for other local harnesses. */
  forward: {
    enabled: false,
    host: '127.0.0.1',
    port: 18899,
    /** Reach that listener from other machines on the network; off by default,
     *  binds a routable address, and demands a key of its own (`forwardLanKey`). */
    lan: { enabled: false, port: 0 },
  },
  /**
   * Optional HTTPS for the forward listener and its LAN relay. Both absolute
   * paths must be set; empty means HTTP (the historical default). The env
   * variables `OFM_TLS_CERT` / `OFM_TLS_KEY` override these.
   */
  tlsCertPath: '',
  tlsKeyPath: '',
  /** Route inference/probe traffic through an outlet. `mode: 'subscription'`
   *  spawns a local mihomo that load-balances a Clash subscription; `mode:
   *  'client'` dials one http/https/socks5/socks5h URL directly. Off by
   *  default — requests go straight out until this is turned on. */
  egress: { enabled: false, mode: 'subscription', url: '', mihomoPath: '', subscriptionIntervalSeconds: 86400 },
  /** Expose the absorbed channels' OpenAI gateway (the pack's loopback
   *  listener) to other machines under this plugin's own key. Off by default:
   *  a LAN listener is a door, and doors stay shut until asked for. */
  chanGateway: {
    relay: { enabled: false, host: '127.0.0.1', port: 18326, key: '' },
  },
  /** Cap a turn's output so a slow lane cannot run away. */
  defaultMaxTokens: 32768,
  /** 所有模型默认允许一次纯推理检查点续写，false 可关闭。 */
  streamRecovery: true,
  /** Token savers. Tool-output compaction is on by default — it is invisible to
   *  the model's reasoning (the compacted text is what the model reads) and the
   *  result is auditable in the transcript. Prompt-level shaping changes the
   *  assistant's voice, so every level starts `off`. */
  tokenSaver: {
    enabled: true,
    rtk: true,
    prompts: { caveman: 'off', ponytail: 'off' },
    /** Headroom compresses the whole transcript through an external service
     *  (`headroom`, default http://localhost:8787) — the one saver this plugin
     *  does not carry in-process, so it ships off and fails open: a proxy that
     *  is down, slow or malformed costs the request nothing but its savings. */
    headroom: { enabled: false, url: '', compressUserMessages: false, timeoutMs: 3000 },
  },
  /** The aggregate lane: third-party providers reached with the user's own key.
   *  Keys live in this 0600 file, never in a shared settings document, and the
   *  API masks them on the way out. */
  aggregate: {
    enabled: true,
    providers: {},
  },
  /** Named fallback chains. A combo is a virtual model whose answer comes from
   *  the first link that produces output; see src/combos.js.
   *  Ships one sensible default so a fresh install shows a single "推荐免费组"
   *  entry instead of a dozen free models; users can edit/disable it in settings. */
  combos: [
    {
      id: 'combo:recommended-free',
      name: '推荐免费组',
      models: ['deepseek-v4.1-flash-free', 'glm-5.3-flash-free', 'space-bunny-free'],
      strategy: 'fallback',
      stickyLimit: 1,
      enabled: true,
    },
  ],
  /** The five local answers that avoid a provider call entirely: a quota probe,
   *  a shell command prefix, a session title, a suggestion, a filepath list.
   *  They are pure request-shape matches, so a false positive would answer a real
   *  question with a canned string — each is individually switchable, and the
   *  detector is conservative enough to be off for anything else. */
  localOptimize: { enabled: true, quota: true, prefix: true, title: true, suggestion: true, filepath: true },
  /** Acknowledged announcement copy version. */
  announcementAck: '',
  /** Acknowledged disclaimer copy version (src/disclaimer.js); 0 = not yet read. */
  disclaimerAck: 0,
  /** Last full catalog refresh timestamp. */
  catalogSyncedAt: 0,
  /** Legacy owner override for the retired manual announcement feed. Kept in
   *  the settings schema for upgrade compatibility; runtime ignores it. */
  feedUrl: '',
  /** Legacy manual-feed poll interval; kept for settings compatibility only. */
  feedPollMinutes: 30,
  /** Where the in-plugin feedback form submits. Empty keeps the built-in
   *  project server; an override lets a self-hosting operator point at their
   *  own collector. Feedback is never sent anywhere else. */
  feedbackUrl: '',
  /** GitHub login this install completed for the feedback form: `{ token,
   *  login, at }`, or null. The token only authorizes feedback submission —
   *  it is not an API credential and is never sent to a model endpoint. */
  feedbackAuth: null,
  /** Raise OS-level notifications for new announcements and updates (the
   *  browser asks for permission on the user's click). */
  notifyOs: false,
  /** Announcement ids the user has acknowledged. */
  announcementsAcked: [],
  /** Hours between automatic update checks; 0 disables them entirely. */
  updateCheckHours: 6,
  /** Update transport: auto (official + mirrors), official, github, mirror or npm. */
  updateSource: 'auto',
  /** Desktop installer transport: auto (official then mirrors), official or mirror. */
  desktopUpdateSource: 'auto',
  /** Version whose update availability has already been pushed. */
  updateNotifiedFor: '',
  /** Per-version update prompt preferences: "later" snoozes only the named
   *  version, and "never" silences only that version; a newer release prompts
   *  again. */
  updatePromptSnoozedVersion: '',
  updatePromptSnoozedUntil: 0,
  updatePromptNeverVersion: '',
  /** The desktop client shares the same per-version prompt semantics on its
   *  own release line. */
  desktopUpdatePromptSnoozedVersion: '',
  desktopUpdatePromptSnoozedUntil: 0,
  desktopUpdatePromptNeverVersion: '',
  /** Watch the installed package and hot-reload on change (development aid). */
  autoReloadWatch: false,
  /** Who owns the installed bytes: `self` updates in-app from the repository;
   *  `managed` — written by a distribution pack's installer, or passed as the
   *  bundle config `distribution` — stands the self-updater, the announcement
   *  feed and the hot reload down. The settings API never accepts this field,
   *  so an install that shipped managed stays managed. */
  distribution: 'self',
  /** When the running code was hot-reloaded into place, and how many times. */
  reloadedAt: 0,
  reloadCount: 0,
  /** The `reloadedAt` the browser has already acknowledged. Stored here, not
   *  in localStorage, so a new origin (another port or the desktop shell's
   *  random port) does not replay the same notice. */
  reloadNoticeSeen: 0,
  /** Version installed by the in-app upgrader, for the settings page. */
  installedVersion: '',
}

export const UPDATE_PROMPT_SNOOZE_MS = 24 * 60 * 60 * 1000

const promptVersion = value => typeof value === 'string' ? value.trim().slice(0, 64) : ''

/**
 * Viewer-safe update prompt state for one exact release version.
 *
 * A snooze or "never" only applies while the latest version still matches the
 * version the user answered for. When a newer release appears, both markers are
 * for an older version and the prompt becomes due again without clearing the
 * old preference.
 */
export function updatePromptView(settings, latest, available = true, now = Date.now(), prefix = 'updatePrompt') {
  const version = promptVersion(latest)
  const snoozedVersion = promptVersion(settings?.[`${prefix}SnoozedVersion`])
  const neverVersion = promptVersion(settings?.[`${prefix}NeverVersion`])
  const snoozedUntil = version !== '' && snoozedVersion === version
    ? Math.max(0, Number(settings?.[`${prefix}SnoozedUntil`]) || 0)
    : 0
  const never = version !== '' && neverVersion === version
  return {
    version,
    snoozedUntil,
    never,
    shouldPrompt: available === true && version !== '' && !never && snoozedUntil <= now,
  }
}

/**
 * Build the persisted patch for "later" or "never" on the current version.
 * Later expires after 24 hours; never remains scoped to this exact version.
 */
export function updatePromptPatch(settings, action, latest, now = Date.now(), prefix = 'updatePrompt') {
  if (action !== 'later' && action !== 'never') {
    throw Object.assign(new TypeError('update prompt action must be "later" or "never"'), { statusCode: 400 })
  }
  const version = promptVersion(latest)
  if (version === '') throw Object.assign(new Error('no update is available to prompt'), { statusCode: 409 })
  if (action === 'never') {
    return {
      [`${prefix}NeverVersion`]: version,
      [`${prefix}SnoozedVersion`]: '',
      [`${prefix}SnoozedUntil`]: 0,
    }
  }
  const patch = {
    [`${prefix}SnoozedVersion`]: version,
    [`${prefix}SnoozedUntil`]: now + UPDATE_PROMPT_SNOOZE_MS,
  }
  if (promptVersion(settings?.[`${prefix}NeverVersion`]) === version) patch[`${prefix}NeverVersion`] = ''
  return patch
}

const validHiddenModelId = value => typeof value === 'string' && value.length > 0
  && value.length <= 300 && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value)

const normalizedIds = value => [...new Set((Array.isArray(value) ? value : [])
  .filter(validHiddenModelId))].slice(0, 1000)

const normalizedLanes = value => [...new Set((Array.isArray(value) ? value : [])
  .filter(lane => VISIBILITY_LANE_SET.has(lane)))]
  .sort((left, right) => VISIBILITY_LANE_ORDER.get(left) - VISIBILITY_LANE_ORDER.get(right))

export function normalizeVisibilityPolicy(value) {
  return {
    mode: value?.mode === 'allowlist' ? 'allowlist' : 'blocklist',
    hiddenLanes: normalizedLanes(value?.hiddenLanes),
    visibleIds: normalizedIds(value?.visibleIds),
  }
}

export function publicModelVisibility(settings) {
  return {
    hiddenModelIds: [...new Set((Array.isArray(settings?.hiddenModelIds) ? settings.hiddenModelIds : [])
      .filter(validHiddenModelId))].slice(0, 1000),
    hideFreeModels: settings?.hideFreeModels === true,
    hideEacModels: settings?.hideEacModels === true,
    visibilityPolicy: normalizeVisibilityPolicy(settings?.visibilityPolicy),
  }
}

/** Reject the entire API patch before any setting is written. */
export function validateModelVisibility(patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw Object.assign(new TypeError('settings must be a JSON object'), { statusCode: 400 })
  }
  const result = {}
  for (const key of ['hideFreeModels', 'hideEacModels', 'hiddenModelIds']) {
    if (!Object.hasOwn(patch, key)) continue
    const value = patch[key]
    if (key === 'hiddenModelIds'
      ? !Array.isArray(value) || value.length > 1000 || value.some(id => !validHiddenModelId(id))
      : typeof value !== 'boolean') {
      throw Object.assign(new TypeError(`${key} must be ${key === 'hiddenModelIds' ? 'an array of at most 1000 nonempty model ids (up to 300 characters each)' : 'a boolean'}`), { statusCode: 400 })
    }
    result[key] = Array.isArray(value) ? [...new Set(value)] : value
  }
  if (Object.hasOwn(patch, 'visibilityPolicy')) {
    const policy = patch.visibilityPolicy
    if (policy === null || typeof policy !== 'object' || Array.isArray(policy)) {
      throw Object.assign(new TypeError('visibilityPolicy must be a JSON object'), { statusCode: 400 })
    }
    for (const key of Object.keys(policy)) {
      if (!['mode', 'hiddenLanes', 'visibleIds'].includes(key)) {
        throw Object.assign(new TypeError(`unknown visibilityPolicy field "${key}"`), { statusCode: 400 })
      }
    }
    if (Object.hasOwn(policy, 'mode') && !['blocklist', 'allowlist'].includes(policy.mode)) {
      throw Object.assign(new TypeError('visibilityPolicy.mode must be "blocklist" or "allowlist"'), { statusCode: 400 })
    }
    if (Object.hasOwn(policy, 'hiddenLanes')
      && (!Array.isArray(policy.hiddenLanes) || policy.hiddenLanes.some(lane => !VISIBILITY_LANE_SET.has(lane)))) {
      throw Object.assign(new TypeError(`visibilityPolicy.hiddenLanes must contain only ${VISIBILITY_LANES.join(', ')}`), { statusCode: 400 })
    }
    if (Object.hasOwn(policy, 'visibleIds')
      && (!Array.isArray(policy.visibleIds) || policy.visibleIds.length > 1000 || policy.visibleIds.some(id => !validHiddenModelId(id)))) {
      throw Object.assign(new TypeError('visibilityPolicy.visibleIds must be an array of at most 1000 nonempty model ids (up to 300 characters each)'), { statusCode: 400 })
    }
    result.visibilityPolicy = normalizeVisibilityPolicy(policy)
  }
  return result
}

/**
 * Build one lookup index from a settings snapshot and the directory's family
 * map. Stored ids are deduplicated in their original order. Only ids the
 * directory has qualified enter a family bucket; every stored id remains
 * available for exact matching, including rows absent from the current catalog.
 */
export function buildModelVisibility(settings, familyKeysById = new Map()) {
  const storedIds = new Set()
  const familyKeys = familyKeysById !== null && typeof familyKeysById?.get === 'function' ? familyKeysById : new Map()
  const hiddenIdsByFamily = new Map()
  const visibleIds = new Set()
  const visibleIdsByFamily = new Map()
  const policy = normalizeVisibilityPolicy(settings?.visibilityPolicy)
  for (const id of Array.isArray(settings?.hiddenModelIds) ? settings.hiddenModelIds : []) {
    if (!validHiddenModelId(id) || storedIds.has(id)) continue
    storedIds.add(id)
    const family = familyKeys.get(id)
    if (family === null || family === undefined) continue
    const ids = hiddenIdsByFamily.get(family) ?? []
    ids.push(id)
    hiddenIdsByFamily.set(family, ids)
  }
  for (const id of policy.visibleIds) {
    if (visibleIds.has(id)) continue
    visibleIds.add(id)
    const family = familyKeys.get(id)
    if (family === null || family === undefined) continue
    const ids = visibleIdsByFamily.get(family) ?? []
    ids.push(id)
    visibleIdsByFamily.set(family, ids)
  }
  return {
    storedIds, familyKeysById: familyKeys, hiddenIdsByFamily,
    policy, hiddenLanes: new Set(policy.hiddenLanes),
    visibleIds, visibleIdsByFamily,
  }
}

/** Stored hidden ids belonging to this row, never the whole settings array. */
export function hiddenIdsFor(entry, visibility) {
  const id = typeof entry?.id === 'string' ? entry.id : ''
  if (id === '' || !(visibility?.storedIds instanceof Set)) return []
  const family = visibility.familyKeysById?.get(id)
  if (family !== null && family !== undefined) {
    return [...(visibility.hiddenIdsByFamily?.get(family) ?? [])]
  }
  return visibility.storedIds.has(id) ? [id] : []
}

/** Stored allowlist ids belonging to this row, never the whole settings array. */
export function visibleIdsFor(entry, visibility) {
  const id = typeof entry?.id === 'string' ? entry.id : ''
  const policy = visibility?.policy ?? normalizeVisibilityPolicy(visibility?.visibilityPolicy)
  if (id === '' || policy.mode !== 'allowlist') return []
  const family = visibility?.familyKeysById?.get(id)
  if (family !== null && family !== undefined) {
    return [...(visibility?.visibleIdsByFamily?.get(family) ?? [])]
  }
  if (visibility?.visibleIds instanceof Set) return visibility.visibleIds.has(id) ? [id] : []
  return policy.visibleIds.includes(id) ? [id] : []
}

/** The closed lane used by bulk visibility controls. Arbitrary providers stay unclassified. */
export function visibilityLaneOf(entry) {
  if (entry?.accountChannel === true) return 'account'
  if (!entry?.channel || entry.channel === 'anonymous' || entry.channel === 'free') return 'free'
  return VISIBILITY_LANE_SET.has(entry.channel) ? entry.channel : ''
}

/** Does one of the two group switches hide this row, independently of saved ids? */
export function isModelHiddenByGroup(entry, settings) {
  return (settings?.hideFreeModels === true && (!entry?.channel || entry.channel === 'anonymous' || entry.channel === 'kilo'
      || (entry.channel === 'combo' && Array.isArray(entry.lanes) && entry.lanes.length > 0 && entry.lanes.every(lane => lane === 'free'))))
    || (settings?.hideEacModels === true && entry?.channel === 'eac')
}

/** Does the bulk lane policy hide this row? */
export function isModelHiddenByLane(entry, settingsOrVisibility) {
  const lane = visibilityLaneOf(entry)
  if (lane === '') return false
  const hiddenLanes = settingsOrVisibility?.hiddenLanes instanceof Set
    ? settingsOrVisibility.hiddenLanes
    : new Set(normalizeVisibilityPolicy(settingsOrVisibility?.visibilityPolicy).hiddenLanes)
  return hiddenLanes.has(lane)
}

/** In allowlist mode, a row is hidden unless its exact/family id is selected. */
export function isModelHiddenByAllowlist(entry, settingsOrVisibility) {
  const policy = settingsOrVisibility?.policy
    ?? normalizeVisibilityPolicy(settingsOrVisibility?.visibilityPolicy)
  return policy.mode === 'allowlist' && visibleIdsFor(entry, settingsOrVisibility).length === 0
}

export function isModelHidden(entry, settings, visibility) {
  const index = visibility ?? buildModelVisibility(settings)
  return hiddenIdsFor(entry, index).length > 0
    || isModelHiddenByGroup(entry, settings)
    || isModelHiddenByLane(entry, index)
    || isModelHiddenByAllowlist(entry, index)
}

/** Whether a value from JSON is a readable stats row or map. */
export function isStoredRow(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const storedRow = value => isStoredRow(value) ? value : {}
const isStoredCount = value => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER

/** Do not coerce invalid persisted values into the usage or speed totals. */
export function storedCount(value, fallback = 0) {
  return isStoredCount(value) ? value : fallback
}

export const STATS_INITIAL = {
  version: STATS_VERSION,
  days: {},
  models: {},
  requests: 0,
  failedRequests: 0,
  samples: [],
  logical: { turns: 0, failed: 0, recovered: 0, models: {} },
  routeLog: [],
  /** Exact-key gateway usage. Counters are per hashed key id and survive restarts;
   *  token counts are marked estimated when they come from body-size admission. */
  gatewayKeys: {},
  /** Lifetime token-saver totals; `calls` counts every request the pipeline ran
   *  on, including the ones where nothing was compressible. `headroomSaved` is
   *  the external compressor's own token estimate, in its unit, and phantom
   *  rounds (a reported saving the body does not show) are counted but not
   *  credited. */
  savings: {
    bytesBefore: 0, bytesAfter: 0, saved: 0, blocks: 0, calls: 0, promptCalls: 0,
    headroomSaved: 0, headroomCalls: 0, headroomPhantom: 0,
  },
  quotaCenter: {
    version: 1,
    updatedAt: 0,
    lastRefreshAt: 0,
    settings: { autoRefreshMinutes: 0, thresholds: [50, 20, 10], alerts: true },
    accounts: {},
    history: {},
  },
}

/**
 * Two bounds on what counts as a measurable decode window.
 *
 * A real recorded sample published 63 000 tok/s: 63 output tokens inside a 1 ms
 * window that opened after a 2 977 ms first-token wait. `windowTokens` in
 * src/stream.js removes the unstreamed-reasoning inflation, and these two catch
 * the rest — a window too short to time at all, and one so fast that the frames
 * must have been coalesced rather than decoded. Measured sustained output on
 * this lane runs at tens of tok/s, so both bounds sit far outside anything
 * genuine, and a call tripping either is not a slow measurement: it is no
 * measurement, and it is dropped instead of averaged in.
 */
export const MIN_DECODE_MS = 250
export const MAX_CREDIBLE_TPS = 250

/**
 * Classify one completed call's decode window.
 * @param {number} decodeMs - first observed frame to finish
 * @param {number} tokens - output tokens attributable to that window
 * @param {boolean} ok
 * @returns {{measurable: boolean, decodeMs: number, tps: number|null}}
 */
export function decodeWindow(decodeMs, tokens, ok) {
  const ms = Number.isFinite(decodeMs) && decodeMs > 0 ? decodeMs : 0
  const count = Number.isFinite(tokens) ? tokens : 0
  if (ok !== true || count <= 0 || ms < MIN_DECODE_MS) return { measurable: false, decodeMs: 0, tps: null }
  const tps = (count / ms) * 1000
  if (!Number.isFinite(tps) || tps > MAX_CREDIBLE_TPS) return { measurable: false, decodeMs: 0, tps: null }
  return { measurable: true, decodeMs: ms, tps: Math.round(tps) }
}

/**
 * Accumulate one completed call into the store's day/model buckets and keep a
 * bounded ring of per-call latency samples for the speed charts.
 */
export function recordUsage(stats, record) {
  return stats.edit(state => {
    const day = dayKey(record.at)
    const days = { ...storedRow(state.days) }
    const bucket = storedRow(days[day])
    const perModel = { ...storedRow(bucket.models) }
    const previous = storedRow(perModel[record.model])
    const input = storedCount(record.input)
    const output = storedCount(record.output)
    const reasoning = storedCount(record.reasoning)
    const cacheRead = storedCount(record.cacheRead)
    const cacheWrite = storedCount(record.cacheWrite)
    const failed = record.ok === true ? 0 : 1
    const unknownTokens = record.noUsage === true ? 1 : 0
    const decodeTokens = storedCount(record.decodeTokens)
    const measured = decodeWindow(storedCount(record.decodeMs), decodeTokens, record.ok)
    const ttftMs = isStoredCount(record.ttftMs) && record.ok === true ? record.ttftMs : undefined
    perModel[record.model] = {
      input: storedCount(previous.input) + input,
      output: storedCount(previous.output) + output,
      reasoning: storedCount(previous.reasoning) + reasoning,
      cacheRead: storedCount(previous.cacheRead) + cacheRead,
      calls: storedCount(previous.calls) + 1,
      failed: storedCount(previous.failed) + failed,
      cacheWrite: storedCount(previous.cacheWrite) + cacheWrite,
      unknownTokenCalls: storedCount(previous.unknownTokenCalls, storedCount(previous.calls)) + unknownTokens,
      unknownCostCalls: storedCount(previous.unknownCostCalls, storedCount(previous.calls)) + 1,
      ttftMs: storedCount(previous.ttftMs) + (ttftMs ?? 0),
      ttftSamples: storedCount(previous.ttftSamples) + (ttftMs === undefined ? 0 : 1),
      decodeMs: storedCount(previous.decodeMs) + measured.decodeMs,
      decodeTokens: storedCount(previous.decodeTokens) + (measured.measurable ? decodeTokens : 0),
    }
    days[day] = {
      ...bucket,
      models: perModel,
      total: storedCount(bucket.total) + input + output,
    }
    if (record.accountRef && ['packageId', 'providerId', 'accountId'].every(key => typeof record.accountRef[key] === 'string')) {
      const accountRef = Object.fromEntries(['packageId', 'providerId', 'accountId'].map(key => [key, record.accountRef[key]]))
      const key = JSON.stringify(accountRef)
      const accountModels = { ...storedRow(bucket.accountModels) }
      const accountRows = storedRow(storedRow(accountModels[key]).models)
      const old = storedRow(accountRows[record.model])
      const row = {
        input: storedCount(old.input) + input, output: storedCount(old.output) + output,
        reasoning: storedCount(old.reasoning) + reasoning,
        cacheRead: storedCount(old.cacheRead) + cacheRead, cacheWrite: storedCount(old.cacheWrite) + cacheWrite,
        calls: storedCount(old.calls) + 1, failed: storedCount(old.failed) + failed,
        unknownTokenCalls: storedCount(old.unknownTokenCalls, storedCount(old.calls)) + unknownTokens,
        unknownCostCalls: storedCount(old.unknownCostCalls, storedCount(old.calls)) + 1,
      }
      accountModels[key] = { accountRef, models: { ...accountRows, [record.model]: row } }
      days[day].accountModels = accountModels
    }
    const models = { ...storedRow(state.models) }
    const lifetime = storedRow(models[record.model])
    models[record.model] = {
      input: storedCount(lifetime.input) + input,
      output: storedCount(lifetime.output) + output,
      reasoning: storedCount(lifetime.reasoning) + reasoning,
      cacheRead: storedCount(lifetime.cacheRead) + cacheRead,
      cacheWrite: storedCount(lifetime.cacheWrite) + cacheWrite,
      calls: storedCount(lifetime.calls) + 1,
      failed: storedCount(lifetime.failed) + failed,
    }
    const samples = [...(Array.isArray(state.samples) ? state.samples : []), {
      at: record.at, model: record.model, ok: record.ok === true,
      input, output,
      ttftMs: ttftMs === undefined ? null : Math.round(ttftMs),
      tps: measured.tps,
      decodeMs: measured.decodeMs,
      decodeTokens: measured.measurable ? decodeTokens : 0,
      effort: record.effort ?? '',
      origin: record.origin ?? 'chat',
      // A call the gateway cut mid-stream, and a call that reached its finish
      // token but never sent a usage frame, both land as 0/0. With no marker on
      // the row they are indistinguishable from a genuinely empty completion, and
      // there is then nothing to audit a "that turn vanished" report against
      // (issue #10).
      ...record.truncated === true ? { truncated: true } : {},
      ...record.noUsage === true ? { noUsage: true } : {},
      ...typeof record.recoveryId === 'string' ? { recoveryId: record.recoveryId } : {},
      ...Number.isSafeInteger(record.attempt) ? { attempt: record.attempt } : {},
      ...Number.isFinite(record.elapsedMs) ? { elapsedMs: record.elapsedMs } : {},
      ...record.recoveryAttempt === true ? { recoveryAttempt: true } : {},
      ...record.recoveryScheduled === true ? { recoveryScheduled: true } : {},
      ...record.recovered === true ? { recovered: true } : {},
      ...record.aborted === true ? { aborted: true } : {},
      // Why a failed call failed (#747): the buckets only count failures, so an
      // intermittent refusal window was undiagnosable once it closed.
      ...failureSample(record),
      ...savingsSample(record.savings),
    }].slice(-400)
    return {
      ...state,
      days,
      models,
      requests: storedCount(state.requests) + 1,
      failedRequests: storedCount(state.failedRequests) + failed,
      samples,
      savings: accumulateSavings(state.savings, record.savings),
    }
  })
}

/**
 * Fold one call's token-saver report into the lifetime accumulator.
 *
 * Counted here rather than at the pipeline's exit so the number the panel shows
 * is derived from the same rows the usage charts are: a saved-byte total that
 * included requests the store never recorded would drift away from the call
 * count beside it, and the first question anyone asks of a savings figure is
 * "out of how many calls".
 *
 * The shape is written even when a record carries no savings, so a stats file
 * from before this feature gains the field on its next call instead of the panel
 * having to guess between `undefined` and zero.
 */
export function accumulateSavings(total, savings) {
  const base = total ?? {
    bytesBefore: 0, bytesAfter: 0, saved: 0, blocks: 0, calls: 0, promptCalls: 0,
    headroomSaved: 0, headroomCalls: 0, headroomPhantom: 0,
  }
  const saved = Number(savings?.saved) || 0
  return {
    bytesBefore: (Number(base.bytesBefore) || 0) + (Number(savings?.bytesBefore) || 0),
    bytesAfter: (Number(base.bytesAfter) || 0) + (Number(savings?.bytesAfter) || 0),
    saved: (Number(base.saved) || 0) + saved,
    blocks: (Number(base.blocks) || 0) + (Number(savings?.blocks) || 0),
    calls: (Number(base.calls) || 0) + 1,
    promptCalls: (Number(base.promptCalls) || 0) + (Array.isArray(savings?.prompt) && savings.prompt.length > 0 ? 1 : 0),
    // Headroom's numbers are the proxy's own token estimate, so they are summed
    // in their own unit and never merged into the byte counters above. Phantom
    // rounds are counted separately: the panel shows them as measured-but-not-
    // credited rather than silently dropping the call.
    headroomSaved: (Number(base.headroomSaved) || 0)
      + (savings?.headroom?.phantom === true ? 0 : Number(savings?.headroom?.saved) || 0),
    headroomCalls: (Number(base.headroomCalls) || 0) + (savings?.headroom?.applied === true ? 1 : 0),
    headroomPhantom: (Number(base.headroomPhantom) || 0) + (savings?.headroom?.phantom === true ? 1 : 0),
  }
}

/** The durable stats vocabulary is independent of the HTTP module's import order. */
const FAILURE_DETAILS = Object.freeze({
  REGION_BLOCKED: 'The model is unavailable in this region.',
  RATE_LIMIT: 'The provider rate limit was reached.',
  INVALID_CREDENTIAL: 'The provider credential was rejected.',
  AUTHORIZATION_REQUIRED: 'The EAC account requires authorization.',
  STAR_REQUIRED: 'Star the OFM repository on GitHub to use EAC.',
  LANE_LOCKED: 'The provider rejected access to this lane.',
  PERMISSION_DENIED: 'The provider denied permission.',
  QUOTA_EXHAUSTED: 'The provider quota was exhausted.',
  QUOTA_EXCEEDED: 'The account channel reported a quota limit.',
  AUTH: 'The account channel rejected authentication.',
  TRANSPORT: 'The request could not complete over the network.',
  TIMEOUT: 'The request timed out.',
  SERVER: 'The upstream service failed.',
  CLIENT_ERROR: 'The upstream service rejected the request.',
  EMPTY_RESPONSE: 'The provider returned no usable answer.',
  ABORTED: 'The request was cancelled.',
  STREAM_CUT: 'The stream ended before the answer was complete.',
  OUTPUT_LIMIT: 'The response reached its output token limit.',
  EAC_UPSTREAM_FAILED: 'The EAC upstream service failed.',
  AUTH_REQUIRED: 'The subscription account requires authorization.',
  CONTENT_BLOCKED: 'The provider blocked the completion.',
  DISABLED: 'The subscription account is disabled.',
  INVALID_INPUT: 'The subscription request was invalid.',
  INVALID_RESPONSE: 'The subscription provider returned an invalid response.',
  NETWORK_ERROR: 'The subscription request failed over the network.',
  NOT_FOUND: 'The subscription model was not found.',
  PROVIDER_ERROR: 'The subscription provider rejected the completion.',
  STORAGE_ERROR: 'The subscription data could not be saved.',
  TRUNCATED_STREAM: 'The subscription stream ended before completion.',
  UNKNOWN: 'The request failed without a recognized classification.',
})

function knownFailureCode(code) {
  return typeof code === 'string' && Object.hasOwn(FAILURE_DETAILS, code)
}

/** Failure metadata is optional and added only when writing a new sample. */
function failureSample(record) {
  const failure = record.ok === true ? undefined : record.failure
  if (failure === null || typeof failure !== 'object') return {}
  const { code: inputCode, status } = failure
  const code = knownFailureCode(inputCode) ? inputCode : 'UNKNOWN'
  const { upstreamCode } = record
  return {
    code,
    ...knownFailureCode(upstreamCode) && upstreamCode !== 'UNKNOWN' && upstreamCode !== code ? { upstreamCode } : {},
    ...Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {},
    detail: FAILURE_DETAILS[code],
  }
}

/** The per-sample marker, present only when a call actually saved something. */
function savingsSample(savings) {
  const saved = Number(savings?.saved) || 0
  if (saved <= 0) return {}
  return { saved, ...Array.isArray(savings?.prompt) && savings.prompt.length > 0 ? { savedPrompt: true } : {} }
}

/** Record one user-visible turn, separately from its physical upstream attempts. */
export function recordTurn(stats, record) {
  return stats.edit(state => {
    const previous = storedRow(state.logical)
    const models = { ...storedRow(previous.models) }
    const row = storedRow(models[record.model])
    const failed = record.ok === true ? 0 : 1
    const recovered = record.recovered === true ? 1 : 0
    models[record.model] = {
      turns: storedCount(row.turns) + 1,
      failed: storedCount(row.failed) + failed,
      recovered: storedCount(row.recovered) + recovered,
      attempts: storedCount(row.attempts) + Math.max(0, Number(record.attempts) || 0),
    }
    const route = record.route && typeof record.route === 'object' ? {
      policy: typeof record.route.policy === 'string' ? record.route.policy.slice(0, 32) : 'smart',
      decisions: Array.isArray(record.route.decisions) ? record.route.decisions.slice(-8).map(row => ({
        accountId: typeof row?.accountId === 'string' ? row.accountId.slice(0, 128) : null,
        ok: row?.ok === true,
        ...(typeof row?.code === 'string' ? { code: row.code.slice(0, 64) } : {}),
        ...(Number.isInteger(row?.status) && row.status >= 100 && row.status <= 599 ? { status: row.status } : {}),
        ...(Number.isInteger(row?.attempt) && row.attempt >= 0 ? { attempt: row.attempt } : {}),
      })) : [],
    } : null
    const routeLog = route ? [...(Array.isArray(state.routeLog) ? state.routeLog : []), {
      at: storedCount(record.at), model: record.model, ok: record.ok === true,
      attempts: Math.max(1, Number(record.attempts) || 1), recovered: record.recovered === true,
      ...route,
    }].slice(-500) : state.routeLog
    return {
      ...state,
      logical: {
        ...previous,
        turns: storedCount(previous.turns) + 1,
        failed: storedCount(previous.failed) + failed,
        recovered: storedCount(previous.recovered) + recovered,
        models,
      },
      routeLog,
    }
  })
}

export function recordGatewayUsage(stats, keyId, record = {}) {
  if (typeof keyId !== 'string' || keyId === '' || keyId.length > 128) return
  return stats.edit(state => {
    const current = isStoredRow(state.gatewayKeys?.[keyId]) ? state.gatewayKeys[keyId] : {}
    const tokens = Math.max(0, Number.isSafeInteger(record.tokens) ? record.tokens : 0)
    const row = {
      requests: storedCount(current.requests) + 1,
      failed: storedCount(current.failed) + (record.status === null || record.status === undefined || record.status >= 400 ? 1 : 0),
      tokens: storedCount(current.tokens) + tokens,
      estimatedTokens: record.estimatedTokens === true || current.estimatedTokens === true,
      lastAt: Math.max(storedCount(current.lastAt), Number.isSafeInteger(record.at) ? record.at : Date.now()),
    }
    let gatewayKeys = { ...(isStoredRow(state.gatewayKeys) ? state.gatewayKeys : {}), [keyId]: row }
    if (Object.keys(gatewayKeys).length > 128) {
      gatewayKeys = Object.fromEntries(Object.entries(gatewayKeys).sort((a, b) => storedCount(b[1]?.lastAt) - storedCount(a[1]?.lastAt)).slice(0, 128))
    }
    return { ...state, gatewayKeys }
  })
}

const MODEL_COUNTERS = [
  'input', 'output', 'reasoning', 'cacheRead', 'cacheWrite', 'calls', 'failed',
  'ttftMs', 'ttftSamples', 'decodeMs', 'decodeTokens', 'unknownTokenCalls', 'unknownCostCalls',
]
const TURN_COUNTERS = ['turns', 'failed', 'recovered', 'attempts']

function cleanCounters(row, fields) {
  let result = row
  for (const field of fields) {
    if (!Object.hasOwn(row, field) || isStoredCount(row[field])) continue
    if (result === row) result = { ...row }
    delete result[field]
  }
  return result
}

function cleanRows(rows, clean) {
  if (rows === undefined) return undefined
  if (!isStoredRow(rows)) return {}
  let result = rows
  for (const [id, row] of Object.entries(rows)) {
    const next = isStoredRow(row) ? clean(row) : undefined
    if (next !== undefined && next === row) continue
    if (result === rows) result = { ...rows }
    if (next === undefined) delete result[id]
    else result[id] = next
  }
  return result
}

const cleanModel = row => cleanCounters(row, MODEL_COUNTERS)

function cleanModelRows(row, clean = cleanModel) {
  const models = cleanRows(row.models, clean)
  return models === row.models ? row : { ...row, models }
}

function cleanDay(bucket) {
  const day = cleanModelRows(cleanCounters(bucket, ['total']))
  const accountModels = cleanRows(day.accountModels, account => cleanModelRows(account))
  return accountModels === day.accountModels ? day : { ...day, accountModels }
}

function cleanLogical(value) {
  if (value === undefined) return undefined
  if (!isStoredRow(value)) return {}
  return cleanModelRows(cleanCounters(value, TURN_COUNTERS), row => cleanCounters(row, TURN_COUNTERS))
}

/** Keep valid history and keep the same reference when no data was repaired. */
function repairStats(value) {
  const days = cleanRows(value.days, cleanDay)
  const models = cleanRows(value.models, cleanModel)
  const logical = cleanLogical(value.logical)
  let samples = value.samples
  if (Array.isArray(samples)) {
    if (samples.some(sample => !isStoredRow(sample))) samples = samples.filter(isStoredRow)
  } else if (samples !== undefined) samples = []
  let routeLog = value.routeLog
  if (Array.isArray(routeLog)) {
    if (routeLog.length > 500 || routeLog.some(row => !isStoredRow(row))) routeLog = routeLog.filter(isStoredRow).slice(-500)
  } else if (routeLog !== undefined) routeLog = []
  if (days === value.days && models === value.models && logical === value.logical && samples === value.samples && routeLog === value.routeLog) return value
  return { ...value, days, models, logical, samples, routeLog }
}

/**
 * v1 added every decode window it was handed to the same accumulator, so its
 * speed totals are garbage rather than history and cannot be un-polluted row by
 * row. Token totals and the heatmap survive; the derived speed totals reset and
 * repopulate from fresh calls. Per-sample first-token latency is real for
 * completed calls, so those samples keep it — v1 stored a failed call's whole
 * latency there, which is not a time-to-first-token.
 */
export function migrateStats(input, onRepair) {
  const original = storedRow(input)
  const value = repairStats(original)
  if (value !== original) onRepair?.()
  if (value.version === STATS_VERSION) return value
  const version = Number.isSafeInteger(value.version) ? value.version : 0
  const resetSpeedTotals = version < 2
  const days = Object.fromEntries(Object.entries(value.days ?? {}).map(([day, bucket]) => {
    const models = Object.fromEntries(Object.entries(bucket.models ?? {}).map(([model, row]) => [
      model,
      resetSpeedTotals ? { ...row, decodeMs: 0, decodeTokens: 0, ttftMs: 0, ttftSamples: 0 } : row,
    ]))
    return [day, { ...bucket, models }]
  }))
  const logicalModels = Object.create(null)
  const modelFailures = Object.create(null)
  let logicalTurns = 0
  let logicalFailed = 0
  let failedRequests = 0
  for (const bucket of Object.values(days)) for (const [model, row] of Object.entries(bucket.models ?? {})) {
    const current = logicalModels[model] ?? { turns: 0, failed: 0, recovered: 0 }
    const calls = storedCount(row.calls)
    const failed = storedCount(row.failed)
    logicalModels[model] = { turns: current.turns + calls, failed: current.failed + failed, recovered: current.recovered }
    logicalTurns += calls
    logicalFailed += failed
    failedRequests += failed
    modelFailures[model] = (modelFailures[model] ?? 0) + failed
  }
  const lifetimeModels = Object.fromEntries(Object.entries(value.models ?? {}).map(([model, row]) => [model, {
    ...row, failed: Number.isSafeInteger(row.failed) ? row.failed : modelFailures[model] ?? 0,
  }]))
  const samples = (value?.samples ?? []).map(sample => resetSpeedTotals
    ? {
        ...sample,
        tps: null,
        decodeMs: 0,
        decodeTokens: 0,
        ttftMs: sample.ok === true && Number.isFinite(sample.ttftMs) ? sample.ttftMs : null,
      }
    : sample)
  return {
    ...value,
    version: STATS_VERSION,
    days,
    models: lifetimeModels,
    // A stats file written before the token savers existed carries no savings
    // history at all. Zeroes are the honest reading: those calls really did ship
    // uncompressed bodies, so back-filling a number would invent a saving that
    // never happened.
    savings: value?.savings ?? {
      bytesBefore: 0, bytesAfter: 0, saved: 0, blocks: 0, calls: 0, promptCalls: 0,
      headroomSaved: 0, headroomCalls: 0, headroomPhantom: 0,
    },
    failedRequests: version >= 3 && Number.isSafeInteger(value?.failedRequests) ? value.failedRequests : failedRequests,
    failedRequestsEstimated: version >= 3 && Number.isSafeInteger(value?.failedRequests) ? value.failedRequestsEstimated === true : true,
    logical: version >= 3 && value?.logical !== undefined ? value.logical : {
      turns: logicalTurns,
      failed: logicalFailed,
      recovered: 0,
      models: { ...logicalModels },
      estimated: true,
    },
    samples,
  }
}

/** Trim day buckets older than `keepDays`, keeping the payload chart-sized. */
export function pruneDays(state, keepDays = 120) {
  const keys = Object.keys(state.days ?? {}).sort()
  if (keys.length <= keepDays) return state
  const drop = new Set(keys.slice(0, keys.length - keepDays))
  const days = {}
  for (const key of keys) if (!drop.has(key)) days[key] = state.days[key]
  return { ...state, days }
}
