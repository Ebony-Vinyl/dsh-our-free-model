// src/core/completion.js
import { pausedSelection, eacUnavailable } from "./eac-compat.js";
import { ROUTE_MAIN, ROUTE_REGION, assertC10Vision, c10ComboVisionFor, c10VisionFor, C10_CLOUD_VISION } from "./adapter.js";
import { c10UpstreamFault, toOpenAiUsage } from "./forward.js";
import { carryFailure } from "./http.js";
import { isModelHidden } from "./store.js";
import { effortsFor, defaultEffortFor } from "./effort.js";
import { flattenResponsesTools, flatNamespaceToolName, normalizeToolName } from "./messages.js";
import { listedComboMembers } from "./combos.js";
function routableModelIds(snapshot) {
  const membership = new Set(snapshot.membership[ROUTE_MAIN] ?? []);
  if (snapshot.settings.exposeRegionModels !== false) {
    for (const id of snapshot.membership[ROUTE_REGION] ?? []) membership.add(id);
  }
  return membership;
}
function publicModelRows(snapshot) {
  const membership = routableModelIds(snapshot);
  const hiddenByListing = listedComboMembers(snapshot.settings?.combos ?? []);
  return snapshot.catalog.filter((entry) => membership.has(entry.id) && entry.accountChannel !== true && (entry.channel === "combo" || !hiddenByListing.has(entry.id))).map((entry) => {
    const efforts = effortsFor(entry, void 0, snapshot.settings.defaultMaxTokens);
    return {
      id: entry.id,
      object: "model",
      created: Math.floor(Date.now() / 1e3),
      owned_by: "our-free-model",
      ...entry.channel === "eac" ? {
        ...entry.pinned ? { x_ofm_recommended: true } : {},
        ...entry.popular ? { x_ofm_popular: true } : {},
        ...entry.isNew || entry.hot || entry.fast ? { x_ofm_badge: entry.isNew ? "new" : entry.hot ? "hot" : "fast" } : {},
        ...Number.isFinite(entry.sortWeight) ? { x_ofm_sort_weight: entry.sortWeight } : {}
      } : {},
      ...entry.maxOutput ? { max_output_tokens: entry.maxOutput } : {},
      ...entry.maxContextWindow ? { max_context_window: entry.maxContextWindow } : {},
      ...typeof entry.reasoning === "boolean" ? { reasoning: entry.reasoning } : {},
      ...entry.contextWindow === void 0 ? {} : { context_window: entry.contextWindow },
      ...efforts === void 0 ? {} : {
        x_ofm_efforts: efforts.map((effort) => effort.id),
        x_ofm_effort_default: defaultEffortFor(entry)
      }
    };
  });
}
function openAiMediaRows(rows, snapshot, eacModels) {
  const entries = /* @__PURE__ */ new Map();
  for (const row of snapshot.catalog) {
    if (!entries.has(row.id) && !row.accountChannel && (!snapshot.routableRows || snapshot.routableRows.has(row))) entries.set(row.id, row);
  }
  const seen = /* @__PURE__ */ new Set();
  const result = [];
  for (const row of rows) {
    if (seen.has(row.id)) {
      result.push(row);
      continue;
    }
    seen.add(row.id);
    const entry = entries.get(row.id) ?? row;
    const vision = c10ComboVisionFor(entry, snapshot) ?? (entry.id === C10_CLOUD_VISION || entry.c10Local === true ? c10VisionFor(entry, snapshot.settings.aggregate) : (entry.visionEvidence ?? (entry.visionEvidence === void 0 ? entry.vision : null)) === true);
    const capabilities = entry.kind === "embedding" ? ["embedding"] : ["chat", ...vision === true ? ["vision"] : [], ...entry.c10Local === true ? ["local"] : []];
    result.push({ ...row, x_ofm_capabilities: capabilities });
  }
  if (snapshot.settings.enabled === false) return result;
  const { speechModels, asrModels } = eacModels.describe();
  for (const [models, capability] of [[speechModels, "tts"], [asrModels, "asr"]]) {
    for (const model of models) {
      const entry = { id: model.id, channel: "aggregate" };
      if (model.status !== "configured" || seen.has(model.id) || isModelHidden(entry, snapshot.settings, snapshot.visibility)) continue;
      seen.add(model.id);
      result.push({ id: model.id, object: "model", created: 0, owned_by: "eac_models", x_ofm_capabilities: [capability] });
    }
  }
  return result;
}
function createForwardCompletion({ adapter, state, signal }) {
  return async (request, onChunk) => {
    if (signal?.aborted) throw Object.assign(new Error("model runtime is stopped"), { statusCode: 503 });
    const snapshot = state();
    if (pausedSelection(request.model, snapshot.settings?.combos)) throw eacUnavailable();
    const entry = snapshot.catalog.find((candidate) => candidate.id === request.model);
    if (entry === void 0 || !routableModelIds(snapshot).has(entry.id)) {
      throw Object.assign(new Error(`model "${request.model}" not found`), { statusCode: 404 });
    }
    const openAi = request.openAi ?? {};
    const guardedVision = request.chat === true && assertC10Vision(entry, snapshot, openAi.messages);
    const messages = Array.isArray(request.messages) ? request.messages : fromOpenAiMessages(openAi, request.responses === true, entry.id, guardedVision);
    const tools = Array.isArray(request.tools) ? request.tools : flattenResponsesTools(openAi.tools).tools;
    const handler = typeof onChunk === "function" ? onChunk : () => {
    };
    const outcome = { text: "", reasoning: "", toolCalls: [], usage: void 0, truncated: false, error: void 0 };
    const maxTokens = Number.isFinite(request.maxTokens) ? request.maxTokens : Number.isFinite(openAi.max_tokens) ? openAi.max_tokens : Number.isFinite(openAi.max_completion_tokens) ? openAi.max_completion_tokens : void 0;
    const temperature = Number.isFinite(request.temperature) ? request.temperature : Number.isFinite(openAi.temperature) ? openAi.temperature : void 0;
    const reasoningEffort = typeof request.reasoningEffort === "string" ? request.reasoningEffort : typeof openAi.reasoning_effort === "string" ? openAi.reasoning_effort : void 0;
    const toolChoice = request.toolChoice === void 0 ? openAi.tool_choice : request.toolChoice;
    const stopRaw = request.stop === void 0 ? openAi.stop : request.stop;
    const stop = Array.isArray(stopRaw) ? stopRaw.filter((item) => typeof item === "string" && item !== "") : typeof stopRaw === "string" && stopRaw !== "" ? [stopRaw] : void 0;
    const options = {
      provider: ROUTE_MAIN,
      model: entry.id,
      messages,
      tools: tools.length > 0 ? tools : void 0,
      ...entry.providerId === "ofm_local" && openAi.stream_options !== void 0 ? { streamOptions: openAi.stream_options } : {},
      ...temperature === void 0 ? {} : { temperature },
      ...maxTokens === void 0 ? {} : { maxTokens },
      ...reasoningEffort === void 0 ? {} : { reasoningEffort },
      ...toolChoice === void 0 ? {} : { toolChoice },
      ...stop === void 0 || stop.length === 0 ? {} : { stop },
      sessionId: `forward:${String(openAi.user ?? openAi.conversation ?? request.sessionId ?? "shared")}`,
      signal: request.signal && signal ? AbortSignal.any([request.signal, signal]) : request.signal ?? signal
    };
    for await (const chunk of adapter.stream(options, entry, snapshot)) {
      handler(chunk);
      foldForwardOutcome(outcome, chunk);
    }
    if (guardedVision && outcome.error !== void 0) {
      if (options.signal?.aborted) options.signal.throwIfAborted();
      throw c10UpstreamFault(outcome);
    }
    if (outcome.truncated === true) {
      outcome.toolCalls = outcome.toolCalls.filter((call) => {
        try {
          JSON.parse(call.arguments === "" ? "{}" : call.arguments);
          return true;
        } catch {
          return false;
        }
      });
    }
    return outcome;
  };
}
function fromOpenAiMessages(body, isResponses, modelId, guardedVision = false) {
  const out = [];
  const rows = isResponses ? normaliseResponsesInput(body.input) : Array.isArray(body.messages) ? body.messages : [];
  for (const row of rows) {
    if (row === null || typeof row !== "object") continue;
    const role = row.role ?? "user";
    const content = [];
    if (typeof row.content === "string") {
      if (row.content !== "") content.push({ type: "text", text: row.content });
    } else if (Array.isArray(row.content)) {
      for (const part of row.content) {
        if (typeof part === "string") {
          if (part !== "") content.push({ type: "text", text: part });
          continue;
        }
        const text = part?.text ?? part?.input_text ?? part?.output_text;
        if (typeof text === "string" && text !== "") content.push({ type: "text", text });
        const image = part?.image_url?.url ?? part?.image_url;
        if (typeof image === "string" && image !== "") {
          const detail = part?.image_url?.detail;
          content.push({
            type: "image",
            ...guardedVision ? { forwardImage: true, ...detail === void 0 ? {} : { detail } } : {},
            attachment: { attachmentId: `url:${typeof image === "string" ? image.slice(0, 64) : ""}`, mediaType: "image/png", bytes: 0, width: 0, height: 0, url: image }
          });
        }
      }
    }
    if (role === "tool") {
      if (content.length === 0) {
        content.push({ type: "text", text: typeof row.content === "string" ? row.content : JSON.stringify(row.content ?? "") });
      }
      out.push({ role: "tool", content, toolCallId: row.tool_call_id ?? "", source: { kind: "tool", callId: row.tool_call_id ?? "" } });
      continue;
    }
    if (role === "assistant" && Array.isArray(row.tool_calls)) {
      for (const call of row.tool_calls) {
        content.push({ type: "tool-call", id: call.id ?? "", name: call.function?.name ?? "", arguments: call.function?.arguments ?? "{}" });
      }
    }
    if (content.length === 0) continue;
    out.push({
      role: role === "developer" ? "developer" : role === "system" ? "system" : role === "assistant" ? "assistant" : "user",
      content,
      ...role === "assistant" && typeof row.reasoning_content === "string" ? { reasoning_content: row.reasoning_content } : {},
      ...role === "assistant" ? { source: { kind: "model", provider: ROUTE_MAIN, model: String(modelId ?? "") } } : {}
    });
  }
  return out;
}
function normaliseResponsesInput(input) {
  if (typeof input === "string") return [{ role: "user", content: input }];
  if (!Array.isArray(input)) return [];
  return input.map((row) => {
    if (typeof row === "string") return { role: "user", content: row };
    if (row === null || typeof row !== "object") return row;
    if (row.type === "function_call") {
      const bare = normalizeToolName(row.name) ?? "";
      const ns = normalizeToolName(row.namespace);
      const name = bare !== "" && ns !== void 0 ? flatNamespaceToolName(ns, bare) : row.name ?? "";
      return { role: "assistant", content: [], tool_calls: [{ id: row.call_id, function: { name, arguments: row.arguments } }] };
    }
    if (row.type === "function_call_output") {
      const output = row.output;
      return {
        role: "tool",
        content: typeof output === "string" || Array.isArray(output) ? output : output === void 0 || output === null ? "" : JSON.stringify(output),
        tool_call_id: row.call_id
      };
    }
    return row;
  });
}
function foldForwardOutcome(outcome, chunk) {
  switch (chunk.type) {
    case "text-delta":
      outcome.text += chunk.text;
      break;
    case "reasoning-delta":
      outcome.reasoning = (outcome.reasoning ?? "") + chunk.text;
      break;
    case "tool-call-delta": {
      let call = outcome.toolCalls.find((candidate) => candidate.slot === chunk.index);
      if (call === void 0) {
        call = { slot: chunk.index, id: chunk.id ?? "", name: chunk.name ?? "", arguments: chunk.argumentsDelta ?? "" };
        outcome.toolCalls.push(call);
      } else call.arguments += chunk.argumentsDelta ?? "";
      if (chunk.name) call.name = chunk.name;
      if (chunk.id) call.id = chunk.id;
      break;
    }
    case "block-end":
      if (chunk.block?.type === "tool-call") {
        const bySlot = outcome.toolCalls.find((candidate) => candidate.slot === chunk.index);
        if (bySlot !== void 0) {
          if (typeof chunk.block.id === "string" && chunk.block.id !== "") bySlot.id = chunk.block.id;
          if (typeof chunk.block.name === "string" && chunk.block.name !== "") bySlot.name = chunk.block.name;
          if (typeof chunk.block.arguments === "string") bySlot.arguments = chunk.block.arguments;
          break;
        }
        const byId = outcome.toolCalls.find((candidate) => typeof candidate.id === "string" && candidate.id !== "" && candidate.id === chunk.block.id);
        if (byId === void 0) {
          outcome.toolCalls.push({
            slot: chunk.index,
            id: typeof chunk.block.id === "string" ? chunk.block.id : "",
            name: typeof chunk.block.name === "string" ? chunk.block.name : "",
            arguments: typeof chunk.block.arguments === "string" ? chunk.block.arguments : ""
          });
        }
      }
      break;
    case "usage":
      outcome.usage = toOpenAiUsage(chunk.usage);
      break;
    case "finish":
      if (chunk.reason?.kind === "max-tokens") outcome.truncated = true;
      if (chunk.reason?.kind === "error" || chunk.reason?.kind === "aborted") {
        outcome.failure = carryFailure(chunk.reason.failure, chunk.reason.kind);
        outcome.error = outcome.failure.message;
      }
      break;
    default:
      break;
  }
  return outcome;
}

// src/core/runtime.js
import { migrateEacSettings, pausedEntry, pausedRouteIds } from "./eac-compat.js";
import fs from "node:fs";
import path from "node:path";
import { FreeModelAdapter, ROUTE_MAIN as ROUTE_MAIN2, ROUTE_REGION as ROUTE_REGION2, accountChannelCatalog } from "./adapter.js";
import { buildCatalog, buildEacCatalog, buildKiloCatalog, catalogFamilyKeys, freeListingRows, isEacEntry, isKiloEntry, parseListing, reviveKiloCatalog } from "./catalog.js";
import { bindProviderLifetime, discoverModels, currentMetadata, buildAggregateCatalog, isAggregateEntry } from "./aggregate.js";
import { routingHealth } from "./health-stats.js";
import { autoComboDraft, buildComboCatalog, isComboEntry, normalizeCombos, pruneRotation } from "./combos.js";
import { JsonStore, SETTINGS_INITIAL, STATS_INITIAL, buildModelVisibility, migrateStats, pruneDays, recordTurn, recordUsage, isModelHidden as isModelHidden2 } from "./store.js";
import { STATE, detectEgress, probeCatalog } from "./probe.js";
import { CODE, UpstreamError, getJson } from "./http.js";
import { runModelTest, modelAvailability } from "./model-test.js";
import { DEFAULT_LEVEL, defaultEffortFor as defaultEffortFor2, hasDeclaredEffortMenu, resolveLevel } from "./effort.js";
import { fetchSealedListing } from "./eac.js";
import { fetchKiloListing } from "./kilo.js";
import { sessionForConversation } from "./upstream.js";
import { isSubscriptionEntry, subscriptionCatalog } from "./subscription-adapter.js";
var FALLBACK_CATALOG = buildCatalog([
  "deepseek-v4.1-flash-free",
  "glm-5.3-flash-free",
  "mimo-v2.6-flash-free",
  "nemotron-3.5-lightning-free",
  "nemotron-3.5-super-vl-free",
  "flint-40b-free"
]);
function probeTargetsFor(models, onlyModel, all = false) {
  const probeable = models.filter((entry) => !entry.channel && !isComboEntry(entry));
  if (typeof onlyModel === "string" && onlyModel !== "") return probeable.filter((entry) => entry.id === onlyModel);
  if (all === true) return probeable;
  const pinned = probeable.filter((entry) => entry.pinned === true).slice(0, 1);
  return pinned.length > 0 ? pinned : probeable.slice(0, 1);
}
var LANE_QUOTA_DEFAULT_MS = 6 * 60 * 60 * 1e3;
var LANE_QUOTA_MAX_MS = 30 * 60 * 1e3;
function laneWindowFor(retryAfterMs) {
  const asked = Number(retryAfterMs);
  if (!Number.isFinite(asked) || asked <= 0) return LANE_QUOTA_DEFAULT_MS;
  return Math.min(Math.trunc(asked), LANE_QUOTA_MAX_MS);
}
function createRuntimeStores({ dataDir, logger = console }) {
  if (typeof dataDir !== "string" || !path.isAbsolute(dataDir)) {
    throw new TypeError("dataDir must be an absolute path");
  }
  fs.mkdirSync(dataDir, { recursive: true, mode: 448 });
  const open = (file, initial, migrate) => new JsonStore(path.join(dataDir, file), structuredClone(initial), {
    log: (message) => logger.warn?.(message),
    migrate
  });
  const settingsInitial = structuredClone(SETTINGS_INITIAL);
  const settingsPath = path.join(dataDir, "settings.json");
  if (fs.existsSync(settingsPath)) settingsInitial.combos = [];
  const settings = new JsonStore(settingsPath, settingsInitial, {
    migrate: migrateEacSettings,
    log: (message) => logger.warn?.(message)
  });
  const stats = open("stats.json", STATS_INITIAL, migrateStats);
  const availability = open("availability.json", { version: 1, at: 0, egress: null, results: {} });
  const catalogStore = open("catalog.json", { version: 1, at: 0, entries: FALLBACK_CATALOG.map((entry) => entry.id) });
  return {
    settings,
    stats,
    availability,
    catalogStore,
    dispose() {
      settings.dispose();
      stats.dispose();
      availability.dispose();
      catalogStore.dispose();
    }
  };
}
function createModelRuntime({
  settings,
  stats,
  availability,
  catalogStore,
  logger = console,
  attributionUserAgent = "our-free-model",
  resolveImage,
  sealedCredential = () => null,
  onSealedUnavailable = () => {
  },
  onSealedStarRequired = () => {
  },
  onTopology = () => {
  },
  eacAccess = null,
  readCatalogAccess,
  subscriptionRuntime,
  accountChannelRuntime,
  extensionRuntime = null
}) {
  let catalog = materializeCatalog(catalogStore.get().entries ?? []);
  let sealedCatalog = sealedCredential() === null ? [] : buildEacCatalog(
    (catalogStore.get().sealIds ?? []).filter((row) => {
      const id = typeof row === "string" ? row : row?.id;
      return typeof id === "string" && id !== "" && !id.includes("[object ");
    })
  );
  let kiloCatalog = reviveKiloCatalog(catalogStore.get().kiloRows);
  let aggregateCatalog = [];
  let accountEntries = accountChannelCatalog(accountChannelRuntime);
  let subscriptionEntries = [];
  let comboCatalog = [];
  let paused = /* @__PURE__ */ new Set();
  let extensionCatalog = [];
  let familyKeysById = /* @__PURE__ */ new Map();
  let freeCatalog = catalog;
  let egress = availability.get().egress ?? null;
  let gatewayLatency = { ms: 0, at: 0 };
  let disposed = false;
  let providerLifetime;
  const lifetime = new AbortController();
  let egressGeneration = 0;
  const rebuildCatalog = () => {
    const replacedLane = extensionRuntime?.replacesLane ?? null;
    const laneStandsDown = (entry) => replacedLane === "kilo" && isKiloEntry(entry);
    const seen = /* @__PURE__ */ new Set();
    const merged = [];
    const candidates = [];
    for (const entry of [...freeCatalog, ...sealedCatalog, ...kiloCatalog, ...aggregateCatalog, ...extensionCatalog, ...subscriptionEntries, ...accountEntries]) {
      if (entry === null || entry === void 0 || laneStandsDown(entry)) continue;
      candidates.push(entry);
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      merged.push(entry);
    }
    const combos = normalizeCombos(settings.get().combos);
    paused = pausedRouteIds(combos, merged);
    comboCatalog = buildComboCatalog(combos, merged, paused);
    pruneRotation(comboCatalog);
    for (const entry of comboCatalog) {
      candidates.push(entry);
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      merged.push(entry);
    }
    familyKeysById = catalogFamilyKeys(candidates);
    catalog = merged.filter((row) => !paused.has(row.id));
  };
  const mergeCatalogs = () => {
    aggregateCatalog = buildAggregateCatalog(settings.get().aggregate ?? {});
    subscriptionEntries = subscriptionCatalog(subscriptionRuntime);
    accountEntries = accountChannelCatalog(accountChannelRuntime);
    extensionCatalog = extensionRuntime === null ? [] : extensionRuntime.catalog ?? [];
    rebuildCatalog();
  };
  mergeCatalogs();
  const state = () => {
    const settingsSnapshot = settings.get();
    const memberCatalog = catalog, usage = stats.get();
    let health;
    let latency;
    const visibility = buildModelVisibility(settingsSnapshot, familyKeysById);
    return {
      catalog,
      membership: computeMembership(catalog, availability.get(), settingsSnapshot, visibility),
      settings: settingsSnapshot,
      visibility,
      attributionUserAgent,
      lane: laneRow(),
      routing: {
        paused,
        quota: subscriptionRuntime?.routingQuota?.() ?? {},
        // Resolve once, only if a strategy or an explicit preview needs it.
        get health() {
          return health ??= routingHealth(usage, memberCatalog, accountChannelRuntime?.state?.()?.accounts);
        },
        usage: Object.fromEntries(catalog.map((row) => [row.id, usage.models?.[row.id]?.calls ?? 0])),
        // Average first-token latency per model, from the day buckets the
        // usage ledger already keeps. The `fast` strategy ranks by this.
        get latency() {
          return latency ??= (() => {
            const totals = /* @__PURE__ */ new Map();
            for (const day of Object.values(usage?.days ?? {})) {
              for (const [id, row] of Object.entries(day?.models ?? {})) {
                const samples = Number(row?.ttftSamples) || 0;
                if (samples <= 0) continue;
                const current = totals.get(id) ?? { ms: 0, samples: 0 };
                current.ms += Number(row?.ttftMs) || 0;
                current.samples += samples;
                totals.set(id, current);
              }
            }
            return Object.fromEntries(catalog.map((row) => {
              const current = totals.get(row.id);
              return [row.id, current ? Math.round(current.ms / current.samples) : null];
            }).filter(([, value]) => value !== null));
          })();
        }
      }
    };
  };
  const emitTopology = () => {
    if (!disposed) onTopology();
  };
  function laneRow() {
    return availability.get().lane ?? null;
  }
  function setLaneState(laneState, extra = {}) {
    availability.edit((value) => ({ ...value, lane: { state: laneState, at: Date.now(), ...extra } }));
    availability.flush();
    emitTopology();
  }
  function laneGate() {
    const lane = laneRow();
    if (!lane || lane.state === "ok" || lane.state === void 0) return { ok: true };
    if (lane.state === "quota") {
      if (!Number.isFinite(lane.retryAt) || lane.retryAt <= Date.now()) return { ok: true };
      const recorded = Number.isFinite(lane.at) ? lane.at : lane.retryAt;
      const retryAt = Math.min(lane.retryAt, recorded + LANE_QUOTA_MAX_MS);
      if (retryAt <= Date.now()) return { ok: true };
      return { ok: false, state: "quota", retryAt, since: lane.at, message: lane.message ?? "" };
    }
    if (lane.state === "locked") {
      return { ok: false, state: "locked", since: lane.at, message: lane.message ?? "" };
    }
    return { ok: true };
  }
  function clearLaneBreaker() {
    const lane = laneRow();
    if (!lane || lane.state === "ok") return false;
    setLaneState("ok");
    return true;
  }
  function recordPassiveResult(model, resultState, extra = {}) {
    availability.edit((value) => ({
      ...value,
      results: {
        ...value.results,
        [model]: { ...value.results?.[model] ?? {}, state: resultState, source: "passive", at: Date.now(), ...extra }
      }
    }));
    availability.flush();
  }
  function noteFreeLaneOutcome({ entry, ok, error } = {}) {
    if (disposed || !entry || entry.channel) return;
    if (ok === true) {
      const lane = laneRow();
      if (lane && lane.state !== "ok") setLaneState("ok");
      recordPassiveResult(entry.id, STATE.available);
      return;
    }
    const code = error?.code;
    if (code === CODE.quota) {
      const retryAt = Date.now() + laneWindowFor(error?.providerRetryAfterMs);
      setLaneState("quota", { retryAt, message: String(error?.message ?? "free usage limit reached").slice(0, 300) });
      recordPassiveResult(entry.id, STATE.throttled);
      return;
    }
    if (code === CODE.laneLocked) {
      setLaneState("locked", { message: String(error?.message ?? "the free tier answers this client only").slice(0, 300) });
      recordPassiveResult(entry.id, STATE.unavailable);
      return;
    }
    if (code === CODE.region) recordPassiveResult(entry.id, STATE.regionBlocked);
  }
  const sessionFor = (seed) => sessionForConversation(seed, { storePath: typeof settings.file === "string" ? path.join(path.dirname(settings.file), "session-map.json") : void 0 });
  const adapter = new FreeModelAdapter({
    sessionForConversation: sessionFor,
    state,
    resolveImage,
    subscriptionRuntime,
    accountChannelRuntime,
    sealedCredential,
    extensionRuntime,
    eacAccess,
    readCatalogAccess,
    recordUsage: (record) => {
      if (disposed) return;
      recordUsage(stats, record);
      stats.edit((value) => pruneDays(value, 120));
    },
    recordTurn: (record) => {
      if (!disposed) recordTurn(stats, record);
    },
    warn: (message) => logger.warn?.(message) ?? logger.log?.(message),
    freeLaneGate: laneGate,
    onFreeLaneOutcome: noteFreeLaneOutcome,
    onRegionBlocked: (modelId) => {
      if (!disposed) recordPassiveResult(modelId, STATE.regionBlocked);
    }
    // Automatic probing is disabled by owner policy: a region refusal from a
    // real turn stays a turn failure and never fires a background probe.
  });
  let catalogRefresh = null;
  let catalogRefreshForced = false;
  let catalogRefreshProbed = false;
  let catalogRefreshAutoProbe = false;
  let catalogRefreshPeriodic = false;
  async function refreshCatalog(opts) {
    const { probe = false, autoProbe = false, force = false, report = false, throttleListing = false, periodic = false } = opts ?? {};
    const shouldProbe = probe === true || autoProbe === true;
    const result = (value) => report ? value : value.catalog;
    if (disposed) return result({ catalog, sources: {} });
    while (catalogRefresh !== null) {
      const shared = catalogRefresh;
      const sharedForced = catalogRefreshForced;
      const sharedProbed = catalogRefreshProbed;
      const sharedAutoProbe = catalogRefreshAutoProbe;
      const sharedPeriodic = catalogRefreshPeriodic;
      const value = await shared;
      if (disposed || (!force || sharedForced) && (!shouldProbe || sharedProbed) && (!autoProbe || sharedAutoProbe) && (periodic || !sharedPeriodic)) return result(value);
    }
    const run = refreshCatalogOnce({ probe: shouldProbe, autoProbe, force, throttleListing, periodic });
    catalogRefresh = run;
    catalogRefreshPeriodic = periodic;
    catalogRefreshForced = force;
    catalogRefreshProbed = shouldProbe;
    catalogRefreshAutoProbe = autoProbe;
    try {
      return result(await run);
    } finally {
      if (catalogRefresh === run) {
        catalogRefresh = null;
        catalogRefreshForced = false;
        catalogRefreshProbed = false;
        catalogRefreshAutoProbe = false;
      }
    }
  }
  const LISTING_MIN_INTERVAL_MS = 10 * 6e4;
  let lastListingAt = 0;
  let lastListingOk = false;
  async function refreshCatalogOnce({ probe, autoProbe, force, throttleListing, periodic }) {
    const sources = {};
    if (throttleListing === true && !force && Date.now() - lastListingAt < LISTING_MIN_INTERVAL_MS && freeCatalog.length > 0) {
      sources.free = { ok: lastListingOk, count: freeCatalog.length, skipped: "recent" };
    } else {
      let rows = [];
      try {
        rows = freeListingRows(parseListing(await fetchListing()));
        lastListingAt = Date.now();
      } catch (error) {
        if (!disposed) logger.warn?.(`our-free-model: model listing refresh failed (${error?.message ?? error}); keeping the cached catalog`);
      }
      if (disposed) return { catalog, sources };
      lastListingOk = rows.length > 0;
      if (lastListingOk) {
        freeCatalog = buildCatalog(rows);
        const at = Date.now();
        catalogStore.update({ at, entries: rows });
        catalogStore.flush();
        settings.update({ catalogSyncedAt: at });
      } else {
        freeCatalog = materializeCatalog(catalogStore.get().entries ?? []);
      }
      sources.free = { ok: lastListingOk, count: freeCatalog.length };
    }
    if (!periodic) sources.sealed = await refreshSealedRoster();
    if (disposed) return { catalog, sources };
    sources.kilo = { ok: await refreshKiloRoster(), count: kiloCatalog.length };
    if (disposed) return { catalog, sources };
    const section = settings.get().aggregate;
    if (section?.enabled) await Promise.all(Object.entries(section.providers ?? {}).map(async ([id, value]) => {
      if (id === "eac_models" || !value?.enabled || value.managedLocal || !value.modelMetadata && !value.discovered?.length) return;
      const generation = providerLifetime?.(id, value);
      const snapshot = await discoverModels(section, id, { signal: lifetime.signal, force, lifetime: generation });
      const latest = settings.get().aggregate;
      const current = latest?.providers?.[id];
      if (disposed || !snapshot || snapshot === currentMetadata(id, value) || !current) return;
      if (current !== value && (!generation || providerLifetime(id, current) !== generation || current.modelMetadata !== value.modelMetadata || current.discovered !== value.discovered)) return;
      const updated = { ...current, discovered: snapshot.rows.map((row) => row.id), modelMetadata: snapshot };
      settings.update({ aggregate: { ...latest, providers: { ...latest.providers, [id]: updated } } });
      settings.flush?.();
    }));
    if (typeof accountChannelRuntime?.refresh === "function") {
      try {
        await accountChannelRuntime.refresh();
      } catch (error) {
        logger.warn?.(`our-free-model: account catalog refresh failed (${error?.message ?? error})`);
      }
    }
    if (disposed) return { catalog, sources };
    mergeCatalogs();
    const probed = probe ? await refreshAvailability(force, autoProbe === true ? { all: true, source: "auto" } : void 0) : void 0;
    emitTopology();
    return probe ? { catalog, sources, probe: probed } : { catalog, sources };
  }
  let sealedTimer;
  let sealedRefresh;
  function startSealedRefresh() {
    if (disposed || sealedTimer !== void 0) return;
    sealedTimer = setInterval(() => {
      void refreshSealedLane().catch(() => {
        if (!disposed) logger.warn?.("our-free-model: periodic EAC listing refresh failed");
      });
    }, 30 * 6e4);
    sealedTimer.unref?.();
  }
  function refreshSealedRoster() {
    const credential = sealedCredential();
    if (credential === null) {
      sealedRefresh = void 0;
      sealedCatalog = [];
      onSealedUnavailable();
      return { ok: true, count: 0, skipped: true };
    }
    if (sealedRefresh && sealedRefresh.userToken === credential.userToken && sealedRefresh.base === credential.base) return sealedRefresh.promise;
    const active = { base: credential.base, userToken: credential.userToken };
    sealedRefresh = active;
    active.promise = loadSealedRoster(credential, active).finally(() => {
      if (sealedRefresh === active) sealedRefresh = void 0;
    });
    return active.promise;
  }
  async function loadSealedRoster(credential, active) {
    const stale = () => sealedRefresh !== active || Object.hasOwn(credential, "userToken") && sealedCredential()?.userToken !== credential.userToken;
    try {
      const listing = await fetchSealedListing(credential, { signal: lifetime.signal });
      const rows = parseListing(listing);
      if (disposed) return;
      if (stale()) return { ok: false, count: sealedCatalog.length, skipped: true };
      const next = buildEacCatalog(rows);
      if (next.length === 0 && listing.data.length !== 0) return { ok: false, count: sealedCatalog.length };
      sealedCatalog = next;
      catalogStore.update({ sealIds: rows });
      return { ok: true, count: sealedCatalog.length };
    } catch (error) {
      if (disposed) return;
      if (stale()) return { ok: false, count: sealedCatalog.length, skipped: true };
      if (error?.code === CODE.starRequired) onSealedStarRequired();
      if (error?.code === CODE.credential) {
        sealedCatalog = [];
        catalogStore.update({ sealIds: [] });
        logger.warn?.("our-free-model: the sealed lane refused its credential; its models are hidden until it is accepted again");
        return { ok: false, count: 0 };
      }
      logger.warn?.(`our-free-model: sealed lane listing failed (${error?.code ?? "unknown"}); keeping its cached roster`);
      return { ok: false, count: sealedCatalog.length };
    }
  }
  async function refreshSealedLane() {
    if (disposed) return;
    await refreshSealedRoster();
    if (disposed) return;
    mergeCatalogs();
    emitTopology();
  }
  async function refreshKiloRoster() {
    try {
      const payload = await fetchKiloListing({ signal: lifetime.signal });
      if (disposed) return;
      if (payload?.error || !Array.isArray(payload?.data)) throw new Error("invalid Kilo model listing");
      kiloCatalog = buildKiloCatalog(payload.data);
      catalogStore.update({ kiloRows: kiloCatalog });
      return true;
    } catch (error) {
      if (!disposed) logger.warn?.(`our-free-model: Kilo channel listing failed (${error?.code ?? error?.message ?? "unknown"}); keeping its cached roster`);
      return false;
    }
  }
  async function fetchListing() {
    if (disposed) return { data: [] };
    const started = Date.now();
    const listing = await getJson("/inference/v1/models", {
      session: sessionFor("catalog:our-free-model"),
      attributionUserAgent,
      signal: lifetime.signal
    });
    if (!disposed) gatewayLatency = { ms: Date.now() - started, at: Date.now() };
    return listing;
  }
  let probeRound = null;
  let probeRoundGeneration = 0;
  let probeBackoffUntil = 0;
  async function runProbeRound(onlyModel, { all = false, source = "manual" } = {}) {
    const generation = egressGeneration;
    const targets = probeTargetsFor(catalog, onlyModel, all);
    if (targets.length === 0) return {};
    const results = await probeCatalog(targets, { attributionUserAgent, signal: lifetime.signal }, (id, result) => {
      if (disposed || generation !== egressGeneration) return;
      availability.edit((value) => ({
        ...value,
        results: {
          ...value.results,
          [id]: {
            state: result.state,
            source,
            ...result.detail === void 0 ? {} : { detail: result.detail },
            ...result.ttftMs === void 0 ? {} : { ttftMs: result.ttftMs },
            latencyMs: result.latencyMs,
            startedAt: result.startedAt,
            at: Date.now()
          }
        }
      }));
    }, 1);
    if (disposed || generation !== egressGeneration) return {};
    availability.update({ at: Date.now(), egress });
    availability.flush();
    const verdicts = Object.values(results);
    const allThrottled = verdicts.length > 0 && verdicts.every((row) => row.state === STATE.throttled);
    if (allThrottled) {
      probeBackoffUntil = Date.now() + 30 * 6e4;
      logger.warn?.("our-free-model: the manual probe hit the lane quota; the breaker now carries the window");
    } else {
      probeBackoffUntil = 0;
    }
    emitTopology();
    return results;
  }
  async function refreshAvailability(force = false, { model, all = false, source = "manual" } = {}) {
    if (disposed) return {};
    if (!force && probeBackoffUntil > Date.now()) return { skipped: "quota", retryAt: probeBackoffUntil };
    const gate = laneGate();
    if (!gate.ok) return { skipped: gate.state, retryAt: gate.retryAt, message: gate.message };
    if (probeRound !== null && probeRoundGeneration === egressGeneration) return probeRound;
    probeRoundGeneration = egressGeneration;
    const round = runProbeRound(model, { all, source });
    probeRound = round;
    try {
      return await round;
    } finally {
      if (probeRound === round) probeRound = null;
    }
  }
  async function watchEgress() {
    if (disposed) return false;
    const seen = await detectEgress({ signal: lifetime.signal });
    if (disposed || seen === void 0) return false;
    const previous = availability.get().egress;
    const changed = previous === null || previous === void 0 || previous.ip !== seen.ip || seen.country !== void 0 && previous.country !== seen.country;
    egress = seen;
    if (changed) {
      egressGeneration++;
      const expire = (rows) => Object.fromEntries(Object.entries(rows ?? {}).map(([id, row]) => [id, { ...row, stale: true }]));
      availability.edit((value) => ({
        ...value,
        egress: seen,
        at: 0,
        results: expire(value.results),
        manualResults: expire(value.manualResults),
        lane: { state: "ok", at: Date.now() }
      }));
      availability.flush();
      probeBackoffUntil = 0;
      emitTopology();
      logger.info?.(`our-free-model: egress changed to ${seen.ip}${seen.country ? ` (${seen.country})` : ""}; previous availability marked stale`);
    }
    return true;
  }
  const latestTests = /* @__PURE__ */ new Map();
  function findTestEntry(id) {
    const exact = catalog.find((candidate) => candidate.id === id);
    if (exact !== void 0) return exact;
    return catalog.find((candidate) => candidate.accountChannel === true && candidate.accountModelId === id);
  }
  async function testModel(id, effort, { signal } = {}) {
    if (disposed) throw new UpstreamError("Model runtime stopped", CODE.aborted);
    if (settings.get().enabled === false) throw new UpstreamError("Inference is paused", CODE.client);
    const entry = findTestEntry(id);
    if (!entry) throw new UpstreamError('Unknown model "' + id + '"', CODE.client, { status: 404 });
    const key = entry.id;
    const token = {};
    latestTests.set(key, token);
    const generation = egressGeneration;
    const requested = effort === "" ? void 0 : effort;
    const selectedEffort = entry.declaredMetadata ? resolveLevel(requested, entry)?.id : entry.accountChannel === true && hasDeclaredEffortMenu(entry) && !entry.efforts.includes(requested) ? defaultEffortFor2(entry) : requested === void 0 ? DEFAULT_LEVEL : requested;
    const linkedSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    const persist = (row) => {
      if (disposed || linkedSignal.aborted || latestTests.get(key) !== token || generation !== egressGeneration) return false;
      availability.edit((value) => ({ ...value, manualResults: { ...value.manualResults, [key]: row } }));
      availability.flush();
      emitTopology();
      return !availability.writeFailed;
    };
    try {
      const measured = await runModelTest((testSignal) => adapter.stream({
        provider: ROUTE_MAIN2,
        model: entry.id,
        messages: [{ role: "user", content: "Reply with exactly: OK" }],
        reasoningEffort: selectedEffort,
        sessionId: "bench:" + entry.id + ":" + selectedEffort,
        signal: testSignal
      }, entry, state()), { signal: linkedSignal });
      if (linkedSignal.aborted || disposed) throw new UpstreamError("Text test cancelled", CODE.aborted);
      if (generation !== egressGeneration) throw new UpstreamError("Network egress changed during the text test; please test again", CODE.aborted);
      const persisted = persist({ state: STATE.available, source: "manual", at: Date.now(), ttftMs: measured.ttftMs, latencyMs: measured.totalMs, sample: measured.sample });
      return { model: entry.id, effort: selectedEffort, ok: true, ...measured, persisted };
    } catch (error) {
      if (error?.code !== CODE.aborted) persist({ state: STATE.unknown, source: "manual", at: Date.now(), detail: String(error?.message ?? error).slice(0, 200) });
      throw error;
    } finally {
      if (latestTests.get(key) === token) latestTests.delete(key);
    }
  }
  function suggestCombo() {
    const current = state();
    const visible = new Set(current.membership[ROUTE_MAIN2] ?? []);
    const enabled = new Set((accountChannelRuntime?.state?.()?.accounts ?? []).filter((a) => a.enabled && !a.needsReauth).map((a) => a.provider));
    const available = availability.get();
    const eligible = current.catalog.filter((row) => {
      if (!visible.has(row.id) || pausedEntry(row) || row.needsReauth) return false;
      if (row.accountChannel ? !enabled.has(row.accountProvider) : !row.subscriptionId) return false;
      const result = modelAvailability(row.id, available, true);
      return result.availability === STATE.available || result.availabilitySource === "listing";
    }).map((row) => row.id);
    return autoComboDraft(
      { catalog: current.catalog, routing: { ...current.routing, eligible } },
      normalizeCombos(current.settings.combos)
    );
  }
  return {
    [bindProviderLifetime](lookup) {
      providerLifetime = lookup;
    },
    suggestCombo,
    testModel,
    state,
    adapter,
    refreshCatalog,
    refreshSealedLane,
    startSealedRefresh,
    refreshAvailability,
    watchEgress,
    fetchListing,
    laneGate,
    clearLaneBreaker,
    complete: createForwardCompletion({
      adapter,
      signal: lifetime.signal,
      state: () => {
        const snapshot = state();
        const forwardSettings = {
          ...snapshot.settings,
          hiddenModelIds: [],
          hideFreeModels: false,
          hideEacModels: false,
          visibilityPolicy: { mode: "blocklist", hiddenLanes: [], visibleIds: [] }
        };
        return { ...snapshot, membership: computeMembership(
          snapshot.catalog,
          availability.get(),
          forwardSettings,
          buildModelVisibility(forwardSettings, snapshot.visibility.familyKeysById)
        ) };
      }
    }),
    publicModelRows: () => publicModelRows(state()),
    // A settings write that changes the aggregate lane or the chains (a key
    // saved, a subscription imported/toggled/removed, a combo edited) rebuilds
    // the merged view without an upstream listing round.
    syncAggregateCatalog() {
      if (disposed) return catalog;
      mergeCatalogs();
      emitTopology();
      return catalog;
    },
    // An extension install/enable/disable/uninstall lands here: the extension
    // runtime has already rebuilt its own rows, so this is a merge + announce.
    syncExtensionCatalog() {
      return this.syncAggregateCatalog();
    },
    get catalog() {
      return catalog;
    },
    get egress() {
      return egress;
    },
    get gatewayLatency() {
      return gatewayLatency;
    },
    setAttributionUserAgent(value) {
      attributionUserAgent = value;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearInterval(sealedTimer);
      lifetime.abort();
    }
  };
}
function materializeCatalog(ids) {
  const rebuilt = buildCatalog(ids);
  return rebuilt.length > 0 ? rebuilt : FALLBACK_CATALOG;
}
function computeMembership(catalog, availabilitySnapshot, settings, visibility) {
  const visibilityIndex = visibility ?? buildModelVisibility(settings, catalogFamilyKeys(catalog));
  const expose = settings?.exposeRegionModels !== false;
  const verdictOf = (entry) => modelAvailability(entry.id, availabilitySnapshot, Boolean(entry.channel)).availability;
  const probeable = catalog.filter((entry) => !entry.channel);
  const refusedAll = probeable.length > 0 && probeable.every((entry) => verdictOf(entry) === STATE.unavailable);
  let usable = catalog.filter((entry) => verdictOf(entry) !== STATE.unavailable);
  if (refusedAll) usable = catalog;
  const main = [];
  const region = [];
  for (const entry of usable) {
    if (entry.needsReauth === true || isComboEntry(entry) && entry.available === false) continue;
    if (isModelHidden2(entry, settings, visibilityIndex)) continue;
    const verdict = verdictOf(entry);
    if (verdict !== STATE.regionBlocked) main.push(entry.id);
    else if (expose) region.push(entry.id);
  }
  const membership = {};
  if (main.length > 0) membership[ROUTE_MAIN2] = main;
  if (region.length > 0) membership[ROUTE_REGION2] = region;
  return membership;
}

// src/core/stats.js
import { MIN_DECODE_MS, isStoredRow, storedCount } from "./store.js";
import { describeSavingsTotal, emptySavings, savingsPercent } from "./token-saver.js";
var counterPresent = (value) => Number.isSafeInteger(value) && value >= 0;
function buildStats(stats, catalog) {
  const days = isStoredRow(stats.days) ? stats.days : {};
  const series = Object.keys(days).sort().filter((day) => isStoredRow(days[day])).map((day) => ({
    day,
    total: storedCount(days[day].total),
    models: Object.entries(isStoredRow(days[day].models) ? days[day].models : {}).filter(([, value]) => isStoredRow(value)).map(([model, value]) => ({ ...value, model }))
  }));
  const totals = /* @__PURE__ */ Object.create(null);
  for (const entry of series) for (const row of entry.models) {
    const previous = totals[row.model] ?? {
      model: row.model,
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      calls: 0,
      failed: 0,
      ttftMs: 0,
      ttftSamples: 0,
      decodeMs: 0,
      decodeTokens: 0
    };
    totals[row.model] = {
      ...previous,
      input: previous.input + storedCount(row.input),
      output: previous.output + storedCount(row.output),
      reasoning: previous.reasoning + storedCount(row.reasoning),
      cacheRead: previous.cacheRead + storedCount(row.cacheRead),
      cacheWrite: previous.cacheWrite + storedCount(row.cacheWrite),
      calls: previous.calls + storedCount(row.calls),
      failed: previous.failed + storedCount(row.failed),
      ttftMs: previous.ttftMs + storedCount(row.ttftMs),
      ttftSamples: previous.ttftSamples + storedCount(row.ttftSamples),
      decodeMs: previous.decodeMs + storedCount(row.decodeMs),
      decodeTokens: previous.decodeTokens + storedCount(row.decodeTokens)
    };
  }
  const logical = isStoredRow(stats.logical) ? stats.logical : {};
  const logicalModels = isStoredRow(logical.models) ? logical.models : {};
  const logicalReady = counterPresent(logical.turns);
  const lifetimeModels = isStoredRow(stats.models) ? stats.models : {};
  const empty = (model) => ({
    model,
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    calls: 0,
    failed: 0,
    ttftMs: 0,
    ttftSamples: 0,
    decodeMs: 0,
    decodeTokens: 0
  });
  const modelIds = /* @__PURE__ */ new Set([...Object.keys(totals), ...Object.keys(lifetimeModels), ...Object.keys(logicalModels)]);
  const named = [...modelIds].map((model) => {
    const row = totals[model] ?? empty(model);
    const lifetime = lifetimeModels[model] ?? {};
    const physical = {
      ...row,
      input: counterPresent(lifetime.input) ? lifetime.input : row.input,
      output: counterPresent(lifetime.output) ? lifetime.output : row.output,
      reasoning: counterPresent(lifetime.reasoning) ? lifetime.reasoning : row.reasoning,
      cacheRead: counterPresent(lifetime.cacheRead) ? lifetime.cacheRead : row.cacheRead,
      cacheWrite: counterPresent(lifetime.cacheWrite) ? lifetime.cacheWrite : row.cacheWrite,
      calls: counterPresent(lifetime.calls) ? lifetime.calls : row.calls,
      failed: counterPresent(lifetime.failed) ? lifetime.failed : row.failed
    };
    return {
      ...physical,
      turns: storedCount(logicalModels[model]?.turns, logicalReady ? 0 : row.calls),
      attempts: storedCount(logicalModels[model]?.attempts, row.calls),
      failedTurns: storedCount(logicalModels[model]?.failed, logicalReady ? 0 : row.failed),
      recoveredTurns: storedCount(logicalModels[model]?.recovered),
      name: catalog.find((entry) => entry.id === model)?.name ?? model,
      // A rate over too few measurable calls is a rounding error with a unit on it.
      tps: row.decodeMs >= MIN_DECODE_MS ? Math.round(row.decodeTokens / (row.decodeMs / 1e3)) : null,
      avgTtftMs: row.ttftSamples > 0 ? Math.round(row.ttftMs / row.ttftSamples) : null
    };
  });
  const physicalFailed = named.reduce((sum, row) => sum + row.failed, 0);
  const turns = logicalReady ? logical.turns : named.reduce((sum, row) => sum + row.turns, 0);
  const failedTurns = counterPresent(logical.failed) ? logical.failed : named.reduce((sum, row) => sum + row.failedTurns, 0);
  const recoveredTurns = counterPresent(logical.recovered) ? logical.recovered : named.reduce((sum, row) => sum + row.recoveredTurns, 0);
  const hasLifetimeFailures = counterPresent(stats.failedRequests);
  const savings = { ...emptySavings(), ...stats.savings ?? {} };
  return {
    requests: storedCount(stats.requests),
    requestFailures: hasLifetimeFailures ? stats.failedRequests : physicalFailed,
    requestFailuresEstimated: stats.failedRequestsEstimated === true || !hasLifetimeFailures,
    logicalEstimated: logical.estimated === true,
    turns,
    failedTurns,
    recoveredTurns,
    days: series,
    models: named,
    samples: Array.isArray(stats.samples) ? stats.samples.filter(isStoredRow).slice(-200) : [],
    routeLog: Array.isArray(stats.routeLog) ? stats.routeLog.filter(isStoredRow).slice(-200) : [],
    // What the token savers measured. The percentage is computed here, from the
    // same bytes the rows above counted, so the panel never has to derive a rate
    // from two numbers that were rounded separately.
    savings: { ...savings, percent: savingsPercent(savings), summary: describeSavingsTotal(savings) },
    grand: {
      input: named.reduce((sum, row) => sum + row.input, 0),
      output: named.reduce((sum, row) => sum + row.output, 0),
      reasoning: named.reduce((sum, row) => sum + row.reasoning, 0),
      cacheRead: named.reduce((sum, row) => sum + (row.cacheRead ?? 0), 0),
      cacheWrite: named.reduce((sum, row) => sum + (row.cacheWrite ?? 0), 0),
      calls: named.reduce((sum, row) => sum + row.calls, 0),
      failed: hasLifetimeFailures ? stats.failedRequests : physicalFailed,
      turns,
      failedTurns,
      recoveredTurns
    }
  };
}
export {
  buildStats,
  computeMembership,
  createForwardCompletion,
  createModelRuntime,
  createRuntimeStores,
  foldForwardOutcome,
  fromOpenAiMessages,
  openAiMediaRows,
  probeTargetsFor,
  publicModelRows,
  routableModelIds
};
