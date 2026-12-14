#!/usr/bin/env node
// Static research only. Captured packages are never imported or executed.
import fs from 'node:fs'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canonical, digest, inside, readJson, requireValue, sha256, writeJson } from './common.mjs'
import { loadPlan, verifyReferences } from './inventory.mjs'
import { verifySourceArchives, verifyFileInventory, fileInventory, compareSourceFiles } from './source-audit.mjs'
import { tarMembers, verifyNpmIntegrity } from './community-source.mjs'
import { analyzeDiscovery, loadDiscoveryInputs } from './discovery.mjs'
import { compareSnapshotWithPlan } from './snapshot-diff.mjs'
import { excludedIdentity } from './policy.mjs'

const CATALOG = 'catalog/ofm-market-01'
const EXACT = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0
const sorted = values => [...new Set(values)].sort(compare)
const countBy = (rows, field) => Object.fromEntries(sorted(rows.map(field)).map(key => [key, rows.filter(row => field(row) === key).length]))
const pointerPart = value => String(value).replaceAll('~', '~0').replaceAll('/', '~1')
const CODE = /\.[cm]?[jt]sx?$/i
const TEST = /(?:^|\/)(?:tests?|__tests__|fixtures?|testdata|examples?)(?:\/|\.)|\.(?:test|spec)\.[cm]?[jt]sx?$/i
const FAMILIES = ['provider', 'auth', 'account', 'refresh', 'model', 'quota', 'checkin', 'tool', 'agent', 'hook', 'middleware', 'page', 'action', 'operation', 'async', 'mcp', 'config', 'version', 'dependency', 'data', 'variant', 'endpoint', 'network', 'dynamic', 'entrypoint']

export const CASE_TEMPLATES = Object.freeze({
  DECLARATION_IDENTITY: { oracle: 'Exact source/package/version/member and declared contribution identity match the activated OFM artifact; retain all separate identities.', matrix: ['MK05', 'SY03'] },
  REGISTRATION_REVOKE: { oracle: 'Register this exact contribution, exercise its actual host entry, then disable/uninstall and verify enumeration/execution is revoked.', matrix: ['MK11', 'EX01'] },
  AUTH_SUCCESS_FAILURE_CANCEL: { oracle: 'For this actual authentication method, test success/refusal/cancellation/expiry and verify only granted credential fields enter the authoritative account store.', matrix: ['AU01'] },
  ACCOUNT_VARIANT_ISOLATION: { oracle: 'Run this method/endpoint with two accounts and every evidenced region/plan/team variant; verify account identity and endpoint permission cannot cross.', matrix: ['AU02', 'AU03', 'NT01'] },
  REFRESH_ROTATION_CONCURRENCY: { oracle: 'Concurrent expiry/refusal requests rotate once; persist the new revision before reuse; revoke and reject stale writes.', matrix: ['AU04'] },
  MODEL_CATALOG_ACCOUNT: { oracle: 'Query this exact model/catalog contribution against a real account; verify IDs, parameters, modalities, limits, permissions and unknown/error states.', matrix: ['MD01', 'MD02'] },
  READ_FAILURE_CANCEL: { oracle: 'Test invalid response, timeout and cancellation for this read; preserve unknown versus empty and prevent cross-account retry.', matrix: ['CH04', 'MD01', 'US01'] },
  QUOTA_UNITS_WINDOWS: { oracle: 'Compare this balance/usage result with real upstream units, reset windows, plan and account; refusal/unavailable values stay unknown.', matrix: ['US01'] },
  CHECKIN_IDEMPOTENCY_RESTART: { oracle: 'Perform this real check-in/claim once, repeat it and cross day/restart boundaries; reconcile upstream side effect and scheduler state.', matrix: ['US02', 'SY02'] },
  TOOL_SCHEMA_ROUNDTRIP: { oracle: 'Validate this exact tool input schema, call through the actual host tool entry, verify structured output/error and finish a real tool roundtrip.', matrix: ['EX03'] },
  TOOL_SIDE_EFFECT: { oracle: 'For a semantically confirmed mutating tool, prove duplicate/cancel/retry behavior and account-bound side effects; do not assume idempotency.', matrix: ['EX03', 'CH04'] },
  AGENT_CONNECT_TASK: { oracle: 'Prepare this harness without development PATH assumptions, connect its actual event/tool bridge and complete a real model/tool task.', matrix: ['EX05', 'OP04'] },
  AGENT_RESTORE: { oracle: 'For a confirmed configuration-writing connect/own interface, disconnect/restart and verify owned config is restored without deleting user changes.', matrix: ['EX05', 'SY02'] },
  HOOK_TRANSFORM_ORDER: { oracle: 'Execute this exact hook/middleware stage in a full request/tool/event chain; compare before/after payload, ordering, failure policy, isolation and cancellation.', matrix: ['EX02', 'EX04'] },
  PAGE_RPC_PERMISSION: { oracle: 'Open this exact page/panel/action in the actual host, exercise its routes/RPC and granted assets, validate CSP/token/account scope and revoke on unload.', matrix: ['EX06'] },
  OPERATION_SEMANTICS: { oracle: 'Execute this exact model/endpoint operation with its native DTO and options; verify original output/usage/refusal semantics independently of chat.', matrix: ['OP01', 'OP02'] },
  DECISION_PROBABILITY_PARTIAL_REFUSAL: { oracle: 'Verify choice/score/boolean and numeric probability semantics, batching and partial refusal, then exercise the real classifier/decision-group consumer.', matrix: ['OP01'] },
  MEDIA_RESOURCE_DECODE: { oracle: 'Create or read this actual media result, download/decode it and verify format/dimensions/duration/edits and resource expiry/authorization.', matrix: ['OP02'] },
  ASYNC_JOB_ACCOUNT_TERMINAL: { oracle: 'Create/get/watch/cancel/result on this exact account-bound job through restart; verify upstream IDs, terminal outcomes and resource access.', matrix: ['OP02'] },
  MCP_CLIENT_PROTOCOL: { oracle: 'Use a real external MCP client for initialization/capability negotiation, this tools/list or tools/call/resource entry, schema/errors, auth isolation and cancellation.', matrix: ['OP03'] },
  CONFIG_OPTION_EFFECT: { oracle: 'For this exact option/schema/default, confirm actual request/UI/runtime effect, invalid-value handling and source-specific permissions.', matrix: ['MK11', 'NT01'] },
  CONFIG_WRITE_RESTART: { oracle: 'For a confirmed persistent configuration writer, save then restart and verify the authoritative value, isolation and failure recovery.', matrix: ['SY02'] },
  MIGRATION_EXPLICIT: { oracle: 'For this explicit migration/versioned-state interface, upgrade old state, interrupt and retry, and verify rollback/data ownership.', matrix: ['MK10', 'SY02'] },
  DEPENDENCY_PREFLIGHT: { oracle: 'Resolve this exact declared package/version/integrity/platform and its transitive license/asset/runtime closure before activation; missing/ambiguous dependencies remain blocked.', matrix: ['MK08'] },
  ENDPOINT_DTO_NETWORK: { oracle: 'Freeze this endpoint method/DTO/permissions and account/variant routing; validate a real request/response, refusal, timeout and cancellation.', matrix: ['NT01', 'NT02'] },
  VARIANT_DISTINCTNESS: { oracle: 'Resolve this literal or symbolic provider/region/site/team/plan observation to a concrete variant table and prove distinct auth, endpoint and data ownership.', matrix: ['NT01', 'AU03'] },
  DYNAMIC_ENUMERATION: { oracle: 'Resolve this dynamic loading/registration/endpoint computation into its actual finite or discoverable contribution set; preserve unknown alternatives until traced.', matrix: ['EX01', 'F00'] },
})

function sourceEvidence(source, file, bytes, token, end = token?.end) {
  const text = bytes.toString('utf8'), start = token?.start ?? 0, stop = end ?? text.length
  requireValue(Number.isSafeInteger(start) && Number.isSafeInteger(stop) && start >= 0 && stop >= start && stop <= text.length, 'INVALID_SOURCE_EVIDENCE_RANGE')
  return { ...source, member: `${source.memberPrefix ?? ''}${file}`, file, memberSha256: sha256(bytes), memberBytes: bytes.length,
    range: { start, end: stop, unit: 'UTF16_CODE_UNITS', startLine: text.slice(0, start).split('\n').length, endLine: text.slice(0, stop).split('\n').length, excerptSha256: sha256(text.slice(start, stop)) } }
}

// Comments/quoted prose are not declarations. This deliberately does not
// evaluate source or pretend lexical candidates establish complete semantics.
export function capabilityTokens(text) {
  const tokens = []; let at = 0
  while (at < text.length) {
    const start = at, ch = text[at]
    if (/\s/.test(ch)) { at++; continue }
    if (ch === '/' && text[at + 1] === '/') { while (at < text.length && text[at] !== '\n') at++; continue }
    if (ch === '/' && text[at + 1] === '*') {
      at += 2; while (at < text.length && !(text[at] === '*' && text[at + 1] === '/')) at++
      if (at >= text.length) tokens.push({ type: 'unsupported', value: 'UNTERMINATED_COMMENT', start, end: text.length })
      else at += 2
      continue
    }
    if (['"', "'", '`'].includes(ch)) {
      at++; let value = '', escaped = false, dynamic = false, closed = false
      while (at < text.length) {
        if (text[at] === ch) { at++; closed = true; break }
        if (text[at] === '\\') { escaped = true; value += text[at++]; if (at < text.length) value += text[at++]; continue }
        if (ch === '`' && text[at] === '$' && text[at + 1] === '{') dynamic = true
        value += text[at++]
      }
      tokens.push({ type: !closed ? 'unsupported' : dynamic ? 'template' : escaped ? 'escaped-string' : 'string', value, start, end: at }); continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      at++; while (at < text.length && /[A-Za-z0-9_$]/.test(text[at])) at++
      tokens.push({ type: 'id', value: text.slice(start, at), start, end: at }); continue
    }
    if (/\d/.test(ch)) { at++; while (at < text.length && /[\d.]/.test(text[at])) at++; tokens.push({ type: 'number', value: text.slice(start, at), start, end: at }); continue }
    tokens.push({ type: 'punct', value: ch, start, end: ++at })
  }
  return tokens
}

function categoriesOf(name, roles = []) {
  const categories = new Set()
  const rules = [
    ['provider', /^(?:provider|providers|registerProvider)$/i],
    ['auth', /^(?:auth|authorize|authorization|callback|login|logout|signin|signout|authenticate|methods|deviceCode|qrLogin|importCredentials)$/i],
    ['account', /^(?:getAuth|setAuth|saveAuth|accounts?|addAccount|removeAccount|deleteAccount|credentials?|credentialStore)$/i],
    ['refresh', /^(?:refresh|refreshToken|renew|renewToken|keepAlive|refreshLead|rotating)$/i],
    ['model', /^(?:models?|listModels|getModels|liveModels|modelCatalog|configModels|modalities|modelKinds?)$/i],
    ['quota', /^(?:usage|quota|balance|credits?|membership|planQuota|planTitle|creditsWindow|usageOf)$/i],
    ['checkin', /^(?:checkin|checkIn|dailyCheckin|claim|signInDaily|checkinOf|checkinCall)$/i],
    ['tool', /^(?:tools?|search|execute|callTool|toolCall|registerTool|createSearchHook)$/i],
    ['agent', /^(?:agent|connect|disconnect|own|prepare|detect|harness|installCommand)$/i],
    ['hook', /^(?:hooks?|event|onRequest|onResponse|beforeRequest|afterResponse|beforeTool|afterTool|onEvent|onSession|(?:chat|experimental|tool|session|gateway|request|response|message)\..+)$/i],
    ['middleware', /^(?:middleware|gateway|transformRequest|transformResponse|requestHeaders|responseHeaders)$/i],
    ['page', /^(?:page|panels?|rpc|routes?|server)$/i],
    ['action', /^(?:actions?|registerAction)$/i],
    ['operation', /^(?:decides?|decision|choice|score|boolean|embeddings?|rerank|generateImage|generateVideo|synthesizeSpeech|handleMediaFetch|operationKinds?)$/i],
    ['async', /^(?:job|jobId|taskId|task_id|createJob|poll|pollJob|watch|cancelJob|queryVideo|query_video_generation|submit_video_generation|result)$/i],
    ['mcp', /^(?:mcp|mcpServer|registerMcp|listTools|callMcpTool|tools\/list|tools\/call|resources\/list|resources\/read|initialize)$/i],
    ['config', /^(?:config|options|schema|settings|saveConfig|loadConfig|configVersion|migrate|migration|migrateConfig)$/i],
  ]
  for (const [category, pattern] of rules) if (pattern.test(name)) categories.add(category)
  if (roles.includes('agent') && ['connect', 'own', 'disconnect', 'agent'].includes(name)) categories.add('agent')
  return [...categories]
}

function semanticQuestions(category, name) {
  const byCategory = {
    auth: 'Freeze exact login method/type, fields, callback/device/QR/browser/CLI boundary, expiry and required grants.',
    account: 'Determine account owner, credential fields, read/write/delete/import semantics and isolation.',
    refresh: 'Determine rotating/single-use token behavior, authority revision, refresh lead, concurrency and persistence.',
    model: 'Resolve concrete model IDs, actual operation kinds, account entitlements, parameters and dynamic refresh behavior.',
    quota: 'Determine units, balance/windows/reset timestamps/plan semantics and distinguish unknown, refusal and zero.',
    checkin: 'Determine actual claim side effect, eligibility, day/timezone, duplicate semantics and scheduling owner.',
    tool: 'Resolve exact public tool name/input/output schema, host registration path, privileges and side-effect semantics.',
    agent: 'Determine harness commands, config ownership, prepare/connect/task/tool-event/disconnect contracts and restoration.',
    hook: 'Determine exact event/stage, input/output mutation, ordering, failure policy and source-specific options.',
    middleware: 'Trace exact request/response stages, payload effects, persistence and failure/cancellation policy.',
    page: 'Trace page/panel routes, RPC handlers, service options, CSP/token and permissions to actual public entry.',
    action: 'Resolve exact action/menu scope, RPC, permissions and result or mutation.',
    operation: 'Freeze native operation DTO/oracle; a chat path does not cover decision, embedding, rerank or media.',
    async: 'Determine whether this value denotes an actual async resource/job; trace account binding, lifecycle and terminal states.',
    mcp: 'Trace actual MCP transport/version, init/capabilities, every tool/resource name/schema, session/auth and cancellation.',
    config: 'Determine whether this config symbol reads, writes or migrates state and which concrete options have runtime effects.',
    variant: 'Resolve this observation to its own provider/region/site/team/plan/auth/endpoint/data variant; do not merge by brand.',
    endpoint: 'Resolve HTTP method, DTO, origin/path authorization, account/variant binding and actual operation kind.',
    network: 'Trace variable endpoint, redirects, proxy/TLS, method/body/stream semantics, timeout/cancel and account routing.',
    dynamic: 'Trace computed identity/loading/registration and enumerate every reachable contribution or keep alternatives unresolved.',
  }
  return `${byCategory[category] ?? 'Confirm actual contribution and public entrypoint semantics.'} Selector: ${name}`
}

function candidate(category, name, basis, evidence, details = {}) {
  const core = { category, name, basis, evidence, ...details }
  return { capabilityId: `CAP-${digest(core).slice(0, 24)}`, ...core, declarationStatus: basis.startsWith('MANIFEST') || basis.startsWith('JSON_') ? 'DECLARATION_OBSERVED' : 'LEXICAL_CANDIDATE_ONLY',
    needsSemanticReview: true, semanticQuestion: semanticQuestions(category, name), staticExhaustiveness: 'UNRESOLVED', behavior: 'NOT_RUN' }
}

export function manifestCapabilities(manifest, files, source) {
  const bytes = files.get('package.json')
  requireValue(bytes && canonical(JSON.parse(bytes)) === canonical(manifest), 'CAPABILITY_MANIFEST_BYTES_MISMATCH')
  const evidence = pointer => ({ ...sourceEvidence(source, 'package.json', bytes), pointer })
  const rows = [candidate('version', manifest.version, 'MANIFEST_EXACT_PACKAGE_VERSION', evidence('/version'), { packageIdentity: manifest.name })]
  const entrypoints = []
  const addEntry = (kind, value, pointer, details = {}) => {
    const relative = typeof value === 'string' ? value : value?.file ?? value?.entry ?? null
    let target = null, bytes = null, resolution = 'UNRESOLVED_ENTRYPOINT_DECLARATION'
    if (typeof relative === 'string' && !relative.includes('\\') && !relative.includes('\0') && !/^(?:\/|[A-Za-z][\w+.-]*:)/.test(relative)) {
      target = path.posix.normalize(relative.replace(/^\.\//, ''))
      if (target !== '..' && !target.startsWith('../') && files.has(target)) { bytes = files.get(target); resolution = 'CAPTURED_DECLARED_ENTRYPOINT' }
      else resolution = 'UNRESOLVED_ENTRYPOINT_MISSING_OR_UNSAFE'
    }
    const row = candidate(kind, typeof details.identity === 'string' ? details.identity : `${kind}:${pointer}`, 'MANIFEST_CONTRIBUTION', evidence(pointer), {
      declaration: value, entrypoint: { declared: relative, target, resolution, member: target ? `${source.memberPrefix ?? ''}${target}` : null, sha256: bytes ? sha256(bytes) : null }, ...details,
    })
    rows.push(row); if (target && bytes) entrypoints.push({ file: target, kind, capabilityId: row.capabilityId, pointer })
  }
  const walkExports = (value, pointer) => {
    if (typeof value === 'string') addEntry('entrypoint', value, pointer)
    else if (value && typeof value === 'object') for (const [key, child] of Object.entries(value)) walkExports(child, `${pointer}/${pointerPart(key)}`)
  }
  for (const key of ['main', 'module', 'exports', 'bin']) if (manifest[key]) walkExports(manifest[key], `/${key}`)
  for (const kind of ['agent', 'hooks', 'middleware', 'gateway', 'page']) {
    const value = manifest.magpie?.[kind]
    if (value !== undefined) addEntry(({ hooks: 'hook', gateway: 'middleware' })[kind] ?? kind, value, `/magpie/${kind}`)
  }
  for (const kind of ['panels', 'actions']) if (Array.isArray(manifest.magpie?.[kind])) manifest.magpie[kind].forEach((value, index) => addEntry(kind === 'panels' ? 'page' : 'action', value, `/magpie/${kind}/${index}`, { identity: value.id ?? `${kind}:${index}`, slot: value.slot ?? value.menu ?? null }))
  for (const key of ['provider', 'providers']) if (manifest.magpie?.[key] !== undefined) {
    const value = manifest.magpie[key], entries = Array.isArray(value) ? value.map((row, i) => [String(i), row]) : value && typeof value === 'object' && !value.id && !value.providerId ? Object.entries(value) : [[null, value]]
    for (const [index, item] of entries) {
      const id = typeof item === 'string' ? item : item?.id ?? item?.providerId ?? (index !== null && !/^\d+$/.test(index) ? index : null)
      const denied = id ? excludedIdentity({ id, aliases: item?.aliases }) : null
      rows.push(candidate('provider', id ?? `UNRESOLVED_PROVIDER:${key}:${index}`, 'MANIFEST_PROVIDER_DECLARATION', evidence(`/magpie/${key}${index === null ? '' : `/${pointerPart(index)}`}`), { providerId: id, declaration: item, disposition: denied ? 'EXCLUDED_FAMILY_IDENTITY' : 'REQUIRES_ALLOWED_SOURCE_MAPPING', excludedIdentity: denied }))
    }
  }
  for (const key of ['options', 'permissions', 'maxConcurrency']) if (manifest.magpie?.[key] !== undefined) rows.push(candidate('config', key, 'MANIFEST_OPTION_OR_PERMISSION', evidence(`/magpie/${key}`), { declaration: manifest.magpie[key] }))
  for (const kind of ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']) for (const [name, spec] of Object.entries(manifest[kind] ?? {})) rows.push(candidate('dependency', name, 'MANIFEST_DEPENDENCY_SPEC', evidence(`/${kind}/${pointerPart(name)}`), { spec, dependencyClass: kind, exactVersion: EXACT.test(spec), closure: 'NOT_VERIFIED' }))
  return { capabilities: rows, entrypoints }
}

const DATA_KEYS = new Set(['id', 'provider', 'providerId', 'providerID', 'region', 'country', 'site', 'siteId', 'host', 'hostname', 'origin', 'baseURL', 'api', 'apiBase', 'endpoint', 'plan', 'team', 'enterprise', 'type', 'method', 'operationKinds', 'modelKind', 'kind', 'modalities'])
const VARIANT_KEYS = new Set(['provider', 'providerId', 'providerID', 'region', 'country', 'site', 'siteId', 'host', 'hostname', 'origin', 'baseURL', 'api', 'apiBase', 'plan', 'team', 'enterprise'])
const NETWORK_CALLS = /^(?:fetch|request|post|get|put|patch|delete|siteFetch|fetchJson|jsonRequest|rpc|call|connect|WebSocket|EventSource)$/
const DYNAMIC_CALLS = /^(?:import|require|createRequire|eval|Function|registerProvider|registerTool|registerMcp|setProvider|loadPlugin|spawn|spawnSync|fork|exec|execFile|execSync|execFileSync)$/

export function scanCapabilitySource(file, bytes, source, roles = []) {
  const text = bytes.toString('utf8'), rows = [], observations = { exports: [], data: [], variants: [], endpoints: [], network: [], dynamic: [], unsupported: [] }
  const evidence = (t, end) => sourceEvidence(source, file, bytes, t, end)
  if (bytes.length > 2 * 1024 * 1024) return { capabilities: [], observations: { ...observations, unsupported: [{ reason: 'SOURCE_EXCEEDS_STATIC_SCAN_BYTE_LIMIT', evidence: evidence({ start: 0, end: 0 }) }] } }
  const tokens = capabilityTokens(text), stack = [], constants = new Map()
  for (let i = 0; i < tokens.length - 3; i++) {
    if (['const', 'let', 'var'].includes(tokens[i].value) && tokens[i + 1].type === 'id' && tokens[i + 2].value === '=' && tokens[i + 3].type === 'string' && [';', ',', '}', 'const', 'let', 'var', 'export', 'function', 'class'].includes(tokens[i + 4]?.value)) {
      const name = tokens[i + 1].value; constants.set(name, [...(constants.get(name) ?? []), tokens[i + 3].value])
    }
  }
  const valueOf = token => token?.type === 'string' ? { value: token.value, kind: 'LITERAL' }
    : token?.type === 'number' ? { value: Number(token.value), kind: 'NUMBER_LITERAL' }
    : ['true', 'false', 'null'].includes(token?.value) ? { value: token.value === 'null' ? null : token.value === 'true', kind: 'PRIMITIVE_LITERAL' }
    : token?.type === 'id' && constants.get(token.value)?.length === 1 ? { value: constants.get(token.value)[0], kind: 'SINGLE_LEXICAL_BINDING_CONTROL_FLOW_NOT_PROVEN', binding: token.value }
    : { value: null, kind: 'UNRESOLVED_SYMBOLIC_OR_COMPUTED', symbolic: token?.value?.slice(0, 160) ?? null }
  function expressionAt(start, delimiters = [',', ';', '}', ')']) {
    const depth = [], first = tokens[start]; let end = start
    for (; end < Math.min(tokens.length, start + 160); end++) {
      const value = tokens[end].value
      if (!depth.length && delimiters.includes(value)) break
      if (['{', '[', '('].includes(value)) depth.push(value)
      else if (['}', ']', ')'].includes(value)) { if (!depth.length) break; depth.pop() }
    }
    const stop = tokens[Math.max(start, end - 1)]?.end ?? first?.end ?? 0
    const expression = text.slice(first?.start ?? 0, stop)
    return { ...(end === start + 1 ? valueOf(first) : { value: null, kind: 'UNRESOLVED_COMPUTED_EXPRESSION', symbolic: expression.slice(0, 200) }), expression: expression.slice(0, 240), expressionSha256: sha256(expression), expressionTruncated: end >= start + 160, end: stop }
  }
  function add(name, token, basis, details = {}) {
    for (const category of categoriesOf(name, roles)) rows.push(candidate(category, name, basis, evidence(token), details))
  }
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i], next = tokens[i + 1], before = tokens[i - 1]
    if (t.type === 'unsupported') observations.unsupported.push({ reason: t.value, evidence: evidence(t) })
    if (['{', '[', '('].includes(t.value)) {
      const prop = tokens[i - 1]?.value === ':' ? tokens[i - 2]?.value : tokens[i - 1]?.value === '=' ? tokens[i - 2]?.value : null
      stack.push({ open: t.value, label: prop ?? null, start: t.start })
    } else if (['}', ']', ')'].includes(t.value)) stack.pop()
    const context = stack.filter(s => s.label).map(s => s.label).join('.'), objectScope = [...stack].reverse().find(s => s.open === '{'), objectScopeStart = objectScope?.start ?? null
    if (t.value === 'export' && t.type === 'id') {
      if (next?.value === '{') {
        let j = i + 2, part = []
        const publish = () => {
          if (!part.length) return
          const as = part.findIndex(token => token.value === 'as'), original = part[0]?.value, name = as >= 0 ? part[as + 1]?.value : original
          const entry = { name: name ?? 'UNRESOLVED_EXPORT_ALIAS', localName: original, context, objectScopeStart, evidence: evidence(t, part.at(-1).end) }
          observations.exports.push(entry); rows.push(candidate('entrypoint', entry.name, 'SOURCE_NAMED_EXPORT_CANDIDATE', entry.evidence, { localName: original, linkage: 'NAMED_EXPORT_REEXPORT_TARGET_REQUIRES_REVIEW' })); part = []
        }
        for (; j < Math.min(tokens.length, i + 160); j++) { if (tokens[j].value === '}') { publish(); break }; if (tokens[j].value === ',') publish(); else part.push(tokens[j]) }
        continue
      }
      if (['type', 'interface', 'declare'].includes(next?.value)) {
        observations.exports.push({ name: tokens[i + 2]?.value ?? 'UNRESOLVED_TYPE_EXPORT', typeOnly: true, evidence: evidence(t, tokens[i + 2]?.end) })
        continue
      }
      let j = i + 1; if (tokens[j]?.value === 'default') j++; if (tokens[j]?.value === 'async') j++
      if (['const', 'let', 'var', 'function', 'class'].includes(tokens[j]?.value)) j++
      const name = tokens[j]?.type === 'id' ? tokens[j].value : tokens[i + 1]?.value === 'default' ? 'default' : 'UNRESOLVED_EXPORT_LIST_OR_REEXPORT'
      const entry = { name, context, objectScopeStart, evidence: evidence(t, tokens[Math.min(j, tokens.length - 1)]?.end) }
      observations.exports.push(entry)
      rows.push(candidate('entrypoint', name, 'SOURCE_EXPORT_BINDING_CANDIDATE', entry.evidence, { context, linkage: 'PUBLIC_EXPORT_SYNTAX_ONLY_RETURNED_CONTRIBUTIONS_REQUIRE_REVIEW' }))
    }
    if (t.type === 'id' && t.value === 'function' && next?.type === 'id') add(next.value, next, 'SOURCE_FUNCTION_DECLARATION_CANDIDATE', { context, visibility: 'UNRESOLVED_PUBLIC_OR_INTERNAL', objectScopeStart })
    const property = ['id', 'string'].includes(t.type) && next?.value === ':' && ['{', ','].includes(before?.value)
    const method = ['id', 'string'].includes(t.type) && !['async', 'function', 'if', 'for', 'while', 'switch', 'catch', 'return', 'new'].includes(t.value) && next?.value === '(' && (['{', ',', ';'].includes(before?.value) || before?.value === 'async')
    if (property || method) {
      add(t.value, t, property ? 'SOURCE_OBJECT_FIELD_CANDIDATE' : 'SOURCE_OBJECT_METHOD_CANDIDATE', { context, objectScopeStart, roles, visibility: 'PUBLIC_RETURN_OR_INTERNAL_OBJECT_NOT_PROVEN' })
      if (/^tools?$/.test(objectScope?.label ?? '') && !['tool', 'tools'].includes(t.value)) rows.push(candidate('tool', t.value, 'SOURCE_TOOL_TABLE_MEMBER_CANDIDATE', evidence(t), { context, objectScopeStart, runtimeNamespace: 'UNRESOLVED', sideEffect: 'UNRESOLVED' }))
      if (/^hooks?$/.test(objectScope?.label ?? '') && !['hook', 'hooks'].includes(t.value)) rows.push(candidate('hook', t.value, 'SOURCE_HOOK_TABLE_MEMBER_CANDIDATE', evidence(t), { context, objectScopeStart }))
      if (property && DATA_KEYS.has(t.value)) {
        const resolved = expressionAt(i + 2), observation = { field: t.value, ...resolved, context, objectScopeStart, evidence: evidence(t, resolved.end) }
        observations.data.push(observation)
        if (VARIANT_KEYS.has(t.value) || t.value === 'id' && /provider|site|region|team|plan/i.test(context)) {
          observations.variants.push(observation)
          rows.push(candidate('variant', `${context || 'object'}:${t.value}:${resolved.value ?? resolved.symbolic}`, 'SOURCE_VARIANT_FIELD_CANDIDATE', observation.evidence, { observation }))
        }
        if (t.value === 'type' && /auth|methods/i.test(context) && typeof resolved.value === 'string') rows.push(candidate('auth', `method-type:${resolved.value}`, 'SOURCE_AUTH_METHOD_TYPE_CANDIDATE', observation.evidence, { observation }))
      }
    }
    if (t.type === 'id' && ['tool', 'tools'].includes(t.value) && next?.value === '.' && tokens[i + 2]?.type === 'id' && tokens[i + 3]?.value === '=') rows.push(candidate('tool', tokens[i + 2].value, 'SOURCE_TOOL_PROPERTY_ASSIGNMENT_CANDIDATE', evidence(t, tokens[i + 3].end), { context, objectScopeStart, runtimeNamespace: 'UNRESOLVED', sideEffect: 'UNRESOLVED' }))
    if (['string', 'template'].includes(t.type)) {
      const literal = t.value
      if (/^https?:\/\//i.test(literal)) {
        let normalized = null, queryKeys = []
        try { const url = new URL(literal.split('${')[0]); normalized = `${url.origin}${url.pathname}`; queryKeys = sorted([...url.searchParams.keys()]) } catch {}
        const endpoint = { kind: t.type === 'template' ? 'COMPUTED_URL_TEMPLATE' : 'URL_LITERAL', value: normalized, literalSha256: sha256(literal), queryKeys, context, objectScopeStart, evidence: evidence(t), runtimeReachability: 'UNRESOLVED' }
        observations.endpoints.push(endpoint)
      } else if (/^\/[A-Za-z][\w./:{}-]*(?:\?[\w=&-]*)?$/.test(literal) && literal.includes('/', 1)) {
        observations.endpoints.push({ kind: 'PATH_LITERAL_METHOD_AND_ORIGIN_UNRESOLVED', value: literal.split('?')[0], literalSha256: sha256(literal), context, objectScopeStart, evidence: evidence(t), runtimeReachability: 'UNRESOLVED' })
      }
      if (/^(?:tools\/(?:list|call)|resources\/(?:list|read)|notifications\/|initialize$)/.test(literal) || /\/tools\/(?:list|call)$/.test(literal)) rows.push(candidate('mcp', literal, 'SOURCE_PROTOCOL_LITERAL_CANDIDATE', evidence(t), { context, protocolSemantics: 'UNRESOLVED_MCP_OR_PROVIDER_SPECIFIC_GATEWAY' }))
      if (/^(?:embedding|embeddings|rerank|decision|image|video|audio)$/.test(literal) && /kind|modalit|operation/i.test(context)) rows.push(candidate('operation', literal, 'SOURCE_OPERATION_LITERAL_CANDIDATE', evidence(t), { context, operationKind: literal }))
    }
    if (t.type === 'id' && next?.value === '(' && NETWORK_CALLS.test(t.value)) {
      const arg = expressionAt(i + 2, [',', ')']), row = { call: t.value, argument: arg, context, objectScopeStart, evidence: evidence(t, arg.end), method: 'UNRESOLVED', targetAndVariant: 'UNRESOLVED' }
      observations.network.push(row)
    }
    if (t.type === 'id' && next?.value === '(' && DYNAMIC_CALLS.test(t.value)) {
      const arg = expressionAt(i + 2, [',', ')']), row = { call: t.value, argument: arg, context, objectScopeStart, evidence: evidence(t, arg.end) }
      observations.dynamic.push(row)
      if (arg.kind.startsWith('UNRESOLVED') || !['import', 'require'].includes(t.value)) rows.push(candidate('dynamic', `${t.value}:${arg.symbolic ?? arg.value}`, 'SOURCE_DYNAMIC_CALL_CANDIDATE', row.evidence, { observation: row }))
    }
  }
  // Network and endpoint observations stay independent; co-location is not proof
  // that a particular URL or method is used by a particular operation/account.
  return { capabilities: rows, observations }
}

function schemaSummary(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return { sha256: digest(value), type: value.type ?? null, required: value.required ?? [], properties: Object.keys(value.properties ?? {}).sort(compare), additionalProperties: value.additionalProperties ?? 'UNDECLARED',
    fields: Object.fromEntries(Object.entries(value.properties ?? {}).map(([key, field]) => [key, { type: field.type ?? null, enum: field.enum ?? null, minimum: field.minimum ?? null, maximum: field.maximum ?? null, minItems: field.minItems ?? null, maxItems: field.maxItems ?? null }])) }
}

export function jsonCapabilityDeclarations(file, bytes, source) {
  const json = JSON.parse(bytes), rows = []
  const evidence = pointer => ({ ...sourceEvidence(source, file, bytes), pointer })
  if (json && typeof json === 'object' && !Array.isArray(json) && json.models && typeof json.models === 'object') {
    for (const [id, model] of Object.entries(json.models)) {
      if (!model || typeof model !== 'object') { rows.push(candidate('dynamic', `models:${id}`, 'JSON_UNRESOLVED_MODEL_DECLARATION', evidence(`/models/${pointerPart(id)}`), { reason: 'NON_OBJECT_MODEL_RECORD' })); continue }
      const identity = Array.isArray(json.models) ? model.id ?? `UNRESOLVED_MODEL_INDEX:${id}` : id
      const pointer = `/models/${pointerPart(id)}`, details = { modelId: identity, operationKind: typeof model.kind === 'string' ? model.kind : 'UNRESOLVED', endpoint: model.path ?? null, statusEndpoint: model.status ?? null,
        declaredParams: Object.keys(model.params ?? {}).sort(compare), paramsSha256: digest(model.params ?? {}), schema: schemaSummary({ type: 'object', properties: model.params ?? {}, required: Object.entries(model.params ?? {}).filter(([, p]) => p.required === true).map(([key]) => key) }), activation: 'JSON_DECLARATION_RUNTIME_LINKAGE_UNRESOLVED' }
      rows.push(candidate('model', identity, 'JSON_MODEL_DECLARATION', evidence(pointer), details))
      if (['image', 'video', 'audio', 'embedding', 'rerank', 'decision'].includes(model.kind)) rows.push(candidate('operation', identity, 'JSON_OPERATION_DECLARATION', evidence(pointer), details))
      if (model.status) rows.push(candidate('async', `${identity}:status`, 'JSON_STATUS_ENDPOINT_DECLARATION', evidence(`${pointer}/status`), { modelId: identity, operationKind: model.kind, statusEndpoint: model.status, lifecycle: 'UNRESOLVED_ASYNC_OR_SYNC_STATUS_SEMANTICS' }))
    }
  }
  if (json && typeof json === 'object' && !Array.isArray(json) && json.tools && typeof json.tools === 'object') {
    for (const [name, tool] of Object.entries(json.tools)) {
      if (!tool || typeof tool !== 'object') { rows.push(candidate('dynamic', `tools:${name}`, 'JSON_UNRESOLVED_TOOL_DECLARATION', evidence(`/tools/${pointerPart(name)}`), { reason: 'NON_OBJECT_TOOL_RECORD' })); continue }
      const identity = Array.isArray(json.tools) ? tool.name ?? `UNRESOLVED_TOOL_INDEX:${name}` : name
      rows.push(candidate('tool', identity, 'JSON_TOOL_SCHEMA_DECLARATION', evidence(`/tools/${pointerPart(name)}`), { toolName: identity, inputSchema: schemaSummary(tool.input_schema ?? tool.inputSchema ?? tool.parameters), outputSchema: schemaSummary(tool.output_schema ?? tool.outputSchema), runtimeName: 'UNRESOLVED_REGISTERED_NAMESPACE', operationKind: 'UNRESOLVED_UNTIL_SEMANTIC_TOOL_REVIEW', sideEffect: 'UNRESOLVED', activation: 'JSON_DECLARATION_RUNTIME_LINKAGE_UNRESOLVED' }))
    }
  }
  return rows
}

export function requiredCaseCandidates(capability, packageIdentity) {
  const entries = [], add = (kind, applicability = 'CANDIDATE_REQUIRES_SEMANTIC_CONFIRMATION', condition = null) => entries.push({
    caseId: `CASE-${digest({ packageIdentity, capabilityId: capability.capabilityId, kind, condition }).slice(0, 24)}`, capabilityId: capability.capabilityId, sourcePackage: packageIdentity.sourcePackage, version: packageIdentity.version,
    selector: { category: capability.category, name: capability.name, file: capability.evidence.file, pointer: capability.evidence.pointer ?? null, range: capability.evidence.range ?? null },
    kind, oracleRef: `caseTemplates/${kind}`, applicability, condition, needsSemanticReview: true, evidenceRequired: 'REAL_SOURCE_AND_REAL_HOST_OR_UPSTREAM_RESULT_ON_FINAL_CANDIDATE', behavior: 'NOT_RUN',
  })
  switch (capability.category) {
    case 'version': add('DECLARATION_IDENTITY', 'REQUIRED_SOURCE_IDENTITY_CHECK'); break
    case 'dependency': add('DEPENDENCY_PREFLIGHT', 'REQUIRED_DECLARED_DEPENDENCY_REVIEW'); break
    case 'entrypoint': add('REGISTRATION_REVOKE', capability.basis.startsWith('SOURCE_') ? 'CONDITIONAL_UNRESOLVED' : 'CANDIDATE_REQUIRES_SEMANTIC_CONFIRMATION', capability.basis.startsWith('SOURCE_') ? 'Only when this exported binding is actually a registered host contribution; ordinary internal module exports are not registration cases.' : null); break
    case 'provider': add('REGISTRATION_REVOKE'); add('ACCOUNT_VARIANT_ISOLATION'); break
    case 'auth': add('AUTH_SUCCESS_FAILURE_CANCEL'); add('ACCOUNT_VARIANT_ISOLATION'); break
    case 'account': add('ACCOUNT_VARIANT_ISOLATION'); add('CONFIG_WRITE_RESTART', 'CONDITIONAL_UNRESOLVED', 'Only when this account interface actually mutates persistent state.'); break
    case 'refresh': add('REFRESH_ROTATION_CONCURRENCY'); add('ACCOUNT_VARIANT_ISOLATION'); break
    case 'model': add('MODEL_CATALOG_ACCOUNT'); add('READ_FAILURE_CANCEL'); break
    case 'quota': add('QUOTA_UNITS_WINDOWS'); add('READ_FAILURE_CANCEL'); break
    case 'checkin': add('CHECKIN_IDEMPOTENCY_RESTART'); break
    case 'tool': add('TOOL_SCHEMA_ROUNDTRIP'); add('TOOL_SIDE_EFFECT', 'CONDITIONAL_UNRESOLVED', 'Only when this concrete tool is semantically confirmed to mutate remote or local state.'); break
    case 'agent': add('AGENT_CONNECT_TASK'); if (/connect|own|disconnect/i.test(capability.name)) add('AGENT_RESTORE', 'CONDITIONAL_UNRESOLVED', 'Only when this interface actually writes harness configuration.'); break
    case 'hook': case 'middleware': add('HOOK_TRANSFORM_ORDER'); break
    case 'page': case 'action': add('PAGE_RPC_PERMISSION'); break
    case 'operation': add('OPERATION_SEMANTICS'); if (capability.operationKind === 'decision' || /^(?:decision|decides?|choice|score|boolean)$/i.test(capability.name)) add('DECISION_PROBABILITY_PARTIAL_REFUSAL'); if (['image', 'video', 'audio'].includes(capability.operationKind)) add('MEDIA_RESOURCE_DECODE'); break
    case 'async': add('ASYNC_JOB_ACCOUNT_TERMINAL', 'CONDITIONAL_UNRESOLVED', 'Only when source tracing confirms this exact value denotes an asynchronous job/resource lifecycle.'); break
    case 'mcp': add('MCP_CLIENT_PROTOCOL'); break
    case 'config': add('CONFIG_OPTION_EFFECT'); if (/^(?:saveConfig|configVersion|migrate|migration|migrateConfig)$/.test(capability.name)) add(/migrat/i.test(capability.name) ? 'MIGRATION_EXPLICIT' : 'CONFIG_WRITE_RESTART', 'CONDITIONAL_UNRESOLVED', 'Confirm this exact interface writes/migrates authoritative persisted state.'); break
    case 'variant': add('VARIANT_DISTINCTNESS'); break
    case 'endpoint': case 'network': add('ENDPOINT_DTO_NETWORK'); break
    case 'dynamic': add('DYNAMIC_ENUMERATION'); break
  }
  return entries
}

export function inspectCapabilityPackage({ manifest, files, source, mapping = null }) {
  requireValue(manifest?.name && EXACT.test(manifest.version ?? '') && files instanceof Map && files.size > 0, 'CAPABILITY_PACKAGE_IDENTITY_INVALID')
  for (const file of files.keys()) requireValue(file && !file.startsWith('/') && !file.includes('\\') && !file.split('/').some(p => !p || p === '.' || p === '..'), 'CAPABILITY_UNSAFE_MEMBER')
  const declared = manifestCapabilities(manifest, files, source), capabilities = [...declared.capabilities], observations = { exports: [], data: [], variants: [], endpoints: [], network: [], dynamic: [], unsupported: [] }, fileEvidence = [], upstreamTests = []
  for (const [file, bytes] of [...files].sort(([a], [b]) => compare(a, b))) {
    const context = TEST.test(file) ? 'TEST_FIXTURE_OR_EXAMPLE_NOT_RUNTIME_PROOF' : CODE.test(file) ? 'SOURCE_CANDIDATE' : /\.json$/.test(file) ? 'DATA_OR_DECLARATION' : 'ASSET_OR_DOCUMENT'
    fileEvidence.push({ path: file, bytes: bytes.length, sha256: sha256(bytes), context })
    if (TEST.test(file)) { upstreamTests.push({ file, bytes: bytes.length, sha256: sha256(bytes), behavior: 'NOT_EXECUTED_NOT_ACCEPTANCE' }); continue }
    if (CODE.test(file)) {
      const result = scanCapabilitySource(file, bytes, source, declared.entrypoints.filter(row => row.file === file).map(row => row.kind))
      capabilities.push(...result.capabilities)
      for (const key of Object.keys(observations)) observations[key].push(...result.observations[key])
    } else if (file !== 'package.json' && /\.json$/i.test(file) && !/(?:^|\/)(?:package-lock|npm-shrinkwrap|tsconfig[^/]*)\.json$/.test(file)) {
      try { capabilities.push(...jsonCapabilityDeclarations(file, bytes, source)) }
      catch (error) { observations.unsupported.push({ reason: `JSON_DECLARATION_NOT_PARSED:${error.message}`, evidence: sourceEvidence(source, file, bytes) }) }
    } else if (/\.(?:html?|vue|svelte|py|go|rs|sh|ps1|wasm|node|exe)$/i.test(file)) observations.unsupported.push({ reason: 'INLINE_PAGE_OTHER_LANGUAGE_OR_OPAQUE_INTERFACE_REQUIRES_SEMANTIC_TRACE', evidence: sourceEvidence(source, file, bytes) })
  }
  for (const endpoint of observations.endpoints) capabilities.push(candidate('endpoint', endpoint.value ?? `dynamic-url:${endpoint.literalSha256}`, 'SOURCE_ENDPOINT_LITERAL_CANDIDATE', endpoint.evidence, { observation: endpoint }))
  for (const network of observations.network) capabilities.push(candidate('network', `${network.call}:${network.argument.value ?? network.argument.symbolic}`, 'SOURCE_NETWORK_CALL_CANDIDATE', network.evidence, { observation: network }))
  const identity = { sourcePackage: manifest.name, version: manifest.version }, byId = new Map(capabilities.map(row => [row.capabilityId, row])), unique = [...byId.values()]
  const requiredCases = unique.flatMap(row => requiredCaseCandidates(row, identity))
  const families = FAMILIES.map(category => {
    const matches = unique.filter(row => row.category === category)
    const observationCount = category === 'data' ? observations.data.length : 0
    return { category, status: matches.length || observationCount ? 'POSITIVE_DECLARATIONS_OR_CANDIDATES_REQUIRE_REVIEW' : 'UNRESOLVED_NOT_OBSERVED_NOT_PROVEN_ABSENT', capabilityIds: matches.map(row => row.capabilityId), observationCount,
      question: matches.length || observationCount ? `Review each ${category} item against its exact source entry and branches.` : `Trace all entrypoints/imports/dynamic/host-injected contributions to determine whether ${category} is supported; absence of a lexical match is not N/A.` }
  })
  return { ...identity, packageId: mapping?.targetPackageId ?? null, taskId: mapping?.taskId ?? null, source, mappingRequirement: mapping ? { kind: mapping.kind, providerIds: mapping.providerIds ?? [], evidenceClass: 'FROZEN_TARGET_REQUIREMENT_NOT_SOURCE_BEHAVIOR_PROOF' } : null,
    manifestSha256: sha256(files.get('package.json')), files: fileEvidence, fileInventoryDigest: digest(fileEvidence), entrypoints: declared.entrypoints,
    capabilities: unique, observations, requiredCases, families, upstreamTests,
    reviewQueue: unique.map(row => ({ capabilityId: row.capabilityId, category: row.category, name: row.name, file: row.evidence.file, pointer: row.evidence.pointer ?? null, range: row.evidence.range ?? null, question: row.semanticQuestion })),
    contractFreeze: 'PROPOSED_NEEDS_SEMANTIC_REVIEW', sourceCoverage: 'LEXICAL_AND_JSON_DECLARATIONS_NOT_PROVEN_EXHAUSTIVE', behavior: 'NOT_RUN', acceptance: 'NOT_RUN' }
}

// Keep the exact source chain once, then intern repeated locations. All ranges,
// hashes and archive/member paths are retained; this is a lossless representation
// of the evidence objects, not a scope or candidate-count reduction.
export function compactCapabilityEvidence(packages) {
  const sourceTable = {}, evidenceTable = {}
  const compacted = packages.map(pkg => {
    const sourceRef = `SRC-${digest(pkg.source)}`; sourceTable[sourceRef] = pkg.source
    function walk(value) {
      if (Array.isArray(value)) return value.map(walk)
      if (!value || typeof value !== 'object') return value
      if (value.memberSha256 && value.file && value.archive && value.range) {
        const row = { sourceRef, member: value.member, file: value.file, memberSha256: value.memberSha256, memberBytes: value.memberBytes, range: value.range, ...(value.pointer !== undefined ? { pointer: value.pointer } : {}) }
        const evidenceRef = `EV-${digest(row)}`; evidenceTable[evidenceRef] = row
        return { evidenceRef }
      }
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item)]))
    }
    const result = walk(pkg); result.source = { sourceRef }; return result
  })
  return { packages: compacted, sourceTable, evidenceTable }
}

function normativeRequirements(pkg, input, hostRoot) {
  const requirements = {
    C021: [['mcp', 'MiniMax native search and media MCP tools', null], ['operation', 'MiniMax image/video/media operations', 'image']],
    C036: [['operation', 'OpenAI Decisions choice/score/boolean and partial refusal', 'decision']],
    C037: [['operation', 'Magnific every declared image/video model and endpoint', 'video']],
    X038: [['mcp', 'ComfyUI real MCP client workflow/model resources/image results', null]],
  }[pkg.taskId] ?? []
  if (!requirements.length) return pkg
  const relative = '工程控制/OFM-MARKET-01/NATIVE_OPERATIONS.md', bytes = fs.readFileSync(inside(hostRoot, relative)), text = bytes.toString('utf8')
  const start = text.indexOf(`| ${pkg.taskId} `)
  requireValue(start >= 0, 'CAPABILITY_NORMATIVE_TASK_REQUIREMENT_MISSING')
  const end = text.indexOf('\n', start), requirementEvidence = { root: 'host', path: relative, sha256: sha256(bytes), range: { start, end: end < 0 ? text.length : end, unit: 'UTF16_CODE_UNITS' } }
  const sourceAnchor = sourceEvidence(input.source, 'package.json', input.files.get('package.json'))
  for (const [category, name, operationKind] of requirements) {
    const row = { ...candidate(category, name, 'NORMATIVE_REQUIREMENT_NOT_SOURCE_CAPABILITY_PROOF', sourceAnchor, { operationKind, requirementEvidence, actualSourceLinkage: 'UNRESOLVED_TRACE_REQUIRED' }), declarationStatus: 'FROZEN_REQUIREMENT_REQUIRES_SOURCE_TRACE' }
    pkg.capabilities.push(row); pkg.requiredCases.push(...requiredCaseCandidates(row, { sourcePackage: pkg.sourcePackage, version: pkg.version })); pkg.reviewQueue.push({ capabilityId: row.capabilityId, category, name, file: 'package.json', pointer: null, range: row.evidence.range, question: `${row.semanticQuestion} Requirement is normative; trace actual source/entry/protocol without claiming its existence was proven.` })
    const family = pkg.families.find(f => f.category === category)
    family.capabilityIds.push(row.capabilityId); family.status = 'NORMATIVE_REQUIREMENT_AND_SOURCE_TRACE_REVIEW_REQUIRED'
  }
  return pkg
}

function evidenceFile(root, relative, owner) {
  const bytes = fs.readFileSync(inside(root, relative))
  return { root: owner, path: relative, bytes: bytes.length, sha256: sha256(bytes) }
}

function admittedSourceInputs(hostRoot, extensionsRoot, plan) {
  const proof = verifySourceArchives(hostRoot, extensionsRoot, plan)
  requireValue(proof.packages.length > 0 && proof.unresolved === 0, 'CAPABILITY_SOURCE_BYTES_NOT_ALL_VERIFIED')
  const community = readJson(inside(extensionsRoot, `${CATALOG}/community-source.lock.json`)), external = readJson(inside(extensionsRoot, `${CATALOG}/external-source.lock.json`))
  const shared = tarMembers(fs.readFileSync(inside(hostRoot, community.reference.researchArchive)))
  return proof.packages.map(row => {
    const target = plan.maps['registry-map.json'].find(r => r.decision === 'IMPLEMENT' && r.sourcePackage === row.sourcePackage && r.taskId === row.taskId)
    requireValue(target, 'CAPABILITY_SOURCE_MAPPING_MISSING')
    const c = community.packages.find(r => r.sourcePackage === row.sourcePackage && r.taskId === row.taskId)
    let members, prefix, source
    if (c) {
      members = shared; prefix = `plugins-${c.source.commit}/${c.source.directory}`; verifyFileInventory(members, prefix, c.files)
      source = { sourceType: 'pinned-community-git-directory', commit: c.source.commit, repository: c.source.repository, archive: { root: 'host', path: community.reference.researchArchive, sha256: community.reference.sha256, bytes: community.reference.bytes }, memberPrefix: prefix, treeSha256: c.source.sourceTreeSha256 }
    } else {
      const e = external.packages.find(r => r.sourcePackage === row.sourcePackage && r.taskId === row.taskId)
      const bytes = fs.readFileSync(inside(hostRoot, e.researchArchive)); verifyNpmIntegrity(bytes, e.npmIntegrity); members = tarMembers(bytes); prefix = 'package/'
      verifyFileInventory(members, '', e.files)
      source = { sourceType: 'verified-npm-archive', version: e.version, integrity: e.npmIntegrity, gitHeadClaim: e.gitHead ?? null, archive: { root: 'host', path: e.researchArchive, sha256: sha256(bytes), bytes: bytes.length }, memberPrefix: prefix, treeSha256: e.sourceTreeSha256 }
    }
    const files = new Map([...members].filter(([name]) => name.startsWith(prefix)).map(([name, bytes]) => [name.slice(prefix.length), bytes]))
    return { manifest: JSON.parse(files.get('package.json')), files, source, mapping: target }
  })
}

export function verifyCapabilityReport(stored, actual) {
  requireValue(actual?.schemaVersion === 1 && actual.packages?.length > 0 && actual.discovery?.length > 0 && actual.native?.length > 0 && actual.latestDifferences?.snapshots?.length > 0, 'CAPABILITY_AUDIT_EMPTY_DOMAIN')
  requireValue(actual.packages.every(row => row.requiredCases?.length > 0 && row.behavior === 'NOT_RUN' && row.capabilities.every(c => c.needsSemanticReview === true && c.behavior === 'NOT_RUN')), 'CAPABILITY_AUDIT_INVALID_COVERAGE_OR_BEHAVIOR')
  requireValue(actual.counts.packages === actual.packages.length && actual.counts.discovery === actual.discovery.length && actual.counts.native === actual.native.length && actual.acceptance === 'NOT_RUN', 'CAPABILITY_AUDIT_COUNT_OR_ACCEPTANCE_MISMATCH')
  requireValue(canonical(stored) === canonical(actual), 'CAPABILITY_AUDIT_RECOMPUTATION_MISMATCH')
  return { status: 'SOURCE_DECLARATIONS_AND_CASE_CANDIDATES_RECOMPUTED', canonicalSha256: digest(actual), acceptance: 'NOT_RUN' }
}

function latestDifferences(hostRoot, extensionsRoot, plan) {
  const pointerRelative = `${CATALOG}/source-captures/latest.json`, pointer = readJson(inside(extensionsRoot, pointerRelative))
  requireValue(/^scan-[\w.-]+\.json$/.test(pointer.file ?? ''), 'CAPABILITY_UNSAFE_LATEST_SCAN_PATH')
  const relative = `${CATALOG}/source-captures/${pointer.file}`, bytes = fs.readFileSync(inside(extensionsRoot, relative))
  requireValue(sha256(bytes) === pointer.sha256, 'CAPABILITY_LATEST_SCAN_HASH_MISMATCH')
  const scan = JSON.parse(bytes), snapshots = []
  for (const row of scan.results) {
    if (row.status !== 'CAPTURED') { snapshots.push({ kind: row.kind, status: 'UNRESOLVED_CAPTURE_MISSING', reason: row.reason }); continue }
    requireValue(/^[a-z-]+-[a-f0-9]{64}\.json\.gz$/.test(row.file ?? ''), 'CAPABILITY_UNSAFE_SNAPSHOT_PATH')
    const archive = fs.readFileSync(inside(extensionsRoot, `${CATALOG}/source-captures/${row.file}`))
    requireValue(sha256(archive) === row.storedSha256 && archive.length === row.storedBytes, 'CAPABILITY_SNAPSHOT_STORED_BYTES_MISMATCH')
    const decoded = gunzipSync(archive, { maxOutputLength: 64 * 1024 * 1024 })
    requireValue(sha256(decoded) === row.sha256 && decoded.length === row.bytes, 'CAPABILITY_SNAPSHOT_DECODED_BYTES_MISMATCH')
    const data = JSON.parse(decoded), diff = ['registry', 'discovery', 'partners', 'models', 'stats'].includes(row.kind) ? compareSnapshotWithPlan(plan, row.kind, data) : null
    snapshots.push({ kind: row.kind, evidence: evidenceFile(extensionsRoot, `${CATALOG}/source-captures/${row.file}`, 'extensions'), decodedSha256: sha256(decoded), difference: diff, status: diff && ['added', 'removed', 'changed'].some(key => diff[key].length) ? 'REQUIRES_SEMANTIC_DELTA_REVIEW' : 'CAPTURE_RECOMPUTED_NOT_BEHAVIOR_PROOF', acceptance: 'NOT_RUN' })
  }
  const revisionRelative = `${CATALOG}/source-revision-review.json`, declared = readJson(inside(extensionsRoot, revisionRelative)), maps = []
  requireValue(declared.scopeDigest === digest(plan.maps) && declared.baseline.commit === plan.maps['summary.json'].pluginsCommit && declared.current.commit === scan.commit, 'CAPABILITY_REVISION_BASELINE_OR_LATEST_MISMATCH')
  for (const ref of [declared.baseline, declared.current]) {
    const archive = fs.readFileSync(inside(hostRoot, ref.researchArchive))
    requireValue(sha256(archive) === ref.sha256 && archive.length === ref.bytes && /^[a-f0-9]{40}$/.test(ref.commit), 'CAPABILITY_REVISION_ARCHIVE_MISMATCH')
    const members = tarMembers(archive), root = `plugins-${ref.commit}/`
    requireValue([...members.keys()].every(name => name.startsWith(root)), 'CAPABILITY_REVISION_ROOT_MISMATCH')
    const packages = new Map()
    for (const [name, body] of members) if (/^[^/]+\/packages\/[^/]+\/package\.json$/.test(name)) {
      const manifest = JSON.parse(body); requireValue(!packages.has(manifest.name), 'CAPABILITY_DUPLICATE_REVISION_PACKAGE')
      packages.set(manifest.name, { version: manifest.version, files: fileInventory(members, name.slice(0, -12)) })
    }
    maps.push(packages)
  }
  const sourceRevisions = plan.maps['registry-map.json'].filter(row => row.decision === 'IMPLEMENT').map(row => {
    const before = maps[0].get(row.sourcePackage), after = maps[1].get(row.sourcePackage), changes = compareSourceFiles(before?.files ?? [], after?.files ?? [])
    return { sourcePackage: row.sourcePackage, packageId: row.targetPackageId, taskId: row.taskId, baselineVersion: before?.version ?? null, currentVersion: after?.version ?? null,
      changes, status: !before ? 'EXTERNAL_NOT_IN_COMMUNITY_REVISION_DOMAIN' : !after ? 'REMOVED_REQUIRES_REVIEW' : Object.values(changes).some(a => a.length) ? 'SOURCE_CHANGED_CAPABILITY_REVIEW_REQUIRED' : 'IDENTICAL_SOURCE_BYTES_NOT_BEHAVIOR_PROOF', behavior: 'NOT_RUN' }
  })
  return { scanEvidence: evidenceFile(extensionsRoot, relative, 'extensions'), pointerEvidence: evidenceFile(extensionsRoot, pointerRelative, 'extensions'), commit: scan.commit, discoveryCommit: scan.discoveryCommit, snapshots,
    revisionEvidence: evidenceFile(extensionsRoot, revisionRelative, 'extensions'), revisionArchives: [declared.baseline, declared.current], sourceRevisions, status: 'INDEPENDENT_DELTA_DOMAIN_NOT_MERGED_INTO_FROZEN137', acceptance: 'NOT_RUN' }
}

export function auditCapabilities(hostRoot, extensionsRoot) {
  const plan = loadPlan(hostRoot), referenceCaptures = verifyReferences(plan)
  const inputs = admittedSourceInputs(hostRoot, extensionsRoot, plan), packages = inputs.map(input => normativeRequirements(inspectCapabilityPackage(input), input, hostRoot))
  const discoveryInputs = loadDiscoveryInputs(hostRoot, extensionsRoot), analysis = analyzeDiscovery(discoveryInputs)
  const discovery = analysis.records.map(row => ({ recordId: row.recordId, sourceIdentity: row.sourceIdentity, sourcePackage: row.package, version: row.versionHint,
    classification: row.classification, sourceIdentityStatus: row.sourceIdentityStatus, contributions: row.contributions, evidence: row.manifestEvidence, unresolved: row.unresolved,
    capabilityFreeze: 'UNRESOLVED_DECLARATIONS_REQUIRE_SOURCE_AND_SEMANTIC_REVIEW', behavior: 'NOT_RUN', acceptance: 'NOT_RUN' }))
  const native = ['builtin-20.json', 'native-accounts.json', 'native-presets.json', 'partners-map.json'].flatMap(map => {
    const rows = Array.isArray(plan.maps[map]) ? plan.maps[map] : plan.maps[map].packages
    requireValue(Array.isArray(rows) && rows.length > 0, `CAPABILITY_NATIVE_DOMAIN_INVALID:${map}`)
    return rows.map((identity, index) => ({ domain: map, index, identity,
      capabilityFreeze: 'UNRESOLVED_NATIVE_SOURCE_TO_OPERATION_CONTRACT_REQUIRED', requiredDimensions: ['provider', 'region', 'plan', 'auth', 'account', 'operationKind', 'model', 'endpoint', 'hostGateway', 'osArch', 'dependency'], behavior: 'NOT_RUN', acceptance: 'NOT_RUN' }))
  })
  const delta = latestDifferences(hostRoot, extensionsRoot, plan)
  const all = packages.flatMap(row => row.capabilities), cases = packages.flatMap(row => row.requiredCases)
  const inputEvidence = [...['capability-audit.mjs', 'source-audit.mjs', 'community-source.mjs', 'discovery.mjs', 'inventory.mjs', 'snapshot-diff.mjs', 'common.mjs', 'policy.mjs'].map(name => evidenceFile(hostRoot, `contracts/ofm-native/${name}`, 'host')),
    ...['tasks/F00.md', 'NATIVE_OPERATIONS.md', 'CHANNEL_MATRIX.md', 'FEATURE_MATRIX.md'].map(name => evidenceFile(hostRoot, `工程控制/OFM-MARKET-01/${name}`, 'host')),
    ...['sources.lock.json', 'community-source.lock.json', 'external-source.lock.json', 'package-metadata.lock.json', 'discovery-metadata.lock.json'].map(name => evidenceFile(extensionsRoot, `${CATALOG}/${name}`, 'extensions')),
    ...discoveryInputs.inputEvidence]
  const sdk = readJson(inside(extensionsRoot, 'sdk/sdk.lock.json'))
  requireValue(sdk.artifactDigest === '794fdeda3190d3a61f801585d835956bfc75cf9cfdfb1e6c0d049d10ed64a246', 'CAPABILITY_SDK_BASELINE_CHANGED')
  inputEvidence.push(evidenceFile(extensionsRoot, 'sdk/sdk.lock.json', 'extensions'))
  const compacted = compactCapabilityEvidence(packages)
  return { schemaVersion: 1, controlPack: 'OFM-MARKET-01', scopeDigest: digest(plan.maps), sdkArtifactDigest: sdk.artifactDigest, purpose: 'Proposed source-bound capability contracts and required-case candidates; no upstream execution, no semantic/behavior/coverage acceptance', inputEvidence, referenceCaptures,
    proofContract: { positiveEvidence: 'Manifest/JSON declarations and exact source lexical observations are distinguished and retained independently.', negativeEvidence: 'No observation is UNKNOWN, never absence/N/A.', exhaustiveStaticCoverage: 'UNRESOLVED', requiredCases: 'Evidence-specific candidates; applicability and oracle require semantic review; unknown is retained.',
      variants: 'Auth, data, variants, endpoint, network and dynamic evidence remain independent; no brand/package/provider-count merging.', readOnlyInterfaces: 'No unconditional migration requirement; persistent/mutating interfaces get conditional write/restart or explicit migration cases.', evidenceEncoding: 'Each evidenceRef resolves in evidenceTable, then sourceRef resolves in sourceTable to the exact verified archive. Member path/hash and UTF16 range or JSON pointer are preserved.', realBehavior: 'NOT_RUN', scope: 'Frozen137 plus native100, discovery618 and latest differences are separate required domains, never a final scope ceiling.' },
    caseTemplates: CASE_TEMPLATES, counts: { packages: packages.length, sourceFiles: packages.reduce((s, r) => s + r.files.length, 0), capabilities: all.length, categories: countBy(all, row => row.category), requiredCases: cases.length,
      caseKinds: countBy(cases, row => row.kind), discovery: discovery.length, native: native.length, sourceDeltaPackages: delta.sourceRevisions.filter(row => row.status === 'SOURCE_CHANGED_CAPABILITY_REVIEW_REQUIRED').length,
      semanticContractsFrozen: 0, behaviorVerified: 0 }, packages: compacted.packages, sourceTable: compacted.sourceTable, evidenceTable: compacted.evidenceTable, discovery, native, latestDifferences: delta,
    acceptance: 'NOT_RUN' }
}

function main() {
  const hostRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
  let extensionsRoot = path.resolve(hostRoot, '../ofm-extensions'), verify = false
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === '--extensions-root' && process.argv[i + 1]) extensionsRoot = path.resolve(process.argv[++i])
    else if (process.argv[i] === '--verify-report') verify = true
    else throw new Error('usage: capability-audit.mjs [--extensions-root PATH] [--verify-report]')
  }
  const report = auditCapabilities(hostRoot, extensionsRoot), output = inside(extensionsRoot, `${CATALOG}/capability-audit.json`)
  const verification = verify ? verifyCapabilityReport(readJson(output), report) : null
  if (!verify) writeJson(output, report)
  console.log(JSON.stringify({ output, sha256: sha256(fs.readFileSync(output)), counts: report.counts, verification, acceptance: report.acceptance }, null, 2))
  // A reproducible candidate inventory does not close F00's capability freeze.
  process.exitCode = report.counts.semanticContractsFrozen === report.counts.packages && report.counts.behaviorVerified === report.counts.packages ? 0 : 1
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main() } catch (error) { console.error(JSON.stringify({ status: 'ERROR', reason: error.message })); process.exitCode = 1 }
}
