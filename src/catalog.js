import { listingRows, modelMetadata, menuFields } from './model-metadata.js'

function manifestCapabilities(row) {
  if (!row || !(row.slug || row.max_context_window || row.supported_reasoning_levels || row.default_reasoning_level || row.input_modalities)) return null
  const meta = modelMetadata(row)
  if (!meta) return null
  const { id, ...caps } = menuFields(meta)
  return { ...caps, vision: meta.inputModalities?.includes('image') ?? listedVision(row) }
}
/**
 * Model catalog for the free lane.
 *
 * Two sources, deliberately layered so no single one can break the plugin:
 *
 * 1. the upstream listing itself (`/inference/v1/models`) — the authoritative set
 *    of ids the gateway will currently name, with optional capability metadata;
 * 2. a vetted local capability table for older listings, measured overrides
 *    and serving-lane safety limits.
 *
 * @module src/catalog.js
 */

import { isPreviousEngine } from './eac-compat.js'
import { baseModelId, isResponsesModel, wireFor } from './upstream.js'

/** Ids that are free-tier without carrying the `-free` suffix. */
/** Free-tier ids the listing does not mark with a `-free` suffix. `big-pickle`
 *  is the lane's own long-standing free id (9router keeps the same id in its
 *  `KNOWN_FREE_OPENCODE_MODELS` for exactly this reason); models.dev prices it
 *  at 0/0. `union-alpha` (the lane's Messages-wire id) and `space-bunny-free`
 *  retired from the live listing in the 2026-10-31 churn and are no longer
 *  advertised — they stay classified here so a listing that revives them is
 *  still served, and so the wire tests keep an honest Messages vehicle. */
const ALWAYS_FREE = new Set(['big-pickle', 'union-alpha', 'space-bunny-free'])

/**
 * Cross-namespace names the directory itself has identified as one model. The
 * keys are full model names after removing one terminal `-free`/`:free` marker;
 * values are the shared family key. Names without an entry stay namespaced, so
 * `vendor-a/shared` and `vendor-b/shared` are not merged by a coincidence of
 * their last path segment.
 */
const FAMILY_ALIASES = new Map([
  ...['beam', 'opencode/beam', 'reflection/beam'].map(name => [name, 'beam']),
  ...['nemotron-3.5-lightning', 'opencode/nemotron-3.5-lightning', 'eac/nemotron-3.5-lightning']
    .map(name => [name, 'nemotron-3.5-lightning']),
  ...['nemotron-3.5-super-vl', 'opencode/nemotron-3.5-super-vl', 'eac/nemotron-3.5-super-vl']
    .map(name => [name, 'nemotron-3.5-super-vl']),
  ...['big-pickle', 'opencode/big-pickle'].map(name => [name, 'big-pickle']),
  ...['gpt-oss-20b', 'openai/gpt-oss-20b'].map(name => [name, 'gpt-oss-20b']),
  ...['longcat-2.5', 'opencode/longcat-2.5'].map(name => [name, 'longcat-2.5']),
  ...['tidepool-alpha', 'opencode/tidepool-alpha'].map(name => [name, 'tidepool-alpha']),
  ...['iceman', 'opencode/iceman'].map(name => [name, 'iceman']),
  ...['flint-40b', 'opencode/flint-40b'].map(name => [name, 'flint-40b']),
  // Issue #149: the same model served by two lanes kept two identities, so
  // hiding one row left its twin visible. Aliases are full post-`:free` names
  // (terminalFreeName already stripped the suffix), and every entry must be a
  // real id -- never a bare name two vendors could share.
  ...['nemotron-3-ultra', 'eac/nemotron-3-ultra-550b-a55b'].map(name => [name, 'nemotron-3-ultra']),
  ...['ling-3.1-flash', 'inclusionai/ling-3.1-flash'].map(name => [name, 'ling-3.1-flash']),
])

function terminalFreeName(id) {
  const value = typeof id === 'string' ? id : ''
  if (value === '') return null
  const terminal = value.slice(value.lastIndexOf('/') + 1)
  if (terminal === '' || terminal === 'free') return null
  const stripped = terminal.endsWith('-free') || terminal.endsWith(':free') ? value.slice(0, -5) : value
  const strippedTerminal = stripped.slice(stripped.lastIndexOf('/') + 1)
  if (stripped === '' || strippedTerminal === '' || strippedTerminal === 'free') return null
  return stripped
}

function catalogFamilyKey(id) {
  const name = terminalFreeName(id)
  if (name === null) return null
  // Preserve the previous provider's exact aliases. Other namespaces may
  // publish the same model name with a different capability envelope.
  const key = name[6] === '/' && isPreviousEngine(name.slice(0, 6)) ? 'eac/' + name.slice(7) : name
  return FAMILY_ALIASES.get(key) ?? name
}

/**
 * The full ids the current directory says may participate in family matching.
 *
 * Only the free, anonymous, EAC and Kilo rows are candidates. A full id also
 * produced by an aggregate, subscription, combo, extension or other row is
 * ambiguous and therefore omitted: both rows fall back to exact matching. The
 * map's value is the family key, or null when a terminal `free` segment means
 * the id may only be matched exactly. This function reads candidate rows alone;
 * settings, provider prefixes and registries cannot add or remove eligibility.
 *
 * @param {Array<object>} candidates - rows before the runtime's id dedupe
 * @returns {ReadonlyMap<string, string|null>}
 */
export function catalogFamilyKeys(candidates) {
  const eligible = new Set()
  const foreign = new Set()
  for (const entry of Array.isArray(candidates) ? candidates : []) {
    const id = typeof entry?.id === 'string' ? entry.id : ''
    if (id === '') continue
    const lane = entry.channel
    if (lane === undefined || lane === null || lane === 'anonymous' || lane === 'eac' || lane === 'kilo') eligible.add(id)
    else foreign.add(id)
  }
  const keys = new Map()
  for (const id of eligible) {
    if (!foreign.has(id)) keys.set(id, catalogFamilyKey(id))
  }
  return keys
}

/**
 * Local capability baseline. `contextWindow`/`maxOutput` are the provider's
 * published capacities; `vision` is what this lane actually accepted under a
 * direct image-input probe, not what a model card claims.
 *
 * ## The free lane declares real thinking levels (2026-10-17)
 *
 * The lane's own probe on 2026-09-24 concluded that `reasoning_effort` was
 * ignored here, so thinking strength was built as an output-token ladder
 * instead (see {@link module:src/effort.js}). A re-probe on 2026-10-17 found
 * that conclusion no longer holds: the gateway now **validates** the field
 * (an undeclared value answers `400 invalid_value` with the accepted set, e.g.
 * `none|minimal|low|medium|high|xhigh|max`) and the level measurably moves the
 * reasoning volume — on `deepseek-v4.1-flash-free`, medians over three samples
 * ran none 0, low 793, high 700, xhigh 1405, max 1906.
 *
 * So an entry that declares `efforts` carries the model's own level menu and
 * its level rides the wire as `reasoning_effort`, exactly like the absorbed
 * channels — `effortPatch` uses `$effort` as the selected level's placeholder,
 * and `effortOffPatch` replaces it for the off rung. The declared set is the
 * model's own contract (models.dev's `reasoning_options`); a level outside it
 * would be a value the upstream may reject, so it is not offered.
 *
 * An entry with no `efforts` keeps the free lane's token-budget ladder: its
 * reasoning cannot be levelled on the wire, and a rung that only cut the answer
 * would be a control the model never promised to honour.
 */
export const CAPABILITIES = [
  { match: /^mimo.*v2\.6/, vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 131072, canDisableThinking: false },
  { match: /^mimo.*v2\.5/, vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 131072, canDisableThinking: false },
  { match: /^mimo/, vision: true, reasoning: true, contextWindow: 262144, maxOutput: 131072 },
  { match: /^muse.?spark/, vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 131072 },
  { match: /^nemotron/, vision: false, reasoning: true, contextWindow: 128000, maxOutput: 32768 },
  { match: /^ling/, vision: false, reasoning: true, contextWindow: 128000, maxOutput: 32768 },
  { match: /^space.?bunny/, vision: true, reasoning: true, contextWindow: 262144, maxOutput: 65536 },
  { match: /^union/, vision: true, reasoning: false, contextWindow: 262144, maxOutput: 131072 },
  { match: /^deepseek/, vision: false, reasoning: true, contextWindow: 128000, maxOutput: 64000 },
  { match: /^jev/, vision: false, reasoning: false, contextWindow: 32768, maxOutput: 4096 },
]

/**
 * Per-id overrides for the ids the lane actually serves today, where the family
 * pattern above would mis-state the model. Keyed by exact base id, consulted
 * before {@link CAPABILITIES}, so a pattern can stay the family-wide default.
 *
 * ## Where these numbers come from (the 9router / models.dev convention)
 *
 * The gateway's listing can omit capabilities, and this lane's own probes are
 * expensive and rate-limited. 9router answers the same question by
 * reading models.dev's `opencode` entry for every id it serves — the same
 * source the official CLI uses (`packages/core/src/models-dev.ts`) — and so
 * does this plugin's channel-pack side (`vendor/channel-pack/src/
 * opencode-capability.ts`). This table adopts that convention for the free
 * lane's own catalog: `modalities.input` gives `vision`, `limit.context` /
 * `limit.output` give the window and output ceiling, and `reasoning_options`
 * gives the thinking menu.
 *
 * ### The level menu is the declared `effort.values`, and only that
 *
 * 9router's `thinkingLevels.js` derives its picker from `reasoning_options`
 * the same way, and its `normalizeEfforts` (channel-pack) is explicit that
 * only `type:'effort'` produces levels — `toggle` and `budget_tokens` produce
 * **none**, because the wire's one expression is `reasoning_effort` and a
 * fabricated rung is a value the upstream may reject (it **validates** the
 * field: an undeclared value answers `400 invalid_value` naming the accepted
 * set). So a `toggle`-only model declares no menu here and keeps the free
 * lane's token ladder; a `budget_tokens` model does the same.
 *
 * ### Where this table departs from models.dev, and why
 *
 * - `contextWindow`: the two free DeepSeek/GLM ids use the published safe
 *   200000/32000 limits. Earlier isolated ~1M-token requests were accepted,
 *   but real multi-turn sessions hit a much lower gateway ceiling (#744).
 *   An accepted probe is not a continuity guarantee: the host must compact
 *   before the serving lane rejects its next turn. Paid and other relays keep
 *   their own capacities.
 * - `disabled` rung: offered only where the model's own `effort.values`
 *   includes `none`. GLM 5.3 Flash does not list `none`, and four samples at
 *   `none` still spent a median 552 reasoning tokens — an Off rung there would
 *   be a control the model does not honour.
 * - `space-bunny-free` declares `low…max` with no `none`; a `none` request is
 *   rejected outright, so its menu has no Off rung either.
 * - `vision` for `longcat-2.5-preview-free` follows the channel-pack's
 *   measured override (models.dev lists `image`, but an image request 500s).
 */
const FREE_ID_OVERRIDES = {
  // Free serving-lane safety limits, not the paid model's capacity (#744).
  'deepseek-v4.1-flash-free': {
    vision: true, contextWindow: 200000, maxOutput: 32000,
    efforts: ['disabled', 'low', 'high', 'max'], effortDefault: 'high',
    effortPatch: { reasoning_effort: '$effort' },
    effortOffPatch: { reasoning_effort: 'none' },
  },
  // models.dev: effort low|high|max. No `none` in the set, and thinking does
  // not switch off in practice, so the menu starts at low.
  'glm-5.3-flash-free': {
    vision: true, contextWindow: 200000, maxOutput: 32000,
    efforts: ['low', 'high', 'max'], effortDefault: 'high',
    effortPatch: { reasoning_effort: '$effort' },
  },
  // models.dev: effort none|minimal|low|medium|high|xhigh; 1M window.
  'nemotron-3.5-super-vl-free': {
    vision: true, contextWindow: 1048576, maxOutput: 131072,
    efforts: ['disabled', 'minimal', 'low', 'medium', 'high', 'xhigh'], effortDefault: 'high',
    effortPatch: { reasoning_effort: '$effort' },
    effortOffPatch: { reasoning_effort: 'none' },
  },
  // models.dev (2026-11-06 roster): the live free set as the Oct-31 churn left
  // it. Numbers are models.dev's published limits; region-gated ids (beam,
  // crouton, pulse) are marked in REGION_SENSITIVE, not here.
  'beam-free': {
    vision: false, contextWindow: 1048576, maxOutput: 131072,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'], effortDefault: 'high',
    effortPatch: { reasoning_effort: '$effort' },
  },
  'flint-40b-free': {
    vision: false, contextWindow: 262144, maxOutput: 65536,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'], effortDefault: 'high',
    effortPatch: { reasoning_effort: '$effort' },
  },
  'pulse-alpha-free': {
    vision: true, contextWindow: 1048576, maxOutput: 131072,
    efforts: ['low', 'high', 'max'], effortDefault: 'high',
    effortPatch: { reasoning_effort: '$effort' },
  },
  // models.dev: 1M window, 270000 output, effort minimal..max (no `none` —
  // thinking does not switch off in practice, so the menu starts at minimal).
  'crouton-alpha-free': {
    vision: true, contextWindow: 1048576, maxOutput: 262144,
    efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], effortDefault: 'high',
    effortPatch: { reasoning_effort: '$effort' },
  },
  // models.dev: 262144/262144, reasoning_options empty → no level menu, so the
  // free lane's token ladder applies.
  'nemotron-3.5-lightning-free': {
    vision: false, contextWindow: 262144, maxOutput: 262144,
  },
  // models.dev: 1M window, 131072 output, reasoning_options `toggle` only →
  // no level menu, so the free lane's token ladder applies.
  // The roster later renamed this id `longcat-2.5-free` (the `-preview` segment
  // is gone), so both spellings are kept: the old one still answers from cached
  // catalogs, and a rename upstream must not drop the row to the default.
  'longcat-2.5-preview-free': {
    vision: false, measuredVision: true, contextWindow: 1048576, maxOutput: 131072,
  },
  'longcat-2.5-free': {
    vision: false, measuredVision: true, contextWindow: 1048576, maxOutput: 262144,
  },
  // models.dev: 200000/32000, no reasoning_options. The lane accepted a
  // 265360-token prompt, so the window is the served one.
  // The listing still says text only. The free lane accepted images in the
  // direct probe documented in vendor/channel-pack/src/opencode-capability.ts.
  'big-pickle': { vision: true, measuredVision: true, contextWindow: 262144, maxOutput: 131072 },
  // The four ids below were absent from this table while the lane already
  // served them, so they fell through to 131072/32768 — the 32768 output cap
  // is what made a ~37k-token conversation fail to compact. Numbers are the
  // listing's own (2026-11-21) and act as the offline floor.
  //
  // `mimo-v2.6-flash-free` is deliberately NOT listed: it already matches the
  // `^mimo.*v2.6` family row, which carries `canDisableThinking: false` — a
  // measured fact (its thinking cannot be switched off). An exact-id entry here
  // would shadow that row and silently re-enable an off-switch the model
  // ignores.
  'hy4-flash-free': {
    vision: true, contextWindow: 1048576, maxOutput: 65536,
  },
  'iceman-free': {
    vision: false, contextWindow: 262144, maxOutput: 131072,
  },
  'tidepool-alpha-free': {
    vision: false, contextWindow: 1048576, maxOutput: 131072,
  },
}

/** Human-facing display names, so a raw upstream id never reaches the picker. */
const DISPLAY_NAMES = {
  'mimo-v2.6-flash-free': 'MiMo V2.6 Flash',
  'beam-free': 'Beam Free',
  'flint-40b-free': 'Flint 40B Free',
  'pulse-alpha-free': 'Pulse Alpha Free',
  'crouton-alpha-free': 'Crouton Alpha Free',
  'nemotron-3.5-lightning-free': 'Nemotron 3.5 Lightning',
  'deepseek-v4.1-flash-free': 'DeepSeek V4.1 Flash',
  'glm-5.3-flash-free': 'GLM 5.3 Flash',
  'big-pickle': 'Big Pickle',
  'hy4-flash-free': 'Hy4 Flash',
  'iceman-free': 'Iceman',
  'longcat-2.5-free': 'LongCat 2.5',
  'tidepool-alpha-free': 'Tidepool Alpha',
}

/** Ids whose regional availability is known to be egress-dependent. The 2.2
 * docs name Beam Free, Crouton Alpha Free and Pulse Alpha Free as region-gated;
 * `muse-spark` kept its marker from the era it served. */
const REGION_SENSITIVE = [/^muse.?spark/, /^beam/, /crouton/, /pulse-alpha/]

/**
 * Is this id on the免密 lane? The gateway's listing mixes paid and free ids;
 * only these answer without a per-user key.
 */
export function isFreeLane(modelId) {
  const base = baseModelId(modelId)
  if (ALWAYS_FREE.has(base)) return true
  return /(?:^|[-_])free(?:$|[-_.])/.test(base)
}

/** A models.dev effort level usable as a menu id and a wire value. */
const EFFORT_LEVEL_TOKEN = /^[a-z0-9][a-z0-9_-]*$/
const MAX_EFFORT_LEVEL_LENGTH = 128
const MAX_EFFORT_LEVELS = 8

function listedLimits(row) {
  return {
    contextWindow: number(row.limit?.context) ?? number(row.context_length) ?? number(row.context_window),
    maxOutput: number(row.limit?.output) ?? number(row.max_output_tokens) ?? number(row.max_output) ?? number(row.max_completion_tokens),
  }
}

function listedEffortLevels(levels) {
  if (!Array.isArray(levels)) return []
  const menu = new Set()
  for (const level of levels) {
    if (typeof level !== 'string' || level.length > MAX_EFFORT_LEVEL_LENGTH || !EFFORT_LEVEL_TOKEN.test(level)) continue
    menu.add(level === 'none' ? 'disabled' : level)
    if (menu.size === MAX_EFFORT_LEVELS) break
  }
  return [...menu]
}

function legacyEffortLevels(row) {
  return Array.isArray(row.reasoning_efforts)
    ? row.reasoning_efforts.filter(level => typeof level === 'string' && level !== '')
      .slice(0, MAX_EFFORT_LEVELS)
    : []
}

function flatEffortDefault(row, levels) {
  const declared = row.default_reasoning_effort === 'none' ? 'disabled' : row.default_reasoning_effort
  return levels.includes(declared) ? declared : undefined
}

/**
 * Capacities the upstream listing itself publishes for one row.
 *
 * The free lane's `/v1/models` speaks models.dev's vocabulary:
 * `limit.context`, `limit.output`, `capabilities.reasoning.effort` and
 * `modalities.input`. Older listings (and the EAC rows) use the flat
 * `context_length` / `context_window`, `max_output` and `reasoning_efforts`
 * names, which stay as fallbacks. These are the serving platform's own
 * numbers, the only source that keeps up with a roster that churns weekly.
 * Returns `null` for a bare id (an older listing, or a row that carries none
 * of these fields) so the caller falls back to the local table.
 */
export function upstreamCapabilities(row, { wire, allowListedOff = true, free = isFreeLane(row?.id) } = {}) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return null
  const manifest = manifestCapabilities(row)
  if (manifest) return manifest
  const { contextWindow, maxOutput } = listedLimits(row)
  const nested = listedEffortLevels(row.capabilities?.reasoning?.effort)
  const flat = free && nested.length === 0 && row.reasoning !== false
  const listedLadder = flat ? listedEffortLevels(row.reasoning_efforts) : nested
  const legacyEfforts = !free && nested.length === 0 ? legacyEffortLevels(row) : []
  const vision = listedVision(row)
  if (contextWindow === undefined && maxOutput === undefined && listedLadder.length === 0
    && legacyEfforts.length === 0 && typeof row.reasoning !== 'boolean' && vision === undefined) return null
  const caps = {}
  if (contextWindow !== undefined) caps.contextWindow = contextWindow
  if (maxOutput !== undefined) caps.maxOutput = maxOutput
  if (typeof row.reasoning === 'boolean') caps.reasoning = row.reasoning
  const listedMenu = allowListedOff ? listedLadder : listedLadder.filter(level => level !== 'disabled')
  // The patch below is a top-level Chat Completions field; the Responses and
  // Messages wires carry effort in their own shapes, so their rows keep the
  // token ladder. Callers that already know their lane's wire (such as EAC,
  // which always speaks Chat) pass it explicitly.
  const chatWire = wire !== undefined
    ? wire === 'chat'
    : (typeof row.id !== 'string' || wireFor(row.id) === 'chat')
  // A ladder with fewer than two choices is no menu: an off-switch alone would
  // default every turn to Off, and a single level offers nothing to pick —
  // the live gateway even rejects tinsel-alpha-free's lone `max` when it is
  // forwarded. Such a row keeps the token ladder and sends no effort.
  if (chatWire && listedMenu.length >= 2) {
    // A declared menu replaces the token ladder (see `hasDeclaredEffortMenu`),
    // so it is completed the way the local table completes these ids: the Off
    // rung is carried by the off patch, and the selected level travels as
    // `reasoning_effort` — otherwise picking a level would send nothing.
    caps.efforts = listedMenu
    caps.effortPatch = { reasoning_effort: '$effort' }
    // Legacy free Chat rows can nominate their own default. Only models.dev
    // menus prefer high implicitly. Neither format defaults to Off by order.
    if (flat) {
      caps.effortDefault = flatEffortDefault(row, listedMenu) ?? listedMenu.find(level => level !== 'disabled')
    } else if (listedMenu.includes('high')) caps.effortDefault = 'high'
    else if (listedMenu[0] === 'disabled') caps.effortDefault = listedMenu[1]
    // The wire's off-switch is `none`, whichever spelling the listing used.
    if (listedMenu.includes('disabled')) caps.effortOffPatch = { reasoning_effort: 'none' }
  } else if (legacyEfforts.length > 0) {
    // Flat `reasoning_efforts` (older listings, EAC rows): unchanged here.
    caps.efforts = legacyEfforts
    // `none` is the wire's off-switch; the listing names it as an effort level.
    if (legacyEfforts.includes('none')) caps.effortOffPatch = { reasoning_effort: 'none' }
  }
  // Image input is spelled either as the bare `image` family marker or as
  // concrete MIME types (`image/png`, `image/jpeg`, …); the live free roster
  // uses the latter. Reading only the bare marker turned every such row into
  // `vision: false`, which then outranked the local table's own `true` (#1121).
  if (vision !== undefined) caps.vision = vision
  return caps
}

function listedVision(row) {
  const inputs = row.modalities?.input ?? row.metadata?.input_modalities
  if (!Array.isArray(inputs) || !inputs.some(input => typeof input === 'string' && input.trim() !== '')) return undefined
  return inputs.some(isImageModality)
}

/** Is one listed input modality an image input (`image` or `image/<subtype>`)? */
function isImageModality(input) {
  return typeof input === 'string' && /^image(?:\/[a-z0-9][a-z0-9._+-]*)?$/i.test(input.trim())
}

/**
 * Look up the baseline capacities for one model id.
 *
 * Use listing values for unknown models and fill missing fields from the local
 * table. Known models retain their curated floors, measured vision exceptions
 * and effort menus. The free DeepSeek/GLM ids have continuity ceilings (#744).
 */
export function capabilitiesFor(modelId, row) {
  const base = baseModelId(modelId)
  const matched = matchedLocalCapabilitiesFor(base)
  const local = matched ?? { vision: false, reasoning: true, contextWindow: 131072, maxOutput: 32768 }
  const fromWire = upstreamCapabilities(row, { wire: wireFor(base), free: true, allowListedOff: local.canDisableThinking !== false })
  if (fromWire === null) return local
  if (fromWire.declaredMetadata && !matched) return fromWire
  const merged = { ...local, ...fromWire }
  if (base === 'deepseek-v4.1-flash-free' || base === 'glm-5.3-flash-free') {
    merged.contextWindow = Math.min(local.contextWindow, fromWire.contextWindow ?? local.contextWindow)
    merged.maxOutput = Math.min(local.maxOutput, fromWire.maxOutput ?? local.maxOutput)
  } else if (matched !== null) {
    merged.contextWindow = Math.max(local.contextWindow, merged.contextWindow)
    merged.maxOutput = Math.max(local.maxOutput, merged.maxOutput)
  }
  if (local.measuredVision === true) merged.vision = local.vision
  // A local menu is curated against the model's real behaviour (a rung the
  // model refuses, an off-switch it ignores), so it outranks the listing's
  // coarser ladder when one is declared.
  if (Array.isArray(local.efforts) && local.efforts.length > 0) {
    merged.efforts = [...local.efforts]
    merged.effortDefault = local.effortDefault
    if (local.effortPatch !== undefined) merged.effortPatch = local.effortPatch
    else delete merged.effortPatch
    if (local.effortOffPatch !== undefined) merged.effortOffPatch = local.effortOffPatch
    else delete merged.effortOffPatch
  }
  return merged
}

/** The local table's own match: an exact id override or a family pattern, else null. */
function matchedLocalCapabilitiesFor(base) {
  const override = FREE_ID_OVERRIDES[base]
  if (override !== undefined) return { reasoning: true, ...override }
  for (const entry of CAPABILITIES) if (entry.match.test(base)) {
    // A `-vl` segment is the vendor's own vision-language marker (nemotron's
    // `nemotron-3.5-super-vl` shipped this way): a family row that predates the
    // variant must not advertise the variant as text-only (#458).
    if (!entry.vision && /(?:^|[-_])vl(?:$|[-_.])/i.test(base)) return { ...entry, vision: true }
    return entry
  }
  return null
}

export function isRegionSensitive(modelId) {
  const base = baseModelId(modelId)
  return REGION_SENSITIVE.some(pattern => pattern.test(base))
}

/** Title-case a bare upstream id into something a picker can show. */
export function displayModelName(modelId) {
  const base = baseModelId(modelId)
  const known = DISPLAY_NAMES[base]
  if (known !== undefined) return known
  const words = base
    .replace(/[-_.]+/g, ' ')
    .replace(/(\d)\s+/g, '$1 ')
    .trim()
    .split(' ')
    .map(word => (/^\d/.test(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(' ')
  return words
}

/**
 * Merge the upstream listing with the local capability table.
 *
 * @param {string[]} ids - raw upstream model ids
 * @returns {Array<object>} catalog entries in listing order
 */
export function buildCatalog(ids) {
  const seen = new Set()
  const entries = []
  for (const raw of ids) {
    // A listing row carries the upstream's own numbers; a bare id does not.
    const row = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : null
    const id = String((row === null ? raw : row.id) ?? '').trim()
    if (id === '' || !isFreeLane(id)) continue
    const base = baseModelId(id)
    if (seen.has(base)) continue
    seen.add(base)
    const caps = capabilitiesFor(base, row)
    entries.push({
      id: base,
      name: displayModelName(base),
      wire: isResponsesModel(base) ? 'responses' : 'chat',
      vision: caps.vision === true,
      reasoning: caps.reasoning !== false,
      contextWindow: number(caps.contextWindow) ?? 131072,
      maxOutput: number(caps.maxOutput) ?? 32768,
      canDisableThinking: Array.isArray(caps.efforts)
        ? caps.efforts.includes('disabled')
        : caps.canDisableThinking !== false,
      regionSensitive: isRegionSensitive(base),
      // A model that declares its own thinking menu carries it end to end, the
      // same shape the absorbed channels use: the level is the real control on
      // the wire. Without a menu the free lane's token-budget ladder applies.
      ...Array.isArray(caps.efforts) ? {
        efforts: [...caps.efforts],
        effortDefault: caps.effortDefault,
        ...caps.effortPatch === undefined ? {} : { effortPatch: caps.effortPatch },
        ...caps.effortOffPatch === undefined ? {} : { effortOffPatch: caps.effortOffPatch },
      ...(caps.declaredMetadata ? { ...caps, reasoning: caps.reasoning, contextWindow: caps.contextWindow, maxOutput: caps.maxOutput, canDisableThinking: caps.efforts.includes('none') } : {}),
      } : {},
    })
  }
  // Capability tags ride along on every row: the summary spreads the entry
  // straight into the client, so this is the one place they need computing.
  for (const entry of entries) entry.tags = capabilityTagsOf(entry)
  return entries
}

function number(value) {
  if (typeof value !== 'number') return undefined
  const tokens = Math.trunc(value)
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined
}

/**
 * Filter and project a raw `/v1/models` listing down to the deduplicated
 * free-lane rows and bounded capability fields `buildCatalog` reads. Cache
 * limits in their flat form and collapse modalities to the text/image marker
 * so older versions can still read the capacity and vision fields they know.
 *
 * Persisting raw rows would write paid models, duplicate ids and large unused
 * fields (`description`, `cost`, `api`, …) into `catalog.json`.
 */
export function freeListingRows(rows) {
  const seen = new Set()
  const kept = []
  for (const raw of Array.isArray(rows) ? rows : []) {
    const row = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : null
    const id = String((row === null ? raw : row.id) ?? '').trim()
    if (id === '' || !isFreeLane(id)) continue
    const base = baseModelId(id)
    if (seen.has(base)) continue
    seen.add(base)
    if (row === null) { kept.push(id); continue }
    const entry = { id }
    const { contextWindow, maxOutput } = listedLimits(row)
    if (contextWindow !== undefined) entry.context_length = contextWindow
    if (maxOutput !== undefined) entry.max_output = maxOutput
    const dynamic = manifestCapabilities(row)
    if (dynamic) {
      if (dynamic.maxContextWindow) entry.max_context_window = dynamic.maxContextWindow
      entry.supported_reasoning_levels = dynamic.efforts
      if (dynamic.effortDefault) entry.default_reasoning_level = dynamic.effortDefault
      if (dynamic.inputModalities) entry.input_modalities = dynamic.inputModalities
    }
    const effort = listedEffortLevels(row.capabilities?.reasoning?.effort)
    if (effort.length > 0) entry.capabilities = { reasoning: { effort } }
    const flat = listedEffortLevels(row.reasoning_efforts)
    if (flat.length > 0) entry.reasoning_efforts = flat
    const declared = flatEffortDefault(row, flat)
    if (declared !== undefined) entry.default_reasoning_effort = declared
    if (typeof row.reasoning === 'boolean') entry.reasoning = row.reasoning
    const local = FREE_ID_OVERRIDES[base]
    const vision = local?.measuredVision === true ? local.vision : listedVision(row)
    if (vision !== undefined) entry.modalities = { input: [vision ? 'image' : 'text'] }
    kept.push(entry)
  }
  return kept
}

/**
 * Parse the gateway's `{"data":[{"id":…}]}` listing.
 *
 * Rows are kept whole by default rather than reduced to ids: `buildCatalog`
 * reads each row's limits, modalities and effort levels, which
 * is what keeps the picker's numbers in step with the roster without a release.
 * Pass `{ idsOnly: true }` for a lane whose builder wants bare ids.
 */
export function parseListing(payload, { idsOnly = false } = {}) {
  const rows = (listingRows(payload) ?? []).map(row => row?.slug && !row.id ? { ...row, id: row.slug } : row)
  const kept = rows.filter(row => typeof row === 'string' ? row !== '' : typeof row?.id === 'string' && row.id !== '')
  return idsOnly ? kept.map(row => (typeof row === 'string' ? row : row.id)) : kept
}

// ── the co-paid lane ──────────────────────────────────────────────────────────
//
// A second producer whose ids are namespaced upstream ids (`org/model`) and
// whose entries carry `channel: 'eac'` end to end: the adapter routes them to
// their own wire, the probe skips them, and the pages show the channel tag.
// Display names are the model's own name under the channel tag — the org
// prefix is routing detail, never a name the picker shows.

export const EAC_CHANNEL = 'eac'
export const EAC_TAG = 'EAC'

const EAC_DISPLAY_NAMES = {
  // These two ids are the lane's routing names; the models behind them are
  // Dahl Inference's (`inference.dahl.global`), whose own docs name them
  // "DeepSeek V4 Flash" and "GLM 5.3 Flash". The card shows that name, not the
  // relay's internal spelling — the org prefix and the `-free` suffix are both
  // routing detail.
  'opencode/deepseek-v4.1-flash-free': 'DeepSeek V4 Flash',
  'opencode/glm-5.3-flash-free': 'GLM 5.3 Flash',
  'deepseek-ai/deepseek-v4.1-flash': 'DeepSeek V4.1 Flash',
  // Kimi K2.6 was removed from the EAC channel on 2026-11-14 (its listing
  // there never served this lane), so it is no longer named here either — an
  // entry the catalog cannot receive is a name the picker never shows.
  'moonshotai/kimi-k3': 'Kimi K3',
  'openai/gpt-oss-20b': 'GPT-OSS 20B',
  'z-ai/glm-5.3': 'GLM 5.3',
  'z-ai/glm-5.3-flash': 'GLM 5.3 Flash',
  'mistralai/mistral-large-4-1t-a52b': 'Mistral Large 4 1T A52B',
  'minimaxai/minimax-m3.1-flash': 'MiniMax M3.1 Flash',
  // AMD Radeon (developer.amd.com.cn). The lane namespaces its ids `amd/…`;
  // the card drops the prefix the same way it drops `org/` elsewhere.
  'amd/DeepSeek-V4.1-Flash': 'DeepSeek V4.1 Flash (AMD)',
  'amd/DeepSeek-V4-Flash': 'DeepSeek V4 Flash (AMD)',
  'amd/Gemma-4-31B-IT': 'Gemma 4 31B IT (AMD)',
  'amd/GLM-5.3-Flash': 'GLM 5.3 Flash (AMD)',
  'amd/MiMo-V2.6-Flash': 'MiMo V2.6 Flash (AMD)',
  'amd/MiniCPM5-2B': 'MiniCPM5 2B (AMD)',
  'amd/MiniCPM-V-4.7-1B': 'MiniCPM-V 4.7 1B (AMD)',
  'amd/MiniCPM-V-4.7-35B-A3B': 'MiniCPM-V 4.7 35B A3B (AMD)',
  'amd/Qwen3.8-27B': 'Qwen3.8 27B (AMD)',
}

/**
 * Capacities per model, read from the upstream model pages
 * (fetched 2026-10-31) — the platform that
 * actually serves these ids through the co-paid lane's upstream channel.
 *
 * Each page embeds its request schema and its `specifications` block; those are
 * the figures below, not a guess:
 *
 * - `mistralai/mistral-large-4-1t-a52b`: `contextLength` 262144, `parameters`
 *   1050B, `inputModalities` Text+Image, `reasoning: true`. Its schema declares
 *   `reasoning_effort` as `enum: ["none","high"]`, default `"high"`, and states
 *   that an omitted field is served as `none` — so its menu is exactly Off and
 *   High, with High as the default. The wire accepted `medium` too, but a value
 *   the published schema does not list is not offered.
 * - `deepseek-ai/deepseek-v4.1-flash`: `contextLength` 1048576, `parameters`
 *   552B, `inputModalities` Text+Image, `reasoning: true`.
 * - `z-ai/glm-5.3-flash`: served on the same upstream platform; its page
 *   carries no embedded spec block (a client-rendered page), so its window and
 *   output follow the same upstream schema family as the two above, and its
 *   menu is the shared `reasoning_effort` enum.
 *
 * upstream's chat schema validates `reasoning_effort` against
 * `none|minimal|low|medium|high|xhigh|max` — a value outside that set answers
 * 400 naming the accepted list. A model's menu here is the intersection of that
 * enum with what the model's own page declares, so every rung is one the
 * platform accepts; a model whose page declares only `none|high` gets exactly
 * those two rather than a generic ladder.
 *
 * `vision` follows `inputModalities` on each page. `maxOutput` is not published
 * per model there, so it is the platform's chat ceiling for these recipes, and
 * the relay still enforces its own limit on the wire.
 */
const EAC_CAPABILITIES = [
  {
    // Relay-specific measurement submitted in #758 (2026-11-04): a 261679
    // prompt-token request completed, while requests around 262K failed.
    // Keep the relay ceiling rather than the vendor's larger model window.
    match: /^minimaxai\/minimax-m3\.1-flash$/,
    vision: false, reasoning: true, contextWindow: 262144, maxOutput: 32768,
  },
  // upstream — the ids the co-paid lane relays from the model provider.
  {
    match: /^mistralai\/mistral-large-4-1t-a52b/,
    vision: true, reasoning: true, contextWindow: 262144, maxOutput: 32768,
    efforts: ['disabled', 'high'], effortDefault: 'high',
    effortPatch: { reasoning_effort: '$effort' },
    effortOffPatch: { reasoning_effort: 'none' },
  },
  {
    match: /^deepseek-ai\/deepseek-v4\.1-flash/,
    vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 32768,
    efforts: ['disabled', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], effortDefault: 'high',
    effortPatch: { reasoning_effort: '$effort' },
    effortOffPatch: { reasoning_effort: 'none' },
  },
  {
    match: /^z-ai\/glm-5\.3-flash/,
    vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 32768,
    efforts: ['disabled', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], effortDefault: 'high',
    effortPatch: { reasoning_effort: '$effort' },
    effortOffPatch: { reasoning_effort: 'none' },
  },
  // The OpenCode lane's two ids, served by Dahl Inference
  // (`inference.dahl.global`, docs read 2026-11-14). Both are the broker's own
  // ids: DeepSeek-V4-Flash-0731 and GLM-5.3-Flash.
  //
  // - Window: Dahl's `/docs/models/` publishes 400K for both.
  // - Vision: Dahl states plainly that vision "is not offered on current
  //   models", and `image_url` content is rejected with a 400 — so `vision` is
  //   false, not the upstream `true` its namesakes carry.
  // - Menu: Dahl validates `reasoning_effort` against
  //   none|minimal|low|medium|high|xhigh|max and rejects `disabled` by name
  //   ("unsupported value: got \"disabled\""), so the off rung is `none` — the
  //   `effortOffPatch` below, which is what the plugin sends for `disabled`.
  // - Output: DeepSeek's ceiling is measured, not guessed — a 5M `max_tokens`
  //   request came back `finish_reason: length` at 8192 completion tokens, so
  //   the broker caps output there regardless of what the caller asks for. GLM
  //   shares that broker cap; Dahl publishes no per-model figure.
  {
    match: /^opencode\/deepseek-v4/,
    vision: false, reasoning: true, contextWindow: 409600, maxOutput: 8192,
    efforts: ['disabled', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], effortDefault: 'high',
    effortPatch: { reasoning_effort: '$effort' },
    effortOffPatch: { reasoning_effort: 'none' },
  },
  {
    // GLM answers with reasoning even at `none` (measured: `none` still spent
    // 57 reasoning tokens), so its menu has no off rung and the card shows the
    // shared-budget tag rather than promising a switch it cannot honour.
    match: /^opencode\/glm-5\.3-flash/,
    vision: false, reasoning: true, contextWindow: 409600, maxOutput: 8192,
    efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], effortDefault: 'high',
    effortPatch: { reasoning_effort: '$effort' },
  },
  // ── AMD Radeon (developer.amd.com.cn) ───────────────────────────────────────
  //
  // Two sources, each used for what it actually publishes:
  //
  // - The platform's own listing (`GET /radeon/api/v1/models`, read 2026-11-14)
  //   carries `context_length`, `architecture.input_modalities`, and a
  //   per-provider block with `vision`, `reasoning` and `tools`.
  //   `supported_parameters` lists `reasoning_effort`, so the level is the real
  //   control on the wire.
  // - The output ceiling comes from **each model's own vendor docs**, because
  //   the platform publishes none. Where a vendor publishes one it is used
  //   verbatim; where a vendor publishes none either, `maxOutput` falls back to
  //   the platform's window and the comment says so — a guess is worse than a
  //   generous ceiling the vendor may clamp.
  //
  // Per-model vendor sources:
  // - DeepSeek V4.1 Flash / V4 Flash: api-docs.deepseek.com model table —
  //   1M context, 384K max output (`deepseek-flash`, "DeepSeek-V4.1-Flash-1017";
  //   the older v4-flash name is served by the same model).
  // - GLM-5.3-Flash: docs.z.ai/guides/llm/glm-5.3-flash — 1M context, 128K max
  //   output. (The platform's listing reports 262144 for this id; the vendor's
  //   own figure is the larger one, so the window below is the platform's, which
  //   is the one requests actually hit.)
  // - Gemma 4 31B IT: ai.google.dev model card — 256K context; Google publishes
  //   no output ceiling, so it inherits the window.
  // - MiMo V2.6 Flash / Qwen3.8 27B / MiniCPM-V 4.7 / MiniCPM5 2B: neither the
  //   platform nor the vendor publishes an output ceiling (checked 2026-11-14),
  //   so each inherits its window and the card shows the window as the ceiling.
  {
    match: /^amd\/DeepSeek-V4\.1-Flash/,
    vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 393216,
    efforts: ['disabled', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], effortDefault: 'high',
    effortPatch: { reasoning_effort: '$effort' },
    effortOffPatch: { reasoning_effort: 'none' },
  },
  {
    match: /^amd\/DeepSeek-V4-Flash/,
    vision: false, reasoning: true, contextWindow: 1048576, maxOutput: 393216,
    efforts: ['disabled', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], effortDefault: 'high',
    effortPatch: { reasoning_effort: '$effort' },
    effortOffPatch: { reasoning_effort: 'none' },
  },
  {
    match: /^amd\/GLM-5\.3-Flash/,
    vision: false, reasoning: true, contextWindow: 262144, maxOutput: 131072,
    efforts: ['disabled', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], effortDefault: 'high',
    effortPatch: { reasoning_effort: '$effort' },
    effortOffPatch: { reasoning_effort: 'none' },
  },
  {
    // Xiaomi publishes no output ceiling for MiMo V2.6 Flash, so it inherits
    // the window rather than a guessed 32K.
    match: /^amd\/MiMo-V2\.6-Flash/,
    vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 1048576,
    efforts: ['disabled', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], effortDefault: 'high',
    effortPatch: { reasoning_effort: '$effort' },
    effortOffPatch: { reasoning_effort: 'none' },
  },
  {
    // Google's Gemma 4 model card states 256K of context and no output ceiling.
    match: /^amd\/Gemma-4-31B-IT/,
    vision: true, reasoning: true, contextWindow: 262144, maxOutput: 262144,
    efforts: ['disabled', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], effortDefault: 'high',
    effortPatch: { reasoning_effort: '$effort' },
    effortOffPatch: { reasoning_effort: 'none' },
  },
  {
    // Alibaba publishes no output ceiling for Qwen3.8-27B on the model-studio
    // pages; it inherits the window.
    match: /^amd\/Qwen3\.8-27B/,
    vision: true, reasoning: true, contextWindow: 262144, maxOutput: 262144,
    efforts: ['disabled', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], effortDefault: 'high',
    effortPatch: { reasoning_effort: '$effort' },
    effortOffPatch: { reasoning_effort: 'none' },
  },
  {
    // OpenBMB publishes no output ceiling for the MiniCPM-V 4.7 pair either.
    match: /^amd\/MiniCPM-V/,
    vision: true, reasoning: true, contextWindow: 262144, maxOutput: 262144,
    efforts: ['disabled', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], effortDefault: 'high',
    effortPatch: { reasoning_effort: '$effort' },
    effortOffPatch: { reasoning_effort: 'none' },
  },
  {
    // MiniCPM5-2B: the project README states "Context Length 131,072" and no
    // output ceiling.
    match: /^amd\/MiniCPM5-2B/,
    vision: false, reasoning: true, contextWindow: 131072, maxOutput: 131072,
    efforts: ['disabled', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], effortDefault: 'high',
    effortPatch: { reasoning_effort: '$effort' },
    effortOffPatch: { reasoning_effort: 'none' },
  },
  {
    match: /^deepseek-ai\/deepseek-v4/,
    vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 32768,
    efforts: ['disabled', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], effortDefault: 'high',
    effortPatch: { reasoning_effort: '$effort' },
    effortOffPatch: { reasoning_effort: 'none' },
  },
  {
    match: /^moonshotai\/kimi-k3/,
    vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 131072,
    efforts: ['low', 'high', 'max'], effortDefault: 'high',
    effortPatch: { reasoning_effort: '$effort' },
  },
  {
    match: /^moonshotai\/kimi/,
    vision: true, reasoning: true, contextWindow: 262144, maxOutput: 98304,
    efforts: ['low', 'high', 'max'], effortDefault: 'high',
    effortPatch: { reasoning_effort: '$effort' },
  },
  {
    match: /^z-ai\/glm-5/,
    vision: false, reasoning: true, contextWindow: 1048576, maxOutput: 131072,
    efforts: ['low', 'high', 'max'], effortDefault: 'high',
    effortPatch: { thinking: { type: 'enabled' }, output_config: { effort: '$effort' } },
  },
  {
    match: /^openai\/gpt-oss/,
    vision: false, reasoning: true, contextWindow: 131072, maxOutput: 32768,
    efforts: ['low', 'medium', 'high'], effortDefault: 'medium',
    effortPatch: { reasoning_effort: '$effort' },
  },
]

/**
 * Display-only ids for the card's small line.
 *
 * The lane serves its ids under its own routing names, with a `-free` suffix
 * that is upstream detail. Behind them are Dahl Inference's models, and the
 * line shows the id Dahl itself publishes (`GET /v1/models`, read 2026-11-14)
 * — that is the string a reader can paste into a Dahl-compatible client. Only
 * the label moves: the catalog `id` is what the adapter matches, and it keeps
 * the lane's spelling.
 */
const EAC_LABELS = {
  'opencode/deepseek-v4.1-flash-free': 'deepseek-ai/DeepSeek-V4-Flash-0731',
  'opencode/glm-5.3-flash-free': 'zai-org/GLM-5.3-Flash',
}

function eacLabel(modelId) {
  const known = EAC_LABELS[modelId]
  if (known !== undefined) return known
  const bare = modelId.includes('/') ? modelId.slice(modelId.indexOf('/') + 1) : modelId
  // Any remaining `-free` suffix is the lane's own routing detail; the line
  // drops it rather than leaking it into the card.
  return bare.replace(/(?:^|[-_])free(?:$|[-_.])/, '')
}

/** `org/model` → the model's own name under the channel tag. */
export function eacDisplayName(modelId) {
  const base = String(modelId ?? '').trim()
  const bare = base.includes('/') ? base.slice(base.indexOf('/') + 1) : base
  const known = EAC_DISPLAY_NAMES[base]
  const pretty = known ?? bare
    .replace(/[-_.]+/g, ' ')
    .trim()
    .split(' ')
    .map(word => (/^\d/.test(word) ? word : word.toUpperCase() === word ? word.toUpperCase() : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(' ')
  return `${EAC_TAG} ${pretty}`
}

/** `opencode/x` → `x`: the free-lane table is keyed by the model's own name. */
function bareEacId(modelId) {
  const value = baseModelId(modelId)
  return value.includes('/') ? value.slice(value.lastIndexOf('/') + 1) : value
}

function eacCapabilitiesFor(modelId, row) {
  const base = EAC_CAPABILITIES.find(entry => entry.match.test(modelId))
    // The lane also relays the free lane's own ids (`opencode/*`, `mimo…`,
    // `nemotron…`): the same model must not lose its window or vision just
    // because it arrived through this channel (#825). The free-lane table is
    // the curated baseline; only an id no table knows keeps the default.
    ?? matchedLocalCapabilitiesFor(bareEacId(modelId))
    ?? { vision: false, reasoning: true, contextWindow: 131072, maxOutput: 32768 }
  // The gateway's own listing carries `context_length` / `max_output` /
  // `modalities` for these ids (measured: it reports 1,048,576 for
  // `mimo-v2.6-flash-free` while the bare default said 131,072 — #825). Its
  // numbers win where they exist; a curated menu still outranks the listing's
  // coarser ladder, exactly like `capabilitiesFor`.
  let fromWire = upstreamCapabilities(row, { wire: 'chat', free: false })
  // fetchSealedListing stores the managed directory's kind as a boolean,
  // including in cached rows. Explicit input modalities still take precedence.
  if (modelId.startsWith('eac-managed/') && typeof row?.vision === 'boolean' && fromWire?.vision === undefined) {
    fromWire = { ...fromWire, vision: row.vision }
  }
  if (fromWire?.declaredMetadata) return fromWire
  if (fromWire === null) return base
  const merged = { ...base, ...fromWire }
  if (modelId === 'minimaxai/minimax-m3.1-flash') {
    merged.contextWindow = Math.min(base.contextWindow, fromWire.contextWindow ?? base.contextWindow)
    merged.maxOutput = Math.min(base.maxOutput, fromWire.maxOutput ?? base.maxOutput)
  }
  if (Array.isArray(base.efforts) && base.efforts.length > 0) {
    merged.efforts = [...base.efforts]
    merged.effortDefault = base.effortDefault
    if (base.effortPatch === undefined) delete merged.effortPatch
    else merged.effortPatch = base.effortPatch
    if (base.effortOffPatch === undefined) delete merged.effortOffPatch
    else merged.effortOffPatch = base.effortOffPatch
  }
  return merged
}

/**
 * Build the co-paid lane's catalog rows from its raw listing ids.
 *
 * Each row retains the serving lane's capacities and modality hints, with a
 * local fallback for older id-only listings.
 */
export function buildEacCatalog(ids) {
  const seen = new Set()
  const entries = []
  for (const raw of ids) {
    // Accept old cached ids and the complete rows retained by current refreshes.
    const id = String(typeof raw === 'object' && raw !== null ? raw.id ?? '' : raw ?? '').trim()
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    const caps = eacCapabilitiesFor(id, typeof raw === 'object' && raw !== null ? raw : null)
    entries.push({
      id,
      name: eacDisplayName(id),
      // The card's small line under the name. The `id` keeps its `org/` prefix —
      // that is what keeps this row distinct from the free lane's same-named
      // model during the merge — but the prefix is routing detail, so the line
      // shows the id the serving platform itself publishes: for the lane's two
      // models that is Dahl's own `deepseek-ai/DeepSeek-V4-Flash-0731` /
      // `zai-org/GLM-5.3-Flash`, which a reader can paste into any Dahl client.
      // The catalog id is untouched, so routing still matches.
      label: eacLabel(id),
      channel: EAC_CHANNEL,
      wire: 'chat',
      vision: caps.vision === true,
      reasoning: caps.reasoning !== false,
      contextWindow: number(caps.contextWindow) ?? 131072,
      maxOutput: number(caps.maxOutput) ?? 32768,
      canDisableThinking: Array.isArray(caps.efforts) ? caps.efforts.includes('disabled') : false,
      regionSensitive: false,
      // Featured rows sort to the top of the EAC page and carry the marks the
      // client renders; the fields are additive, so every other row is untouched.
      ...(raw.x_ofm_recommended === true ? { pinned: true } : {}),
      ...(raw.x_ofm_popular === true ? { popular: true } : {}),
      ...(Number.isFinite(raw.x_ofm_sort_weight) ? { sortWeight: raw.x_ofm_sort_weight } : {}),
      ...(raw.x_ofm_badge === 'new' ? { isNew: true } : raw.x_ofm_badge === 'hot' ? { hot: true } : raw.x_ofm_badge === 'fast' ? { fast: true } : {}),
      // The model's declared thinking menu, copied from ZCode's built-in config.
      ...Array.isArray(caps.efforts) ? { efforts: [...caps.efforts], effortDefault: caps.effortDefault } : {},
      ...caps.effortPatch === undefined ? {} : { effortPatch: caps.effortPatch },
      ...caps.effortOffPatch === undefined ? {} : { effortOffPatch: caps.effortOffPatch },
      ...(caps.declaredMetadata ? { ...caps, reasoning: caps.reasoning, contextWindow: caps.contextWindow, maxOutput: caps.maxOutput, canDisableThinking: caps.efforts.includes('none') } : {}),
    })
  }
  for (const entry of entries) entry.tags = capabilityTagsOf(entry)
  return entries.sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true)
    || (b.sortWeight ?? 0) - (a.sortWeight ?? 0))
}

/** Is this catalog row from the co-paid lane? */
export function isEacEntry(entry) {
  return entry?.channel === EAC_CHANNEL
}

// ── the Kilo channel ──────────────────────────────────────────────────────────
//
// A third producer whose ids are Kilo gateway ids (`org/model`, mostly with a
// `:free` suffix) and whose entries carry `channel: 'kilo'` end to end: the
// adapter routes them to their own wire, the probe skips them (their presence
// in the roster is the verdict — the listing named them this round), and the
// pages show the channel tag. No credential exists on this lane, so there is
// nothing to seal, gate, or leak; the cost is stated upstream instead —
// free-pool prompts may be logged by the provider (README, 免责声明).

export const KILO_CHANNEL = 'kilo'
export const KILO_TAG = 'Kilo'

/**
 * The thinking menu the free pool honours, verified live on 2026-10-06.
 *
 * The gateway speaks OpenRouter's unified `reasoning` object: `effort` picks a
 * level, `enabled: false` switches thinking off. Level runs measured on
 * `nemotron-3.5-lightning` (`reasoning_tokens`: off 0/0/0, low ≈216–252,
 * medium ≈220–428) — the parameter is accepted and forwarded on every probed
 * family, so the menu is the model's own control exactly like the EAC lane's,
 * not a token ladder wearing an effort name.
 *
 * Two families refuse the off rung outright — stepfun and liquid answer HTTP
 * 400 "Reasoning is mandatory for this endpoint and cannot be disabled", and
 * the two auto-routers accept the parameter but keep thinking anyway (verified
 * on `kilo-auto/off`), so their menus omit `disabled` rather than promise a
 * rung that fails the turn. `inkling-small` could not be probed (daily rate
 * limit) and stays conservative with them; ling-3.1 and laguna-xs inherit the
 * off rung from their verified siblings (ling-3.0-sante, laguna-s).
 */
const KILO_EFFORT_PATCH = { reasoning: { effort: '$effort' } }
const KILO_EFFORT_OFF_PATCH = { reasoning: { enabled: false } }
const KILO_REASONING_MANDATORY = [/^stepfun\//, /^liquid\//, /^thinkingmachines\//]
const KILO_NO_DISABLE_IDS = new Set(['kilo-auto/free', 'openrouter/free'])

/** The declared thinking menu for one listing row, EAC shape, or {} when the
 *  row does not declare reasoning support at all. */
function kiloEffortMenuFor(row) {
  const params = Array.isArray(row?.supported_parameters) ? row.supported_parameters : []
  if (!params.includes('reasoning')) return {}
  const id = String(row?.id ?? '')
  const canDisable = !KILO_REASONING_MANDATORY.some(pattern => pattern.test(id))
    && !KILO_NO_DISABLE_IDS.has(id)
  return {
    efforts: canDisable ? ['disabled', 'low', 'medium', 'high'] : ['low', 'medium', 'high'],
    // Parity with the EAC lane: the menu's own default is its top level.
    effortDefault: 'high',
    effortPatch: KILO_EFFORT_PATCH,
    ...canDisable ? { effortOffPatch: KILO_EFFORT_OFF_PATCH } : {},
    canDisableThinking: canDisable,
  }
}

/**
 * Is this raw listing row on Kilo's free pool? Everything else on that gateway
 * is a paid id that answers 401 keyless, and a picker full of guaranteed
 * refusals is worse than a short roster.
 */
export function isKiloFreeRow(row) {
  return row?.isFree === true && typeof row?.id === 'string' && row.id.trim() !== ''
}

/**
 * The picker name: the listing's own name with the vendor prefix and the
 * `(free)` qualifier stripped, under the channel tag — `Nemotron 3
 * Ultra (free)` → `Kilo Nemotron 3 Ultra`. The `org/` prefix is routing
 * detail, never a name the picker shows.
 */
export function kiloDisplayName(row) {
  const raw = typeof row?.name === 'string' ? row.name.trim() : ''
  const bare = (raw !== '' ? raw : String(row?.id ?? ''))
    .replace(/^[^:]{1,40}:\s+/, '')
    .replace(/\s*\(free\)\s*$/i, '')
    .trim()
  const pretty = bare !== '' ? bare : String(row?.id ?? '')
    .replace(/[-_.]+/g, ' ').trim()
    .split(' ')
    .map(word => (/^\d/.test(word) ? word : word.toUpperCase() === word ? word.toUpperCase() : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(' ')
  return `${KILO_TAG} ${pretty}`
}

function kiloEntryOf(row) {
  const context = number(row?.context_length) ?? number(row?.top_provider?.context_length) ?? 131072
  const output = number(row?.top_provider?.max_completion_tokens) ?? 32768
  const modalities = Array.isArray(row?.architecture?.input_modalities) ? row.architecture.input_modalities : []
  const menu = kiloEffortMenuFor(row)
  return {
    id: String(row.id).trim(),
    name: kiloDisplayName(row),
    channel: KILO_CHANNEL,
    wire: 'chat',
    vision: modalities.includes('image'),
    reasoning: true,
    contextWindow: context,
    maxOutput: output,
    // With a declared menu the thinking level itself is the control (a real
    // effort field on the wire); without one the free lane's token-budget
    // ladder applies and the model's streaming thinking cannot be switched off.
    canDisableThinking: menu.canDisableThinking === true,
    regionSensitive: false,
    ...menu.efforts === undefined ? {} : {
      efforts: [...menu.efforts],
      effortDefault: menu.effortDefault,
      effortPatch: menu.effortPatch,
      ...menu.effortOffPatch === undefined ? {} : { effortOffPatch: menu.effortOffPatch },
    },
  }
}

/**
 * Build the Kilo channel's catalog rows from its raw listing rows.
 * Rows that are not on the free pool, or that repeat an id, are dropped.
 */
export function buildKiloCatalog(rows) {
  const seen = new Set()
  const entries = []
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isKiloFreeRow(row)) continue
    const entry = kiloEntryOf(row)
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    entries.push(entry)
  }
  for (const entry of entries) entry.tags = capabilityTagsOf(entry)
  return entries
}

/**
 * Rebuild the channel's rows from the persisted cache (`kiloRows` in the
 * catalog store) — the same objects `buildKiloCatalog` produced, re-validated
 * field by field so a damaged store degrades to a shorter roster instead of a
 * malformed one.
 */
export function reviveKiloCatalog(stored) {
  const seen = new Set()
  const entries = []
  for (const row of Array.isArray(stored) ? stored : []) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue
    if (typeof row.id !== 'string' || row.id.trim() === '' || row.channel !== KILO_CHANNEL) continue
    const entry = {
      ...kiloEntryOf({ ...row, name: typeof row.name === 'string' && row.name !== '' ? row.name : row.id }),
      name: typeof row.name === 'string' && row.name !== '' ? row.name : kiloDisplayName({ id: row.id }),
      contextWindow: number(row.contextWindow) ?? 131072,
      maxOutput: number(row.maxOutput) ?? 32768,
      vision: row.vision === true,
    }
    // The persisted rows are built entries, not listing rows, so the declared
    // thinking menu travels with them (validated field by field) instead of
    // being re-derived from a `supported_parameters` array they never had.
    if (Array.isArray(row.efforts) && row.efforts.length > 0) {
      entry.efforts = row.efforts.filter(level => typeof level === 'string')
      entry.effortDefault = typeof row.effortDefault === 'string' ? row.effortDefault : entry.effortDefault
      if (row.effortPatch !== undefined && row.effortPatch !== null && typeof row.effortPatch === 'object') entry.effortPatch = row.effortPatch
      if (row.effortOffPatch !== undefined && row.effortOffPatch !== null && typeof row.effortOffPatch === 'object') entry.effortOffPatch = row.effortOffPatch
      entry.canDisableThinking = entry.efforts.includes('disabled')
    }
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    entries.push(entry)
  }
  // Revived rows are built entries, but tags are derived from their final
  // fields — recompute them here rather than trusting a persisted copy, so a
  // cache written before a tag rule changed cannot resurrect a stale verdict.
  for (const entry of entries) entry.tags = capabilityTagsOf(entry)
  return entries
}

/** Is this catalog row from the Kilo channel? */
export function isKiloEntry(entry) {
  return entry?.channel === KILO_CHANNEL
}

// ── the extension lane ─────────────────────────────────────────────────────────

/** Catalog tag for models an installed extension serves. */
export const EXTENSION_CHANNEL = 'extension'

/** The built-in lanes an extension may take over (`replaces`). Kept in step
 *  with the marketplace's policy and with the runtime's takeover: only `kilo`
 *  is actually stood down (`laneStandsDown` in src/core/runtime.js), and the
 *  marketplace validator refuses any other claim — listing a lane here that
 *  nothing implements would hand an extension the built-in ids and then lose
 *  its rows to the built-in they collide with. */
const REPLACEABLE_LANES = new Set(['kilo'])

/** Wire spellings an extension channel may speak. */
const EXTENSION_WIRES = new Set(['chat', 'responses', 'messages'])

/**
 * The catalog id one extension model answers to. Extension models are
 * namespaced (`ext:<plugin>/<model>`) so a third-party roster can never shadow
 * a built-in id by accident — unless the extension `replaces` that lane, in
 * which case its models keep the lane's own ids and the built-in rows stand
 * down (the kilo-free official extension demonstrates exactly this).
 */
export function extensionModelId(manifestId, modelId, replaces) {
  const clean = String(modelId ?? '').trim()
  if (replaces !== undefined && REPLACEABLE_LANES.has(replaces)) return clean
  return `ext:${String(manifestId ?? '').trim()}/${clean}`
}

/** Is this catalog row served by an installed extension? */
export function isExtensionEntry(entry) {
  return entry?.channel === EXTENSION_CHANNEL
}

/** Normalize one `listModels`/manifest model row into a catalog entry, or null. */
function extensionEntryOf(manifest, row) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return null
  const modelId = typeof row.id === 'string' ? row.id.trim() : ''
  if (modelId === '' || modelId.length > 128) return null
  const wire = EXTENSION_WIRES.has(row.wire) ? row.wire : 'chat'
  const contextWindow = number(row.contextWindow) ?? 131072
  const entry = {
    id: extensionModelId(manifest.id, modelId, manifest.replaces),
    name: typeof row.name === 'string' && row.name.trim() !== '' ? row.name.trim() : displayModelName(modelId),
    channel: EXTENSION_CHANNEL,
    extensionId: manifest.id,
    extensionName: typeof manifest.name === 'string' ? manifest.name : manifest.id,
    modelId,
    wire,
    vision: row.vision === true,
    reasoning: row.reasoning !== false,
    contextWindow,
    maxOutput: number(row.maxOutput) ?? Math.min(32768, contextWindow),
    canDisableThinking: true,
    regionSensitive: false,
    source: 'manifest',
  }
  if (Array.isArray(row.efforts) && row.efforts.length > 0) {
    const efforts = row.efforts.filter(level => typeof level === 'string' && level !== '').slice(0, 8)
    if (efforts.length > 0) {
      entry.efforts = efforts
      entry.effortDefault = efforts.includes(row.effortDefault) ? row.effortDefault : efforts[efforts.length - 1]
      // The declared level rides the wire as the model's own effort field — the
      // extension names its own spelling via `effortKey` when it is not the
      // common `reasoning_effort`/`reasoning.effort` shapes.
      const key = typeof row.effortKey === 'string' && row.effortKey.trim() !== '' ? row.effortKey.trim() : null
      entry.effortPatch = key !== null ? { [key]: '$effort' } : { reasoning_effort: '$effort' }
      entry.canDisableThinking = efforts.includes('disabled') || efforts.includes('none')
    }
  }
  return entry
}

/**
 * Build the extension lane's catalog rows from one installed channel
 * extension's model list. Rows that repeat an id are dropped.
 */
export function buildExtensionCatalog(manifest, rows) {
  if (!manifest || typeof manifest !== 'object' || typeof manifest.id !== 'string') return []
  const seen = new Set()
  const entries = []
  for (const row of Array.isArray(rows) ? rows : []) {
    const entry = extensionEntryOf(manifest, row)
    if (entry === null || seen.has(entry.id)) continue
    seen.add(entry.id)
    entries.push(entry)
  }
  return entries
}

/**
 * Which built-in lane an enabled extension takes over, or null. Only one
 * extension may replace a lane; the first enabled claim wins and the rest are
 * ignored until the conflict is resolved.
 */
export function extensionReplaces(manifest) {
  const replaces = typeof manifest?.replaces === 'string' ? manifest.replaces : ''
  return REPLACEABLE_LANES.has(replaces) ? replaces : null
}

/**
 * A model's capability tags, derived from fields the catalog already carries.
 *
 * The roster already shows vision/text, thinking, context and output as raw
 * numbers, which answers "what are its limits" but not "what is it good at"
 * (issue #869: 「好多模型都不认识，能不能加几个标签」). These tags answer the
 * second question, and every one of them is *derived* — no new catalog field,
 * no per-model hand-written list that would drift from the real specs.
 *
 * Ids are stable and locale-independent; the client translates them. A tag is
 * only emitted when the underlying fact is known, so an unprobed model gets
 * fewer tags rather than wrong ones.
 *
 * @param {object} entry - a catalog entry (free, EAC, Kilo or channel row).
 * @returns {string[]} tag ids, most distinguishing first.
 */
export function capabilityTagsOf(entry) {
  if (entry === null || typeof entry !== 'object') return []
  const tags = []
  const context = Number(entry.contextWindow)
  const maxOutput = Number(entry.maxOutput)
  const efforts = Array.isArray(entry.efforts) ? entry.efforts : []
  // 200k is the boundary the market settled on for "long context"; anything at
  // or above it can hold a whole repository or book. Below that, only a
  // genuinely large window earns the tag (128k is now ordinary).
  if (Number.isFinite(context) && context >= 200_000) tags.push('long-context')
  if (entry.vision === true) tags.push('vision')
  // Reasoning is only worth advertising when the model lets the caller steer it
  // — a fixed-thinking model is not a feature you can choose to use.
  if (entry.reasoning === true && (efforts.length > 0 || entry.canDisableThinking === true)) tags.push('reasoning')
  // A wide menu is a different claim from a toggle: it means the caller can
  // trade latency for depth on the wire.
  if (efforts.length >= 4) tags.push('thinking-levels')
  if (entry.fast === true) tags.push('fast')
  // A large output ceiling is its own capability — long-form generation and
  // whole-file rewrites are gated by it, not by the input window.
  if (Number.isFinite(maxOutput) && maxOutput >= 65_536) tags.push('long-output')
  if (entry.channel === 'eac') tags.push('eac')
  return tags
}
