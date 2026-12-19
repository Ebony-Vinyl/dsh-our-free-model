/**
 * What the model picker is allowed to advertise.
 *
 * Issue #3: a model the gateway names in `/inference/v1/models` but refuses to route
 * at all still appeared in the picker, so picking it spent a turn on a
 * guaranteed failure. The probe already knew — the settings page said 暂不可用 —
 * but `computeMembership` only ever separated the region-gated ones and left
 * every other verdict on the main route.
 *
 * These checks mount the real Host half against a gateway stand-in that hands
 * out one scripted verdict per model, and read the picker's own three surfaces:
 * `listModels`, the model-discovery callback, and the settings summary.
 *
 * Run: node scripts/picker-test.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter, getEventListeners } from 'node:events'
import { chatFrames, callRoute, FakeRequest, fakeContext, freePort, stubUpstream, until } from './lib/fake-kernel.mjs'

let failures = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` — got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`}`)
}

const LISTING = [
  'mimo-v2.6-flash-free', 'space-bunny-free', 'deepseek-v4-flash-free',
  'jev-1.13-free', 'ling-3.0-flash-fin-free', 'nemotron-3-ultra-free',
  'nemotron-3.5-lightning-free', 'muse-spark-1.3-contributor-free',
]

/** One answer per model, standing in for what the lane really does. */
let holdProbe = null
function verdict(id) {
  if (holdProbe !== null && id === holdProbe.model) return { wait: holdProbe.promise, body: chatFrames() }
  if (id === 'deepseek-v4-flash-free') {
    return { status: 400, body: JSON.stringify({ error: { type: 'ModelError', message: 'Model is unavailable.' } }) }
  }
  // Named by the listing, no route for it at all: the message says the id, and
  // so does the status.
  if (id === 'jev-1.13-free') return { status: 404, body: JSON.stringify({ error: { message: 'No such model: jev-1.13-free' } }) }
  // The gateway's own trouble, which is not a fact about the model.
  if (id === 'ling-3.0-flash-fin-free') return { status: 500, body: JSON.stringify({ error: { message: 'Internal server error' } }) }
  if (id === 'nemotron-3-ultra-free') {
    return { status: 429, body: JSON.stringify({ error: { type: 'FreeUsageLimitError', message: 'Free usage limit reached' } }) }
  }
  if (id === 'muse-spark-1.3-contributor-free') {
    return { status: 403, body: JSON.stringify({ error: { type: 'RegionError', message: 'This model is not available in your country.' } }) }
  }
  if (id === 'nemotron-3.5-lightning-free') return { socket: true } // no answer at all: the probe learns nothing
  // Held by the test itself, so the "in the catalog, not yet probed" state can be
  // read as long as the test likes rather than racing a clock.
  if (id === 'union-alpha') return { wait: gate.promise, body: chatFrames() }
  return { body: chatFrames() }
}

const stub = await stubUpstream({ listing: LISTING, answer: verdict })
process.env.OUR_FREE_MODEL_BASE = stub.base
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-picker-'))
process.env.DSH_HOME = scratch
// Named before the plugin boots, and taken from the ephemeral range: a literal
// here is a bet that no other suite on the machine wants the same port.
const forwardPort = await freePort()

const { apply, inject } = await import('../index.js')
const routes = []
// `connection` is deliberately absent at load: the real browser half publishes it
// after plugins start, and the fence has to notice. With it mounted from the
// beginning the fake's always-admit `admit` answered every request, which made
// "the fence ran" and "the fence was skipped" print the same thing.
const ctx = fakeContext({ inject, mounted: ['llm', 'webServer', 'timer', 'attachments'], onRegister: route => routes.push(route) })
apply(ctx, {})

const { ROUTE_MAIN, ROUTE_REGION } = await import('../src/adapter.js')
const adapter = ctx.__captured.adapters[0]?.adapter
if (adapter === undefined) {
  console.log('FAIL the plugin never registered an adapter\n' + ctx.__logs.join('\n'))
  process.exit(1)
}

/** The prefix handler the plugin mounted on the fake web server. */
const api = () => routes.find(route => route.kind === 'prefix')?.handler
await until(() => api() !== undefined, { what: 'the settings API route' })

// Automatic probing is disabled by owner policy. This suite is about picker
// reads, so it waits for the listing, then drives the one probe round it needs
// through the manual endpoint.
await callRoute(api(), 'POST', '/api/our-free-model/refresh')
check('startup and a listing refresh spend no probe requests', stub.requests.length, 0)
await callRoute(api(), 'POST', '/api/our-free-model/reprobe')
check('a bare reprobe spends exactly one request - the roster head, never a round', stub.requests.length, 1)

const ids = models => models.map(model => model.id)
const advertised = async route => ids(await adapter.listModels(route))

// 2.8.1 semantics: a reprobe is one model, one request. The verdicts the checks
// below read are driven the way a user drives them - one named model at a time
// through the same manual endpoint.
const probe = async id => callRoute(api(), 'POST', '/api/our-free-model/reprobe', { model: id })
for (const id of LISTING.slice(1)) await probe(id)
const probeStore = () => JSON.parse(fs.readFileSync(path.join(scratch, 'our-free-model', 'availability.json'), 'utf8'))
check('every named probe left its verdict', Object.keys(probeStore().results ?? {}).length, LISTING.length)

check('a refused model leaves the picker', (await advertised(ROUTE_MAIN)).includes('deepseek-v4-flash-free'), false)
check('and so does one the listing names but no route answers for', (await advertised(ROUTE_MAIN)).includes('jev-1.13-free'), false)
check('a working model stays', (await advertised(ROUTE_MAIN)).includes('mimo-v2.6-flash-free'), true)
check('the gateway having trouble is not a verdict about the model',
  (await advertised(ROUTE_MAIN)).includes('ling-3.0-flash-fin-free'), true)
check('a quota refusal keeps its model: the next window may answer', (await advertised(ROUTE_MAIN)).includes('nemotron-3-ultra-free'), true)
check('a probe that got no answer keeps its model: that is not a verdict',
  (await advertised(ROUTE_MAIN)).includes('nemotron-3.5-lightning-free'), true)
check('region-gated models move to their own route', await advertised(ROUTE_REGION), ['muse-spark-1.3-contributor-free'])

// A catalog entry with no verdict at all is the ordinary state of a fresh install
// (no probe history until the boot round lands) and of a model the listing just
// added. It has to read as "not knowing", which is not the same as "refused" —
// and reading it as a verdict used to throw on the spot.
const verdicts = JSON.parse(fs.readFileSync(path.join(scratch, 'our-free-model', 'availability.json'), 'utf8')).results
check('the probe did leave a verdict for every model it saw', Object.keys(verdicts).length, LISTING.length)

// Grow the roster while a refresh round is in flight: `union-alpha` enters the
// catalog with the listing response, and its probe answer is held by the gate
// below until the test is done looking. This is the state of every fresh install
// before the first round lands, and of every model upstream has just added — and
// reading it used to throw `Cannot read properties of undefined (reading state)`
// out of `computeMembership`, which took the picker down with it.
const gate = Promise.withResolvers()
stub.api.setListing([...LISTING, 'union-alpha'])
const round = ctx.__captured.discovery()
let midRoundError = null
let midRoundModels = null
await until(async () => {
  try {
    const models = await adapter.listModels(ROUTE_MAIN)
    if (!models.some(model => model.id === 'union-alpha')) return false
    midRoundModels = models
    return true
  } catch (error) {
    if (midRoundError === null) midRoundError = error
    throw error
  }
}, { what: 'the newly listed model to be advertised while its probe is still held', timeoutMs: 5000 }).catch(() => {})
check('no read throws while a verdict is missing', midRoundError?.message ?? 'none', 'none')
check('and the new model is advertised in that window', midRoundModels !== null, true)
check('and the picker keeps the models that do have verdicts', (await advertised(ROUTE_MAIN)).includes('mimo-v2.6-flash-free'), true)
const midRoundRow = (await callRoute(api(), 'GET', '/api/our-free-model/summary')).json.catalog
  .find(row => row.id === 'union-alpha')
check('the settings page says it has not been probed', midRoundRow?.availability, 'unknown')
check('rather than a verdict it does not have', midRoundRow?.detail ?? '', '')
gate.resolve()
await round
// Discovery refreshed the listing only; probe the new row explicitly.
await probe('union-alpha')
check('once the round lands it carries a verdict',
  (await callRoute(api(), 'GET', '/api/our-free-model/summary')).json.catalog
    .find(row => row.id === 'union-alpha')?.availability, 'available')
stub.api.setListing(LISTING)

const discovered = ids(await ctx.__captured.discovery())
check('model discovery offers what the picker advertises, nothing more',
  discovered.sort(), [...await advertised(ROUTE_MAIN), ...await advertised(ROUTE_REGION)].sort())

const summary = await callRoute(api(), 'GET', '/api/our-free-model/summary')
const rowOf = id => summary.json.catalog.find(row => row.id === id)
check('the roster still lists the hidden model, with its verdict', [rowOf('jev-1.13-free').route, rowOf('jev-1.13-free').availability], [null, 'unavailable'])
check('the refusal is on record for the user to read', /No such model/.test(rowOf('jev-1.13-free').detail), true)
check('and the picker positions of the working models are named', rowOf('mimo-v2.6-flash-free').route, ROUTE_MAIN)
check('a reasoning model carries the rung ladder it will really send',
  rowOf('mimo-v2.6-flash-free').budgets.map(row => `${row.id}:${row.tokens}`), ['light:4096', 'balanced:16384', 'deep:32768'])
check('a model with no effort menu carries no ladder to mislead with', rowOf('jev-1.13-free').budgets, undefined)

// The effort menu the composer shows has to print the same number, or it is the
// issue-#2 mismatch wearing a different hat.
const menu = async id => (await adapter.resolveModel(ROUTE_MAIN, id))?.reasoning?.efforts ?? []
const mimoMenu = await menu('mimo-v2.6-flash-free')
check('the thinking-always-on menu states the doubled ceiling it will send',
  mimoMenu.map(row => row.description.match(/^(\d+) K/)?.[1]), ['4', '16', '32'])
check('and says out loud that thinking cannot be switched off here',
  mimoMenu.every(row => /cannot be switched off/.test(row.description)), true)
const museMenu = await menu('muse-spark-1.3-contributor-free')
check('a model that can think nothing at all keeps the published rungs',
  museMenu.map(row => row.description.match(/^(\d+) K/)?.[1]), ['2', '8', '32'])
check('without the always-thinking clause', museMenu.every(row => !/cannot be switched off/.test(row.description)), true)

// Hiding a model is about *selection*, not about breaking a session that already
// picked it: the composer still resolves it, and a turn still reaches the gateway
// and fails (or succeeds) on the upstream's own answer rather than on the plugin
// pretending the id is unknown.
const hidden = await adapter.resolveModel(ROUTE_MAIN, 'deepseek-v4-flash-free')
check('a hidden model still resolves its real capacities for the session using it', [hidden?.id, hidden?.context?.contextWindow], ['deepseek-v4-flash-free', 128000])
check('and its effort menu is intact', hidden?.reasoning?.efforts?.map(row => row.id), ['light', 'balanced', 'deep'])
const hiddenTurn = []
for await (const chunk of adapter.stream({
  provider: ROUTE_MAIN, model: 'deepseek-v4-flash-free', sessionId: 'picker:hidden',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
})) hiddenTurn.push(chunk)
const hiddenFinish = hiddenTurn.find(chunk => chunk.type === 'finish')?.reason
check('a turn on it fails as an upstream error, not as an unresolvable model', hiddenFinish?.kind, 'error')
check('with the gateway message attached', /unavailable/i.test(hiddenFinish?.failure?.message ?? ''), true)

// Turning the region group off hides those models rather than listing them as broken.
await callRoute(api(), 'POST', '/api/our-free-model/settings', { exposeRegionModels: false })
check('withhold-region hides them from the region route', await advertised(ROUTE_REGION), [])
check('and from the main route too', (await advertised(ROUTE_MAIN)).includes('muse-spark-1.3-contributor-free'), false)
await callRoute(api(), 'POST', '/api/our-free-model/settings', { exposeRegionModels: true })

// The round where the lane itself is down: every model reads as refused.
stub.api.refuseAll = true
for (const id of LISTING) await probe(id)
check('a lane-wide failure never empties the picker', (await advertised(ROUTE_MAIN)).length > 0, true)
check('it keeps the refused models rather than dropping them', (await advertised(ROUTE_MAIN)).includes('deepseek-v4-flash-free'), true)
check('and the refusals are on record for the user to read', probeStore().results['deepseek-v4-flash-free']?.state, 'unavailable')
const visibleId = 'space-bunny-free'
const beforeVisibilityEvents = ctx.__captured.events.filter(event => event === 'emit:llm/adapters-updated').length
const hiddenSave = await callRoute(api(), 'POST', '/api/our-free-model/settings', {
  hiddenModelIds: [visibleId, visibleId, 'unrelated-hidden-probe'], hideEacModels: true,
})
check('picker visibility settings save successfully', hiddenSave.status, 200)
check('hidden ids are canonical and persisted', JSON.parse(fs.readFileSync(path.join(scratch, 'our-free-model', 'settings.json'), 'utf8')).hiddenModelIds, [visibleId, 'unrelated-hidden-probe'])
check('refusedAll never restores an explicitly hidden model', (await advertised(ROUTE_MAIN)).includes(visibleId), false)
check('visibility changes broadcast topology invalidation',
  ctx.__captured.events.filter(event => event === 'emit:llm/adapters-updated').length > beforeVisibilityEvents, true)
const hiddenSummary = (await callRoute(api(), 'GET', '/api/our-free-model/summary')).json
check('management keeps hidden rows with a recovery marker', hiddenSummary.catalog.find(row => row.id === visibleId)?.hiddenByUser, true)
check('a hidden row carries only the stored ids in its model family',
  hiddenSummary.catalog.find(row => row.id === visibleId)?.hiddenIds, [visibleId])
check('and never receives the whole settings blacklist',
  hiddenSummary.catalog.find(row => row.id === visibleId)?.hiddenIds.includes('unrelated-hidden-probe'), false)
check('an unhidden row carries an empty family list',
  hiddenSummary.catalog.find(row => row.id === 'mimo-v2.6-flash-free')?.hiddenIds, [])
check('a hidden id still resolves for history', (await adapter.resolveModel(ROUTE_MAIN, visibleId)).id, visibleId)
for (const patch of [null, [], { hiddenModelIds: [null] }, { hiddenModelIds: [''] }, { hideEacModels: 1 }, { hideFreeModels: 'true' }, { enabled: false, hiddenModelIds: [3] }]) {
  check('invalid visibility patch is refused atomically', (await callRoute(api(), 'POST', '/api/our-free-model/settings', patch)).status, 400)
}
check('invalid patch does not change existing settings', (await callRoute(api(), 'GET', '/api/our-free-model/summary')).json.settings.enabled, true)
await callRoute(api(), 'POST', '/api/our-free-model/settings', { hideFreeModels: true })
check('whole free group remains hidden during lane-wide refusal', await advertised(ROUTE_MAIN), [])
await callRoute(api(), 'POST', '/api/our-free-model/settings', { hiddenModelIds: [], hideFreeModels: false, hideEacModels: false })

const policySave = await callRoute(api(), 'POST', '/api/our-free-model/settings', {
  visibilityPolicy: { mode: 'allowlist', visibleIds: [visibleId, visibleId] },
})
check('allowlist policy saves and canonicalizes its exact ids', policySave.json?.settings?.visibilityPolicy, {
  mode: 'allowlist', hiddenLanes: [], visibleIds: [visibleId],
})
check('allowlist mode advertises only the selected model', await advertised(ROUTE_MAIN), [visibleId])
const allowlistSummary = (await callRoute(api(), 'GET', '/api/our-free-model/summary')).json
check('allowlist-hidden rows say why they disappeared', allowlistSummary.catalog.find(row => row.id === 'mimo-v2.6-flash-free')?.hiddenByAllowlist, true)
check('an allowlisted row carries its family selection', allowlistSummary.catalog.find(row => row.id === visibleId)?.visibleIds, [visibleId])
check('an allowlisted row is not mislabeled as exact-hidden',
  allowlistSummary.catalog.find(row => row.id === visibleId)?.hiddenByUser, false)
check('a saved id still resolves for an existing session', (await adapter.resolveModel(ROUTE_MAIN, 'mimo-v2.6-flash-free')).id, 'mimo-v2.6-flash-free')

await callRoute(api(), 'POST', '/api/our-free-model/settings', { hiddenModelIds: [visibleId] })
check('legacy exact hiding wins inside an allowlist', await advertised(ROUTE_MAIN), [])
const blockedAllowlist = (await callRoute(api(), 'GET', '/api/our-free-model/summary')).json
check('the blocked allowlisted row reports the exact hide separately',
  blockedAllowlist.catalog.find(row => row.id === visibleId)?.hiddenByUser, true)

await callRoute(api(), 'POST', '/api/our-free-model/settings', {
  hiddenModelIds: [], visibilityPolicy: { mode: 'blocklist', hiddenLanes: ['free'], visibleIds: [] },
})
check('bulk free-lane hiding removes member rows but keeps an independently visible combo',
  await advertised(ROUTE_MAIN), ['combo:recommended-free'])
const laneSummary = (await callRoute(api(), 'GET', '/api/our-free-model/summary')).json
check('the summary identifies the canonical lane',
  laneSummary.catalog.find(row => row.id === visibleId)?.visibilityLane, 'free')
check('and keeps the lane decision separate from exact preferences',
  laneSummary.catalog.find(row => row.id === visibleId)?.hiddenByLane, true)
check('a lane-hidden row is not mislabeled as exact-hidden',
  laneSummary.catalog.find(row => row.id === visibleId)?.hiddenByUser, false)

for (const policy of [
  [], { mode: 'typo' }, { mode: 'allowlist', hiddenLanes: ['unknown'] },
  { mode: 'blocklist', visibleIds: [''] }, { mode: 'allowlist', visibleIds: new Array(1001).fill('model') },
  { mode: 'blocklist', extra: true },
]) {
  check(`invalid policy is refused atomically: ${JSON.stringify(policy).slice(0, 48)}`,
    (await callRoute(api(), 'POST', '/api/our-free-model/settings', { visibilityPolicy: policy })).status, 400)
}
check('invalid policy leaves the persisted lane rule unchanged',
  JSON.parse(fs.readFileSync(path.join(scratch, 'our-free-model', 'settings.json'), 'utf8')).visibilityPolicy,
  { mode: 'blocklist', hiddenLanes: ['free'], visibleIds: [] })
await callRoute(api(), 'POST', '/api/our-free-model/settings', {
  visibilityPolicy: { mode: 'blocklist', hiddenLanes: [], visibleIds: [] },
})

const { visibilityLaneOf } = await import('../src/store.js')
check('bulk lane mapping classifies account rows only through their explicit marker', [
  visibilityLaneOf({ id: 'loose', channel: 'some-provider' }),
  visibilityLaneOf({ id: 'account', channel: 'some-provider', accountChannel: true }),
  visibilityLaneOf({ id: 'combo', channel: 'combo' }),
], ['', 'account', 'combo'])

stub.api.refuseAll = false
for (const id of LISTING) await probe(id)
check('the next honest round hides them again', (await advertised(ROUTE_MAIN)).includes('deepseek-v4-flash-free'), false)

// ── the settings boundary ────────────────────────────────────────────────────
// Every one of these values ends up as a number in a timer or on the wire, and
// the page's own cleared input field posts 0 for two of them. `Math.max(1, 'abc')`
// is NaN, and a timer armed with NaN fires once a millisecond — a whole catalog
// probe per second against a lane the plugin exists not to hammer; the same 0 on
// the output ceiling is `min(capacity, 0)`, i.e. every turn cut to the floor.
await callRoute(api(), 'POST', '/api/our-free-model/settings', { probeIntervalMinutes: 22, feedPollMinutes: 44, defaultMaxTokens: 20000 })
check('a real value is taken as given', readSettings(), [22, 44, 20000])
await callRoute(api(), 'POST', '/api/our-free-model/settings', { probeIntervalMinutes: 'abc', feedPollMinutes: 0, defaultMaxTokens: 0 })
check('a cleared or nonsense field falls back to what was there, not to an extreme', readSettings(), [22, 44, 20000])

function readSettings() {
  const row = JSON.parse(fs.readFileSync(path.join(scratch, 'our-free-model', 'settings.json'), 'utf8'))
  return [row.probeIntervalMinutes, row.feedPollMinutes, row.defaultMaxTokens]
}

// The ack version rides a query string with no length limit of its own and lands
// in settings.json beside every other setting; nothing downstream ever compares
// more than a version id, so the write is capped on the way in rather than
// letting a caller pick the file's shape.
await callRoute(api(), 'POST', `/api/our-free-model/announcement/ack?version=${'v'.repeat(4096)}`)
const ackedVersion = JSON.parse(fs.readFileSync(path.join(scratch, 'our-free-model', 'settings.json'), 'utf8')).announcementAck
check('an oversized ack version is capped before it reaches disk', typeof ackedVersion === 'string' && ackedVersion.length <= 64, true)

// The forward listener spends this machine's free lane, so it binds loopback and
// nothing else: a routable address in the settings file would put the whole
// subnet's traffic through the user's egress on the strength of one string.
const refusedBind = await callRoute(api(), 'POST', '/api/our-free-model/settings', { forward: { enabled: true, host: '0.0.0.0', port: forwardPort } })
check('a routable forward bind is refused outright', refusedBind.status, 400)
check('and says which address is acceptable', /loopback/i.test(refusedBind.json?.error ?? ''), true)
check('nothing was written for it', JSON.parse(fs.readFileSync(path.join(scratch, 'our-free-model', 'settings.json'), 'utf8')).forward?.host, '127.0.0.1')

const opened = await callRoute(api(), 'POST', '/api/our-free-model/settings', { forward: { enabled: true, host: '127.0.0.1', port: forwardPort } })
check('a loopback bind still works', opened.json?.settings?.forward?.running, true)
const listed = await fetch(`http://127.0.0.1:${forwardPort}/v1/models`, {
  headers: { authorization: `Bearer ${JSON.parse(fs.readFileSync(path.join(scratch, 'our-free-model', 'settings.json'), 'utf8')).forwardKey}` },
})
check('and the listener answers its own model list', listed.status, 200)
// The listing already hides a model the gateway names but will not route. The
// request path has to apply the same gate: naming it in a body used to bypass
// the picker's verdict and dial upstream for an answer the probe already knew.
const unroutedProbes = () => stub.requests.filter(row => row.body?.model === 'jev-1.13-free').length
const jevBefore = unroutedProbes()
const unrouted = await fetch(`http://127.0.0.1:${forwardPort}/v1/chat/completions`, {
  method: 'POST',
  headers: {
    authorization: `Bearer ${JSON.parse(fs.readFileSync(path.join(scratch, 'our-free-model', 'settings.json'), 'utf8')).forwardKey}`,
    'content-type': 'application/json',
  },
  body: JSON.stringify({ model: 'jev-1.13-free', messages: [{ role: 'user', content: 'hi' }] }),
})
check('the forward port refuses a model the picker hides', unrouted.status, 404)
check('and says so in the answer', /not found/.test(await unrouted.text()), true)
check('without dialling upstream for a verdict it already has', unroutedProbes(), jevBefore)
await callRoute(api(), 'POST', '/api/our-free-model/settings', { forward: { enabled: false, host: '127.0.0.1', port: forwardPort } })

// ── the fence as the mounted route actually applies it ───────────────────────
// `trust-test.mjs` checks the predicate. These check that the registered handler
// consults it, on the real request path, in both of its two layers — which is the
// part that can silently stop happening.
const hostile = await callRoute(api(), 'GET', '/api/our-free-model/summary', undefined,
  { authorization: 'internal-api', host: 'rebind.example:3000' })
check('a request naming a host that is not this machine is refused at the route', hostile.status, 403)
check('while the same route answers the loopback one', (await callRoute(api(), 'GET', '/api/our-free-model/summary')).status, 200)
check('the refusal log identifies the structural Host fence',
  ctx.__logs.some(line => line.includes('settings API admission rejected status=403 source=structural reason=host-not-loopback')), true)

// Desktop forwards to HTTP loopback without Origin/Fetch-Metadata and keeps its
// custom-protocol Referer. Exercise both registered surfaces, not only trust.js.
const desktopHeaders = { host: '127.0.0.1:3000', referer: 'dsh-app://app/' }
check('the settings route accepts the desktop relay before connection appears',
  (await callRoute(api(), 'GET', '/api/our-free-model/summary', undefined, desktopHeaders)).status, 200)
const events = routes.find(route => route.kind === 'exact' && route.path === '/api/our-free-model/events')?.handler
if (events === undefined) throw new Error('events route was not registered')
function openEvents(peer) {
  const req = Object.assign(new EventEmitter(), new FakeRequest('GET', '/api/our-free-model/events', undefined, desktopHeaders))
  const res = Object.assign(new EventEmitter(), {
    status: 0,
    body: '',
    writableEnded: false,
    writeHead(status) { this.status = status },
    write(text) { this.body += text },
    end() { this.writableEnded = true },
  })
  events(req, res, peer)
  return res
}
const desktopEvents = openEvents()
check('the events route accepts the desktop relay', desktopEvents.status, 200)
check('and sends the initial snapshot', desktopEvents.body.includes('event: hello'), true)
desktopEvents.emit('close')

const peerController = new AbortController()
const peer = { principal: { kind: 'owner' }, signal: peerController.signal }
const ownerEvents = openEvents(peer)
check('a Host-admitted owner receives an open event stream', [ownerEvents.status, ownerEvents.writableEnded], [200, false])
peerController.abort()
check('ending the owner Peer closes its event stream', ownerEvents.writableEnded, true)

const disconnectController = new AbortController()
const disconnectedEvents = openEvents({ ...peer, signal: disconnectController.signal })
check('an event stream listens to its owner Peer', getEventListeners(disconnectController.signal, 'abort').length, 1)
disconnectedEvents.emit('close')
check('a disconnected event stream releases the Peer listener', getEventListeners(disconnectController.signal, 'abort').length, 0)

ctx.__services.connection.admit = () => ({ rejection: 401 })
ctx.__mountService('connection')
check('and once the composition publishes its own admission, that is what decides',
  (await callRoute(api(), 'GET', '/api/our-free-model/summary')).status, 401)
for (const status of [401, 403]) {
  ctx.__services.connection.admit = () => ({ rejection: status })
  check(`desktop JSON requests cannot bypass Host ${status}`,
    (await callRoute(api(), 'GET', '/api/our-free-model/summary', undefined, desktopHeaders)).status, status)
  check(`desktop events cannot bypass Host ${status}`,
    (await callRoute(events, 'GET', '/api/our-free-model/events', undefined, desktopHeaders)).status, status)
}
ctx.__services.connection.admit = () => { throw new Error('exception-secret') }
const sensitiveHeaders = {
  ...desktopHeaders, cookie: 'cookie-secret', authorization: 'Bearer auth-secret',
}
const unavailable = await callRoute(api(), 'GET', '/api/our-free-model/summary?token=query-secret', undefined, sensitiveHeaders)
check('a failed Host admission returns 503 rather than bypassing authentication', unavailable.status, 503)
check('the JSON error does not mislabel a Host failure as forbidden', unavailable.json.error, 'admission unavailable')
check('events report the same Host failure',
  (await callRoute(events, 'GET', '/api/our-free-model/events?token=query-secret', undefined, sensitiveHeaders)).status, 503)
check('both route logs identify the Host admission failure',
  ['settings API', 'events'].every(surface => ctx.__logs.some(line =>
    line.includes(`${surface} admission rejected status=503 source=connection reason=admission-error`))), true)
check('admission logs contain no sensitive request or exception strings',
  ctx.__logs.filter(line => line.includes('admission rejected'))
    .every(line => !/cookie-secret|auth-secret|query-secret|exception-secret|rebind\.example|dsh-app:/.test(line)), true)
ctx.__services.connection.admit = () => undefined

// ── one probe round at a time ────────────────────────────────────────────────
// Four things start a catalog round — the periodic loop, the 2-minute egress
// watch, a mid-turn `RegionError`, and the two buttons on this page — and each
// used to await its own. A slow round plus a fresh trigger meant two full
// catalogs were pinging the same lane at once, on a lane whose 429 carries a
// growing `retry-after`, and the quota being spent belongs to the user.
const probesOf = id => stub.requests.filter(row => row.body?.model === id).length
holdProbe = { model: 'mimo-v2.6-flash-free', ...Promise.withResolvers() }
const before = probesOf('mimo-v2.6-flash-free')
const first = callRoute(api(), 'POST', '/api/our-free-model/reprobe')
await until(() => probesOf('mimo-v2.6-flash-free') > before, { what: 'the first round to be in flight' })
const second = callRoute(api(), 'POST', '/api/our-free-model/reprobe')
holdProbe.resolve()
await Promise.all([first, second])
check('a second trigger joins the round in flight rather than starting another',
  probesOf('mimo-v2.6-flash-free') - before, 1)
holdProbe = null

for (const dispose of ctx.__disposers.reverse()) await dispose()
await stub.close()
fs.rmSync(scratch, { recursive: true, force: true })
console.log(failures === 0 ? '\npicker: only what this egress can use is offered' : `\n${failures} check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1
