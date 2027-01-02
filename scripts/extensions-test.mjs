/**
 * The extension platform, end to end against a loopback registry:
 *
 *   1. a signed registry is fetched, verified, cached and served;
 *   2. a channel extension installs, starts in its sandbox, lists models,
 *      merges into the catalog and serves a real streaming turn;
 *   3. `replaces` takes a built-in lane over without duplication;
 *   4. an enhancement's `onRequest` rewrites outgoing bodies, fail-open;
 *   5. secrets and config reach the plugin and never the API;
 *   6. the hostile shelf: tampered signatures, digest mismatches, forbidden
 *      APIs, foreign imports, oversized sources, undeclared network origins
 *      and modules that fail to load — every one refused, none leaving files.
 *
 * The manifest's optional selfTest(ctx) answers on demand from the runtime,
 * and a minHost above this host is refused before anything is downloaded.
 *
 * Everything is loopback; no live traffic.
 * Run: node scripts/extensions-test.mjs
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { DEFAULT_REGISTRY_URL, OFFICIAL_REGISTRY_MIRRORS } from '../src/registry-locators.js'
import { officialSources } from '../src/plugin-platform/sources/config.mjs'

process.env.OUR_FREE_MODEL_FREE_TRANSPORT = 'node'

// Instrumented before the runtime is imported, so section 8 can see the whole
// run: which workers loaded, and which were asked to terminate.
const workersLoaded = new Set()
const workersStopped = new Set()
const workerLoadIds = []
let dropWorkerPing = false
const workerPostMessage = Worker.prototype.postMessage
Worker.prototype.postMessage = function (message, ...rest) {
  if (dropWorkerPing && message?.action === 'ping') return
  if (message !== null && typeof message === 'object' && message.action === 'load') {
    workersLoaded.add(this)
    workerLoadIds.push(message.manifest?.id ?? '')
  }
  return workerPostMessage.call(this, message, ...rest)
}
const workerTerminate = Worker.prototype.terminate
Worker.prototype.terminate = function (...args) {
  workersStopped.add(this)
  return workerTerminate.apply(this, args)
}

let failures = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n       got      ${JSON.stringify(actual)?.slice(0, 240)}\n       expected ${JSON.stringify(expected)?.slice(0, 240)}`}`)
}

// ── the fixture world ────────────────────────────────────────────────────────

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-ext-'))
const upstreamRequests = []

/** The "provider" a channel extension points at: records bodies, answers SSE. */
const upstream = http.createServer((req, res) => {
  let raw = ''
  req.on('data', chunk => { raw += chunk })
  req.on('end', () => {
    upstreamRequests.push({ url: req.url, headers: req.headers, body: raw })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end([
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'ext-ok' }, finish_reason: null }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } })}`,
      'data: [DONE]',
      '',
    ].join('\n\n'))
  })
})
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`

/** The channel extension's source. Deliberately plain: no banned APIs. */
const channelSource = `// Documentation: never import 'node:fs' in a plugin.
/* Use the supplied SDK instead of import "child_process". */
const note = "never import 'node:vm'"
import { sdk } from /* the plugin's SDK */ 'ofm:sdk'

export default {
  async listModels(ctx) {
    return [
      { id: 'demo-model', name: 'Demo Model', contextWindow: 8192, maxOutput: 1024, vision: false, reasoning: false },
      { id: 'second-model', name: 'Second Model', contextWindow: 4096, maxOutput: 512 },
    ]
  },
  async prepareChat(ctx, req) {
    const key = await ctx.secrets.get('apiKey')
    return {
      url: '${upstreamOrigin}/chat/completions',
      headers: key ? { authorization: 'Bearer ' + key } : {},
      wire: 'chat',
    }
  },
  async selfTest(ctx) {
    const previousRegion = await ctx.storage.get('region')
    await ctx.storage.set('region', ctx.config.region ?? 'us')
    return { ok: true, message: previousRegion ?? 'fixture self-test' }
  },
}
`

const enhancementSource = `let finishRequest
let delayModels = false
let usageCount = 0
export default {
  onRequest(ctx, body, meta) {
    if (body.delayRequest) {
      delayModels = true
      return new Promise(resolve => { finishRequest = resolve })
    }
    finishRequest?.({ late: true })
    finishRequest = undefined
    return { ...body, ofm_fixture_marker: 'on', usageCount }
  },
  onModels(ctx, rows) {
    if (!delayModels) return rows
    delayModels = false
    return new Promise(() => {})
  },
  onUsage(ctx, record) {
    if (record.delayUsage) return new Promise(() => {})
    usageCount += 1
  },
}
`

const brokenLoadSource = `export default 42
`

const sneakySource = `import fs from 'node:fs'
export default { async prepareChat() { return { url: '${upstreamOrigin}/x' } } }
`

const bannedSource = `export default {
  async prepareChat(ctx) {
    const flag = process.env.DEBUG
    return { url: '${upstreamOrigin}/x' }
  },
}
`

/** A registry whose entry digests match the bytes it serves. */
const packageSources = {}
const coverBytes = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 240"><rect width="640" height="240" fill="#134e4a"/></svg>'
function makeRegistry() {
  const entry = (manifest, source, extra = {}) => {
    packageSources[manifest.id] = source
    return ({
    ...manifest,
    main: {
      url: `http://127.0.0.1:${registryPort}/packages/${manifest.id}/main.mjs`,
      size: Buffer.byteLength(source),
      sha256: crypto.createHash('sha256').update(source).digest('hex'),
    },
    summary: `${manifest.name} summary`,
    tags: ['fixture'],
    publishedAt: '2026-11-07T00:00:00.000Z',
    ...extra,
  })
  }
  const coverFor = (id, bytes = coverBytes) => ({
    url: `http://127.0.0.1:${registryPort}/packages/${id}/cover.svg`,
    size: Buffer.byteLength(bytes),
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  })
  const channelManifest = {
    schemaVersion: 1, id: 'fixture-channel', version: '1.0.0', type: 'channel',
    name: 'Fixture Channel', description: 'a loopback channel', author: 'test', license: 'MIT',
    permissions: { network: [upstreamOrigin], secrets: ['apiKey'], storage: true },
    config: [
      { key: 'region', type: 'text', label: 'Region', default: 'us' },
      { key: 'retries', type: 'number', label: 'Retries', default: 3 },
      { key: 'wire', type: 'select', label: 'Wire', default: 'chat', options: ['chat', 'responses'] },
    ],
  }
  const kiloManifest = {
    schemaVersion: 1, id: 'fixture-kilo', version: '2.0.0', type: 'channel',
    name: 'Fixture Kilo', description: 'takes the kilo lane over', author: 'test', license: 'MIT',
    replaces: 'kilo',
    permissions: { network: [upstreamOrigin], secrets: ['apiKey'], storage: false },
    config: [{ key: 'region', type: 'text', label: 'Region', default: 'us' }],
    models: [{ id: 'kilo-auto/free', name: 'Kilo Auto Free', contextWindow: 256000, maxOutput: 32768 }],
  }
  const enhancementManifest = {
    schemaVersion: 1, id: 'fixture-enhancement', version: '1.1.0', type: 'enhancement',
    name: 'Fixture Enhancement', description: 'marks outgoing bodies', author: 'test', license: 'MIT',
    permissions: { network: [], secrets: [], storage: false },
    hooks: ['onRequest', 'onModels', 'onUsage'],
  }
  const brokenManifest = {
    schemaVersion: 1, id: 'fixture-broken', version: '1.0.0', type: 'channel',
    name: 'Fixture Broken', permissions: { network: [upstreamOrigin], secrets: [], storage: false },
  }
  return {
    generatedAt: '2026-11-07T00:00:00.000Z',
    plugins: [
      entry({ ...channelManifest, cover: 'cover.svg' }, channelSource, { cover: coverFor('fixture-channel') }),
      entry(kiloManifest, channelSource
        .replace("'demo-model', name: 'Demo Model', contextWindow: 8192, maxOutput: 1024, vision: false, reasoning: false", "'kilo-auto/free', name: 'Kilo Auto Free', contextWindow: 256000, maxOutput: 32768")
        .replace("{ id: 'second-model', name: 'Second Model', contextWindow: 4096, maxOutput: 512 },", '')),
      entry(enhancementManifest, enhancementSource),
      entry(brokenManifest, brokenLoadSource),
      entry({ schemaVersion: 1, id: 'fixture-sneaky', version: '1.0.0', type: 'channel', name: 'Sneaky', permissions: { network: [], secrets: [], storage: false } }, sneakySource),
      // A cover whose signed digest is well-formed but lies about the bytes:
      // the entry survives, the image does not.
      entry({ schemaVersion: 1, id: 'fixture-banned', version: '1.0.0', type: 'channel', name: 'Banned', permissions: { network: [], secrets: [], storage: false } }, bannedSource, { cover: { ...coverFor('fixture-banned'), sha256: '0'.repeat(64) } }),
      // A malformed cover (sha256 not hex) is dropped; the entry stays.
      entry({ schemaVersion: 1, id: 'fixture-digest', version: '1.0.0', type: 'channel', name: 'Digest', permissions: { network: [], secrets: [], storage: false } },
        'export default { async prepareChat() { return null } }',
        { main: { url: `http://127.0.0.1:${registryPort}/packages/fixture-digest/main.mjs`, size: 12, sha256: '0'.repeat(64) }, cover: { ...coverFor('fixture-digest'), sha256: 'zz' } }),
      // An entry whose floor is above this host: parses fine, installs never.
      entry({ schemaVersion: 1, id: 'fixture-strict', version: '1.0.0', type: 'channel', name: 'Strict', minHost: '9.9.9', permissions: { network: [], secrets: [], storage: false } },
        'export default { async prepareChat() { return null } }'),
    ],
  }
}

/** Registry + signature + package files over loopback. */
let registryPort
let registryPayload
let signature
let slowRegistryRequests = 0
let slowRegistryClosed = 0
const slowSockets = new Set()
let slowModelRequests = 0
let slowModelGate = true
const slowModelSockets = new Set()
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x')
  if (url.pathname === '/slow-models') {
    slowModelRequests += 1
    slowModelSockets.add(req.socket)
    req.socket.once('close', () => slowModelSockets.delete(req.socket))
    res.writeHead(200, { 'content-type': 'application/json' })
    if (slowModelGate) { res.end('{}'); return }
    res.write('{')
    return
  }
  if (url.pathname === '/slow-registry.json' || url.pathname === '/slow-registry.sig') {
    slowRegistryRequests += 1
    slowSockets.add(req.socket)
    res.once('close', () => {
      slowRegistryClosed += 1
      slowSockets.delete(req.socket)
    })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.write('{')
    return
  }
  if (url.pathname === '/registry.json') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(registryPayload))
    return
  }
  if (url.pathname === '/registry.sig') {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(signature)
    return
  }
  const match = /\/packages\/([\w-]+)\/main\.mjs/.exec(url.pathname)
  if (match !== null) {
    const id = match[1]
    const body = id === 'fixture-digest' ? 'tampered bytes' : packageSources[id]
    res.writeHead(200, { 'content-type': 'text/javascript' })
    res.end(body)
    return
  }
  const coverMatch = /\/packages\/([\w-]+)\/cover\.svg/.exec(url.pathname)
  if (coverMatch !== null) {
    res.writeHead(200, { 'content-type': 'image/svg+xml' })
    res.end(coverBytes)
    return
  }
  res.writeHead(404).end()
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
registryPort = server.address().port

// Sign the registry with an ephemeral Ed25519 key; the runtime pins the public half.
const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
const publicKeySpki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
registryPayload = makeRegistry()
const { stableStringify } = await import('../src/updater.js')
signature = crypto.sign(null, Buffer.from(stableStringify(registryPayload)), privateKey).toString('base64')

process.env.DSH_HOME = dataDir
process.env.OFM_EXTENSIONS_REGISTRY = `http://127.0.0.1:${registryPort}/registry.json`
process.env.OFM_EXTENSIONS_PUBLIC_KEY = publicKeySpki
process.env.OUR_FREE_MODEL_BASE = 'http://127.0.0.1:1'
process.env.OUR_FREE_MODEL_KILO_BASE = 'http://127.0.0.1:2'

console.log('=== 0. shared registry defaults preserve legacy environment overrides ===')
{
  const savedRepository = process.env.OFM_EXTENSIONS_REPO
  const savedRegistry = process.env.OFM_EXTENSIONS_REGISTRY
  try {
    delete process.env.OFM_EXTENSIONS_REPO
    delete process.env.OFM_EXTENSIONS_REGISTRY
    const defaults = await import('../src/extensions.js?registry-locator-defaults')
    const expected = [
      'https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/registry.json',
      'https://cdn.jsdelivr.net/gh/Ebony-Vinyl/ofm-extensions@main/registry.json',
      'https://gcore.jsdelivr.net/gh/Ebony-Vinyl/ofm-extensions@main/registry.json',
      'https://gh-proxy.com/https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/registry.json',
    ]
    check('legacy defaults retain the original registry.json mirror order', defaults.registrySources(), expected)
    const official = officialSources()
    const legacy = official.find(source => source.format === 'legacy')
    const native = official.find(source => source.format === 'native')
    check('legacy registry callers use the same default mirror list', defaults.registrySources(), legacy.mirrors.map(mirror => mirror.indexUrl))
    check('native and legacy defaults share the same base list', native.mirrors.map(mirror => mirror.artifactBaseUrl.replace(/artifacts\/$/, '')), legacy.mirrors.map(mirror => mirror.artifactBaseUrl))
    check('the shared default URL is the first legacy registry mirror', DEFAULT_REGISTRY_URL, expected[0])
    check('shared locator records cannot be mutated', Object.isFrozen(OFFICIAL_REGISTRY_MIRRORS) && OFFICIAL_REGISTRY_MIRRORS.every(Object.isFrozen), true)
    process.env.OFM_EXTENSIONS_REGISTRY = ''
    check('an empty registry override retains the defaults', defaults.registrySources(), expected)
    process.env.OFM_EXTENSIONS_REPO = 'fixture-owner/custom-registry'
    const custom = await import('../src/extensions.js?registry-locator-repository')
    check('the legacy repository override still applies to every mirror', custom.registrySources(), expected.map(url => url.replace('Ebony-Vinyl/ofm-extensions', 'fixture-owner/custom-registry')))
    process.env.OFM_EXTENSIONS_REGISTRY = savedRegistry
    check('an explicit registry override wins over the repository override', custom.registrySources(), [savedRegistry])
    check('the registry override is read at call time', defaults.registrySources(), [savedRegistry])
  } finally {
    if (savedRepository === undefined) delete process.env.OFM_EXTENSIONS_REPO
    else process.env.OFM_EXTENSIONS_REPO = savedRepository
    process.env.OFM_EXTENSIONS_REGISTRY = savedRegistry
  }
}

const { createExtensionRuntime, verifyRegistrySignature, parseRegistry, scanExtensionSource, parseExtensionManifest } = await import('../src/extensions.js')
const { createRuntimeStores, createModelRuntime } = await import('../src/core/runtime.js')

const runtimeDataDir = path.join(dataDir, 'runtime')
const stores = createRuntimeStores({ dataDir: runtimeDataDir, logger: { warn: () => {} } })
// Seed a built-in Kilo row so the `replaces` handover has something to stand down.
stores.catalogStore.update({ kiloRows: [{ id: 'kilo-auto/free', name: 'Kilo Auto Free', channel: 'kilo', wire: 'chat', vision: false, reasoning: true, contextWindow: 256000, maxOutput: 32768, canDisableThinking: false, regionSensitive: false }] })
stores.catalogStore.flush()

let catalogChanged = 0
const hookTimeouts = new Set()
const extensions = createExtensionRuntime({
  dataDir: runtimeDataDir,
  logger: {
    warn(message) {
      const hook = /fixture-enhancement" (onRequest|onUsage|onModels) failed .*did not answer/.exec(message)
      if (hook) hookTimeouts.add(hook[1])
      console.error('WARN', message)
    },
    info: () => {},
  },
  hostVersion: '2.8.1',
  onCatalogChanged: () => { catalogChanged += 1 },
})
const modelRuntime = createModelRuntime({
  ...stores,
  logger: { warn: () => {}, info: () => {} },
  extensionRuntime: extensions,
  onTopology: () => {},
})
await extensions.init()

const sync = () => { modelRuntime.syncExtensionCatalog(); return modelRuntime.catalog }

console.log('=== 1. the signed registry is fetched, verified and parsed ===')
{
  const view = await extensions.refreshRegistry({ force: true })
  check('the registry lists every readable entry', view.plugins.map(plugin => plugin.manifest.id),
    ['fixture-channel', 'fixture-kilo', 'fixture-enhancement', 'fixture-broken', 'fixture-sneaky', 'fixture-banned', 'fixture-digest', 'fixture-strict'])
  check('a tampered signature is refused', verifyRegistrySignature(registryPayload, signature.slice(0, -2) + 'aa', publicKeySpki), false)
  check('a foreign key is refused', verifyRegistrySignature(registryPayload, signature, publicKeySpki.slice(0, -4) + 'AAAA'), false)
  const dropForeign = parseRegistry({ plugins: [{ id: 'evil', version: '1.0.0', type: 'channel', name: 'x', main: { url: 'https://evil.example/x.mjs', size: 3, sha256: '0'.repeat(64) } }] })
  check('entries hosted off the registry mirrors are dropped', dropForeign.plugins.length, 0)
  const scan = scanExtensionSource(sneakySource)
  check('a node: import fails the scan', scan.ok, false)
  check('a documented SDK import installs without treating prose as code', scanExtensionSource(channelSource).ok, true)
  check('imports after another statement still count', scanExtensionSource('const ready = true; ' + sneakySource).ok, false)
  const bannedScan = scanExtensionSource(bannedSource)
  check('a forbidden API fails the scan', bannedScan.ok, false)
  check('template expressions follow the same API rules', scanExtensionSource('const label = `value ${process.env.HOME}`').ok, false)
  check('quoted names inside nested template expressions remain prose',
    scanExtensionSource('const label = `value ${`${({ value: "process" }).value}`}`').ok, true)
  check('an escaped template placeholder is literal', scanExtensionSource('const label = `\\${process}`').ok, true)
  check('a quote inside a regex literal does not hide the code after it',
    scanExtensionSource("const quote = /'/; process.exit(1); const tag = 'x'").ok, false)
  check('a regex literal spelling an API name is not API usage',
    scanExtensionSource("const word = /process/; const ok = word.test('x')").ok, true)
  check('a postfix increment before a slash stays a division',
    scanExtensionSource('const n = count++ / process.exit(1) / 2').ok, false)
  // Covers: carried through when well-formed, dropped when malformed, and the
  // bytes are digest-verified before the first serve.
  const rowWithCover = view.plugins.find(plugin => plugin.manifest.id === 'fixture-channel')
  check('a well-formed cover rides the entry', rowWithCover?.cover === undefined ? false : [rowWithCover.cover.contentType, rowWithCover.cover.size], ['image/svg+xml', Buffer.byteLength(coverBytes)])
  check('a malformed cover costs the image, never the entry', view.plugins.find(plugin => plugin.manifest.id === 'fixture-digest') === undefined
    ? false
    : view.plugins.find(plugin => plugin.manifest.id === 'fixture-digest').cover, undefined)
  const image = await extensions.coverImage('fixture-channel')
  check('coverImage verifies and serves the signed bytes', image === null ? false : [image.contentType, image.bytes.length], ['image/svg+xml', Buffer.byteLength(coverBytes)])
  check('coverImage answers null without a cover', await extensions.coverImage('fixture-kilo'), null)
  check('coverImage refuses bytes that miss the signed digest', await extensions.coverImage('fixture-banned'), null)
  check('an entry within the host floor is installable', extensions.registryView().plugins.find(plugin => plugin.id === 'fixture-channel')?.installable, true)
  check('an entry above the host floor is not installable', extensions.registryView().plugins.find(plugin => plugin.id === 'fixture-strict')?.installable, false)
}

console.log('\n=== 2. a channel extension installs, starts and serves a turn ===')
{
  const record = await extensions.install('fixture-channel')
  check('the install is recorded', [record.id, record.version, record.enabled, record.state], ['fixture-channel', '1.0.0', true, 'ready'])
  // The minHost gate sits before the download: nothing is written for a refusal.
  await assert.rejects(() => extensions.install('fixture-strict'), /requires host >= 9\.9\.9/)
  check('the strict entry stayed uninstalled', extensions.listInstalled().some(row => row.id === 'fixture-strict'), false)
  modelRuntime.syncExtensionCatalog()
  const rows = modelRuntime.catalog.filter(row => row.channel === 'extension')
  check('the catalog carries the extension models', rows.map(row => row.id),
    ['ext:fixture-channel/demo-model', 'ext:fixture-channel/second-model'])
  const entry = rows.find(row => row.modelId === 'demo-model')
  const chunks = []
  for await (const chunk of modelRuntime.adapter.stream({
    model: entry.id,
    messages: [{ role: 'user', content: 'hello from the host' }],
    sessionId: 'ext:turn',
  }, entry, modelRuntime.state())) chunks.push(chunk)
  const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
  check('the turn answered through the extension', text, 'ext-ok')
  check('the upstream saw the turn', upstreamRequests.length, 1)
  const sent = JSON.parse(upstreamRequests[0].body)
  check('the model id is the extension bare id', sent.model, 'demo-model')
  check('the stream flag is forced on', sent.stream, true)
  check('usage options ride the chat wire', sent.stream_options?.include_usage, true)
  const finish = chunks.find(chunk => chunk.type === 'finish')
  check('the turn finished cleanly', finish?.reason?.kind, 'stop')
  const live = extensions.listInstalled().find(row => row.id === 'fixture-channel')
  check('a module that exports selfTest advertises it', live.selfTestAvailable, true)
  check('the self-test returns the hook verdict', await extensions.runSelfTest('fixture-channel'), { ok: true, message: 'fixture self-test' })
}

console.log('\n=== 3. secrets and config reach the plugin; the API never sees them ===')
{
  await extensions.saveSecret('fixture-channel', 'apiKey', 'sk-fixture-1234567890')
  const record = await extensions.saveConfig('fixture-channel', { region: 'eu', hacker: 'ignored' })
  check('the unknown key is dropped', record.values.region, 'eu')
  check('the secret reads back masked', record.secrets, [{ key: 'apiKey', hasValue: true, hint: '…7890' }])
  const typed = await extensions.saveConfig('fixture-channel', { retries: '5', wire: 'grpc' })
  check('a numeric config value coerces', typed.values.retries, 5)
  check('an unlisted select option falls back to the signed default', typed.values.wire, 'chat')
  const picked = await extensions.saveConfig('fixture-channel', { wire: 'responses' })
  check('a listed select option saves', picked.values.wire, 'responses')
  // The next turn carries the secret upstream as a header, not in the body.
  const rows = sync().filter(row => row.channel === 'extension')
  const entry = rows.find(row => row.modelId === 'demo-model')
  for await (const chunk of modelRuntime.adapter.stream({
    model: entry.id, messages: [{ role: 'user', content: 'again' }], sessionId: 'ext:turn2',
  }, entry, modelRuntime.state())) { /* drain */ }
  check('the secret rode the authorization header', upstreamRequests.at(-1).headers.authorization, 'Bearer sk-fixture-1234567890')
  const apiView = extensions.listInstalled().find(row => row.id === 'fixture-channel')
  check('the public record never carries the secret value', JSON.stringify(apiView).includes('sk-fixture-1234567890'), false)
}

console.log('\n=== 4. replaces takes the built-in lane over, without duplication ===')
{
  const before = modelRuntime.catalog.filter(row => row.channel === 'kilo').length
  check('the seeded kilo row exists before the takeover', before, 1)
  await extensions.install('fixture-kilo')
  modelRuntime.syncExtensionCatalog()
  const kiloRows = modelRuntime.catalog.filter(row => row.channel === 'kilo')
  const extRows = modelRuntime.catalog.filter(row => row.extensionId === 'fixture-kilo')
  check('the built-in kilo lane stood down', kiloRows.length, 0)
  check('the extension kept the raw ids', extRows.map(row => row.id), ['kilo-auto/free'])
}

console.log('\n=== 5. an enhancement rewrites outgoing bodies, fail-open ===')
{
  await extensions.install('fixture-enhancement')
  // Enhancements install disabled: a body rewriter is opt-in, unlike a channel.
  await extensions.setEnabled('fixture-enhancement', true)
  modelRuntime.syncExtensionCatalog()
  const before = upstreamRequests.length
  const rows = sync().filter(row => row.channel === 'extension')
  const entry = rows.find(row => row.extensionId === 'fixture-channel' && row.modelId === 'demo-model')
  for await (const chunk of modelRuntime.adapter.stream({
    model: entry.id, messages: [{ role: 'user', content: 'marked' }], sessionId: 'ext:turn3',
  }, entry, modelRuntime.state())) { /* drain */ }
  const body = JSON.parse(upstreamRequests.at(-1).body)
  check('the enhancement marker reached the wire', body.ofm_fixture_marker, 'on')
  check('the upstream body stayed intact beside the marker', body.messages?.[0]?.content, 'marked')
  const enhancer = extensions.listInstalled().find(row => row.id === 'fixture-enhancement')
  check('a module without selfTest does not advertise it', enhancer.selfTestAvailable, false)
  check('a self-test without the hook reports the miss', await extensions.runSelfTest('fixture-enhancement'), { ok: false, message: 'the extension does not implement selfTest' })

  const catalog = extensions.catalog
  const delayed = extensions.applyRequestHooks({ delayRequest: true }, {})
  extensions.noteUsage({ delayUsage: true })
  await extensions.init()
  check('a slow request hook passes the original body through', await delayed, { delayRequest: true })
  check('a slow model hook passes the catalog through', extensions.catalog, catalog)
  check('all three enhancement hooks reached their own deadlines', [...hookTimeouts].sort(), ['onModels', 'onRequest', 'onUsage'])
  check('the worker remains ready after slow hooks', extensions.isRunning('fixture-enhancement'), true)
  const first = await extensions.applyRequestHooks({ turn: 1 }, {})
  check('a late reply cannot replace the next rewrite', [first.turn, first.ofm_fixture_marker], [1, 'on'])
  extensions.noteUsage({ tokens: 1 })
  const second = await extensions.applyRequestHooks({ turn: 2 }, {})
  check('usage observation resumes on the same worker', second.usageCount, first.usageCount + 1)

  // Simulate a stalled event loop without spinning a worker thread.
  const worker = [...workersLoaded].at(-1)
  dropWorkerPing = true
  try {
    const stopped = new Promise(resolve => worker.once('exit', resolve))
    extensions.noteUsage({ delayUsage: true })
    await Promise.race([stopped, new Promise(resolve => setTimeout(resolve, 4_000).unref())])
    check('a stalled worker is still stopped after a missed ping', extensions.isRunning('fixture-enhancement'), false)
  } finally {
    dropWorkerPing = false
  }

  // Fail-open: uninstall the enhancement and the same turn ships unmarked.
  await extensions.uninstall('fixture-enhancement')
  const rowsAfter = sync().filter(row => row.channel === 'extension')
  const entryAfter = rowsAfter.find(row => row.modelId === 'demo-model')
  for await (const chunk of modelRuntime.adapter.stream({
    model: entryAfter.id, messages: [{ role: 'user', content: 'plain' }], sessionId: 'ext:turn4',
  }, entryAfter, modelRuntime.state())) { /* drain */ }
  check('the marker left with the extension', JSON.parse(upstreamRequests.at(-1).body).ofm_fixture_marker, undefined)
}

console.log('\n=== 6. the hostile shelf is refused, one reason at a time ===')
{
  const before = extensions.listInstalled().length
  const dirBefore = fs.readdirSync(path.join(runtimeDataDir, 'extensions', 'packages')).sort()
  await assert.rejects(() => extensions.install('fixture-digest'), /registry signed/)
  await assert.rejects(() => extensions.install('fixture-sneaky'), /failed its pre-install scan/)
  await assert.rejects(() => extensions.install('fixture-banned'), /failed its pre-install scan/)
  await assert.rejects(() => extensions.install('missing-extension'), /does not carry/)
  await assert.rejects(() => extensions.saveSecret('fixture-channel', 'undeclared', 'x'), /not declared/)
  await assert.rejects(() => extensions.setEnabled('ghost', true), /not installed/)
  check('no hostile file was written', fs.readdirSync(path.join(runtimeDataDir, 'extensions', 'packages')).sort(), dirBefore)
  check('the installed set is unchanged', extensions.listInstalled().length, before)
  // A signed entry whose module fails at load is quarantined, not fatal.
  await extensions.install('fixture-broken')
  modelRuntime.syncExtensionCatalog()
  const broken = extensions.listInstalled().find(row => row.id === 'fixture-broken')
  check('the broken module installs but never runs', broken.state !== 'ready', true)
  check('the broken module contributes no models', modelRuntime.catalog.some(row => row.extensionId === 'fixture-broken'), false)
  await extensions.uninstall('fixture-broken')
}

console.log('\n=== 7. disable and uninstall tear the lane down cleanly ===')
{
  await extensions.setEnabled('fixture-channel', false)
  modelRuntime.syncExtensionCatalog()
  check('a disabled extension contributes no rows', modelRuntime.catalog.some(row => row.extensionId === 'fixture-channel'), false)
  check('a disabled extension cannot self-test', await extensions.runSelfTest('fixture-channel'), { ok: false, message: 'the extension is disabled' })
  const record = await extensions.setEnabled('fixture-channel', true)
  check('re-enabling restores the rows', [record.enabled, extensions.isRunning('fixture-channel')], [true, true])
  modelRuntime.syncExtensionCatalog()
  check('the rows are back', modelRuntime.catalog.some(row => row.extensionId === 'fixture-channel'), true)
  const audit = fs.readFileSync(path.join(runtimeDataDir, 'extensions', 'audit.jsonl'), 'utf8').trim().split('\n')
  check('the audit log names every action', audit.length >= 8, true)
  check('the audit lines are json', JSON.parse(audit.at(-1)).action, 'set-enabled')
  const extensionDir = path.join(runtimeDataDir, 'extensions')
  const configFile = path.join(extensionDir, 'config.json')
  const secretsFile = path.join(extensionDir, 'secrets.json')
  const storageFile = path.join(extensionDir, 'storage', 'fixture-channel.json')
  const packageDir = path.join(extensionDir, 'packages', 'fixture-channel')
  check('the plugin persisted its local storage', JSON.parse(fs.readFileSync(storageFile, 'utf8')), { region: 'us' })
  await extensions.saveConfig('fixture-kilo', { region: 'peer' })
  await extensions.saveSecret('fixture-kilo', 'apiKey', 'peer-only-value')
  const savedSecrets = fs.readFileSync(secretsFile, 'utf8')
  const corruptSecrets = '{"values":sensitive-fixture}'
  fs.writeFileSync(secretsFile, corruptSecrets)
  try {
    await assert.rejects(() => extensions.uninstall('fixture-channel'), error =>
      /invalid extension values store/.test(error.message) && !error.message.includes('sensitive-fixture'))
    check('unreadable secrets are preserved for recovery', fs.readFileSync(secretsFile, 'utf8'), corruptSecrets)
  } finally {
    fs.writeFileSync(secretsFile, savedSecrets)
  }
  const removeFile = fs.rmSync
  fs.rmSync = (file, options) => {
    if (file === storageFile) throw Object.assign(new Error('EACCES: fixture storage removal denied'), { code: 'EACCES' })
    return removeFile(file, options)
  }
  try {
    await assert.rejects(() => extensions.uninstall('fixture-channel'), error => error.code === 'EACCES')
  } finally {
    fs.rmSync = removeFile
  }
  check('a cleanup failure keeps the install record available for retry', extensions.listInstalled().some(row => row.id === 'fixture-channel'), true)
  check('a cleanup failure keeps the package available for retry', fs.existsSync(packageDir), true)
  await extensions.uninstall('fixture-channel')
  check('uninstall removes the plugin storage and package', [fs.existsSync(storageFile), fs.existsSync(packageDir)], [false, false])
  check('uninstall preserves another plugin configuration', JSON.parse(fs.readFileSync(configFile, 'utf8')).values, { 'fixture-kilo': { region: 'peer' } })
  check('uninstall preserves another plugin secrets', JSON.parse(fs.readFileSync(secretsFile, 'utf8')).values, { 'fixture-kilo': { apiKey: 'peer-only-value' } })
  await extensions.uninstall('fixture-kilo')
  check('uninstall removes empty configuration and secrets files', [fs.existsSync(configFile), fs.existsSync(secretsFile), fs.existsSync(storageFile)], [false, false, false])
  const reinstalled = await extensions.install('fixture-channel')
  check('reinstall does not recover the old configuration', reinstalled.values, {})
  check('reinstall does not recover the old secret', reinstalled.secrets[0].hasValue, false)
  check('reinstall does not recover old local storage', await extensions.runSelfTest('fixture-channel'), { ok: true, message: 'fixture self-test' })
  await extensions.uninstall('fixture-channel')
  modelRuntime.syncExtensionCatalog()
  check('uninstall clears the lane', modelRuntime.catalog.some(row => row.channel === 'extension'), false)
  check('the seeded kilo lane is back', modelRuntime.catalog.filter(row => row.channel === 'kilo').length, 1)
}

console.log('\n=== 7.5 the soak updater: first-sight stamp, window, auto-install ===')
{
  // The automatic updater only ever installs a version this host has watched
  // soak past its supply-chain window, and only one the user left enabled.
  // Registry rollback must read "no update", never "downgrade available".
  await extensions.install('fixture-enhancement')
  const initial = registryPayload
  const offer = version => {
    registryPayload = structuredClone(initial)
    if (version === null) registryPayload.plugins = registryPayload.plugins.filter(plugin => plugin.id !== 'fixture-enhancement')
    else registryPayload.plugins.find(plugin => plugin.id === 'fixture-enhancement').version = version
    signature = crypto.sign(null, Buffer.from(stableStringify(registryPayload)), privateKey).toString('base64')
    return extensions.refreshRegistry({ force: true })
  }
  const pending = () => extensions.updatesAvailable().find(update => update.id === 'fixture-enhancement')
  await offer('1.2.0')
  const one = pending()
  check('a newer registry version is noticed with a soak clock', [one?.from, one?.to, one?.ready], ['1.1.0', '1.2.0', false])
  check('the first sight stamped the install record', typeof one?.seenAt === 'number' && one.seenAt > 0, true)
  const parked = await extensions.autoUpdate()
  check('a disabled update stays parked', parked.installed.length, 0)
  await extensions.setEnabled('fixture-enhancement', true)
  const lockPath = path.join(runtimeDataDir, 'extensions', 'installed.json')
  const oldStamp = Date.now() - 3 * 60 * 60 * 1000
  const ageOffer = () => {
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
    lock.extensions['fixture-enhancement'].updateSeen = oldStamp
    fs.writeFileSync(lockPath, JSON.stringify(lock, null, 1))
  }
  ageOffer()
  const done = await extensions.autoUpdate()
  check('a soaked, enabled update installs itself', done.installed, [{ id: 'fixture-enhancement', from: '1.1.0', to: '1.2.0' }])
  const after = extensions.listInstalled().find(item => item.id === 'fixture-enhancement')
  check('the record reads the new version, still enabled', [after?.version, after?.enabled], ['1.2.0', true])
  const audit = fs.readFileSync(path.join(runtimeDataDir, 'extensions', 'audit.jsonl'), 'utf8').trim().split('\n')
  check('the auto-update is audited', JSON.parse(audit.at(-1)).action, 'auto-update')
  const view = extensions.registryView().plugins.find(plugin => plugin.id === 'fixture-enhancement')
  check('installed at the registry version reads no update pending', view.updateAvailable, false)

  const installed = JSON.parse(fs.readFileSync(lockPath, 'utf8')).extensions['fixture-enhancement']
  check('installation consumes the entire observation', 'updateSeen' in installed || 'updateSeenVersion' in installed, false)
  await offer('1.3.0')
  const nextUpdate = pending()
  check('a second release starts a fresh soak', [nextUpdate?.from, nextUpdate?.to, nextUpdate?.ready], ['1.2.0', '1.3.0', false])
  check('the second release does not inherit the old stamp', nextUpdate?.seenAt > oldStamp + 2 * 60 * 60 * 1000, true)

  // Change the offer before installation, with no intervening write to the package.
  ageOffer()
  await offer('1.4.0')
  check('a replacement candidate starts over even before installation', pending()?.ready, false)
  ageOffer()
  await offer('1.3.0')
  check('a lower candidate above the installed release starts over too', pending()?.ready, false)
  for (const version of ['1.2.0', '1.1.0', null]) {
    ageOffer()
    await offer(version)
    check('a registry rollback or withdrawal offers no update: ' + version, pending(), undefined)
    await offer('1.3.0')
    check('a relisted candidate has to soak again after ' + version, pending()?.ready, false)
  }
  // Both hosts start their refresh and automatic update on the same tick.
  ageOffer()
  const refresh = offer('1.4.0')
  const tick = await extensions.autoUpdate()
  await refresh
  check('the tick waits for the new registry before using a mature stamp', tick, { installed: [], failed: [], checked: 0 })
  check('the tick starts a new window for the new offer', pending()?.ready, false)
  await extensions.uninstall('fixture-enhancement')
}

console.log('\n=== 8. reconciling the market never orphans a worker ===')
{
  // Every install/enable/disable/uninstall reconciles the running set. A
  // process dropped from the runtime's map without being terminated keeps its
  // own thread — no handle, no listener, unreachable — so the workers that
  // loaded and the workers told to stop must end up equal. This is the
  // regression the section exists for: reconciling once spawned fifteen
  // workers for two extensions and left nine of them running after dispose.
  await extensions.install('fixture-channel')
  await extensions.install('fixture-enhancement')
  const before = workersLoaded.size
  // The channel is already enabled and running. Re-enabling it reconciles the
  // set; a reconcile that rebuilds what it already has re-runs the module's
  // `load` and abandons the worker that was serving.
  await extensions.setEnabled('fixture-channel', true)
  check('re-enabling a running extension keeps its worker', workersLoaded.size - before, 0)
  await extensions.setEnabled('fixture-enhancement', true)
  await extensions.setEnabled('fixture-enhancement', false)
  await extensions.setEnabled('fixture-enhancement', true)
  check('the toggles still started the extension they toggled', workersLoaded.size - before, 2)
  await extensions.dispose()
  await new Promise(resolve => setTimeout(resolve, 250))
  const orphaned = [...workersLoaded].filter(worker => !workersStopped.has(worker))
  check('every worker that ever loaded was terminated', orphaned.length, 0)
  check('the run spawned workers, so the check above is not vacuous', workersLoaded.size > 0, true)
}

console.log('\n=== 9. dispose aborts in-flight fetches and keeps stopped runtimes inert ===')
{
  const disposeDir = path.join(dataDir, 'dispose-registry')
  const savedRegistry = process.env.OFM_EXTENSIONS_REGISTRY
  process.env.OFM_EXTENSIONS_REGISTRY = `http://127.0.0.1:${registryPort}/slow-registry.json`
  const beforeRequests = slowRegistryRequests
  const beforeClosed = slowRegistryClosed
  let runtime
  try {
    runtime = createExtensionRuntime({ dataDir: disposeDir, logger: { warn: () => {} }, hostVersion: '2.8.1' })
    let refreshSettled = false
    const refreshing = runtime.refreshRegistry({ force: true })
    refreshing.then(() => { refreshSettled = true }, () => { refreshSettled = true })
    const deadline = Date.now() + 5000
    while (slowRegistryRequests - beforeRequests < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    check('both in-flight registry fetches reached the slow mirror', slowRegistryRequests - beforeRequests, 2)
    const disposing = runtime.dispose()
    check('dispose is idempotent', runtime.dispose() === disposing, true)
    const settledPromptly = await Promise.race([
      refreshing.then(() => true, () => true),
      new Promise(resolve => setTimeout(() => resolve(false), 2000)),
    ])
    await disposing
    await Promise.resolve()
    check('the in-flight registry refresh rejects promptly after dispose', settledPromptly, true)
    check('dispose waits for the aborted registry refresh to settle', refreshSettled, true)
    const closeDeadline = Date.now() + 1000
    while (slowRegistryClosed - beforeClosed < 2 && Date.now() < closeDeadline) await new Promise(resolve => setTimeout(resolve, 10))
    check('the aborted registry sockets are closed', slowRegistryClosed - beforeClosed, 2)
    check('an aborted refresh writes no cache', fs.existsSync(path.join(disposeDir, 'extensions', 'registry-cache.json')), false)
    const stopped = error => /stopped/i.test(String(error?.message ?? error))
    check('the aborted refresh fails as stopped', await refreshing.then(() => false, stopped), true)
    const requestsAfterDispose = slowRegistryRequests
    check('a disposed runtime refuses new registry work', await runtime.refreshRegistry({ force: true }).then(() => false, stopped), true)
    check('a disposed runtime refuses new installs', await runtime.install('missing-extension').then(() => false, stopped), true)
    check('a disposed runtime refuses page RPCs', await runtime.pageRpc('missing-plugin', 'page', 'plugin.info').then(() => false, stopped), true)
    check('a disposed runtime serves no cover fetch', await runtime.coverImage('missing-plugin'), null)
    const stoppedCall = async run => {
      try { await run(); return false } catch (error) { return stopped(error) }
    }
    check('a disposed runtime refuses config and secret writes', [
      await stoppedCall(() => runtime.saveConfig('missing', {})),
      await stoppedCall(() => runtime.saveSecret('missing', 'key', 'value')),
    ], [true, true])
    check('a disposed runtime refuses pin, enable, rollback and uninstall mutations', [
      await stoppedCall(() => runtime.setPinnedVersion('missing', null)),
      await stoppedCall(() => runtime.setEnabled('missing', true)),
      await stoppedCall(() => runtime.rollback('missing', '1.0.0')),
      await stoppedCall(() => runtime.uninstall('missing')),
    ], [true, true, true, true])
    check('a disposed runtime refuses self-tests, builtins, pages and update scans', [
      await stoppedCall(() => runtime.runSelfTest('missing')),
      await stoppedCall(() => runtime.registerBuiltin({})),
      await stoppedCall(() => runtime.pages()),
      await stoppedCall(() => runtime.updatesAvailable()),
    ], [true, true, true, true])
    await new Promise(resolve => setTimeout(resolve, 30))
    check('a disposed runtime starts no new fetches', slowRegistryRequests, requestsAfterDispose)
  } finally {
    if (runtime) await runtime.dispose().catch(() => {})
    for (const socket of slowSockets) socket.destroy()
    if (savedRegistry === undefined) delete process.env.OFM_EXTENSIONS_REGISTRY
    else process.env.OFM_EXTENSIONS_REGISTRY = savedRegistry
  }
}

console.log('\n=== 10. dispose stops an in-flight remount/listModels and trims late workers ===')
{
  const disposeDir = path.join(dataDir, 'dispose-remount')
  const sourcesRoot = path.join(dataDir, 'local-sources')
  const origin = `http://127.0.0.1:${registryPort}`
  const makeLocalChannel = (id, source, models) => {
    const dir = path.join(sourcesRoot, id)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'main.mjs'), source)
    fs.writeFileSync(path.join(dir, 'ofm-plugin.json'), JSON.stringify({
      schemaVersion: 1, id, name: id, version: '1.0.0', type: 'channel',
      main: 'main.mjs', files: ['main.mjs'],
      permissions: { network: [origin], secrets: [], storage: false },
      ...(models ? { models } : {}),
    }))
    return dir
  }
  const alphaId = 'remount-alpha'
  const betaId = 'remount-beta'
  const alphaDir = makeLocalChannel(alphaId, `export default {
    async listModels(ctx) {
      await ctx.fetch('${origin}/slow-models')
      return [{ id: 'alpha-model', name: 'Alpha Model', contextWindow: 4096, maxOutput: 512, vision: false, reasoning: false }]
    },
    async prepareChat() { return { url: '${origin}/chat', wire: 'chat' } },
  }
  `)
  const betaDir = makeLocalChannel(betaId, `export default {
    async prepareChat() { return { url: '${origin}/chat', wire: 'chat' } },
  }
  `, [{ id: 'beta-model', name: 'Beta Model', contextWindow: 4096, maxOutput: 512, vision: false, reasoning: false }])

  const workersBefore = new Set(workersLoaded)
  let runtime
  try {
    slowModelGate = true
    runtime = createExtensionRuntime({ dataDir: disposeDir, logger: { warn: () => {} }, hostVersion: '2.8.1' })
    await runtime.installLocal({ path: alphaDir, acknowledgeUnsigned: true })
    await runtime.installLocal({ path: betaDir, acknowledgeUnsigned: true })
    check('both channel extensions mount before the race', runtime.listInstalled().filter(row => row.state === 'ready').length, 2)
    await runtime.setEnabled(betaId, false)
    const betaLoadsBefore = workerLoadIds.filter(id => id === betaId).length
    slowModelGate = false
    const requestsBefore = slowModelRequests
    const enabling = runtime.setEnabled(betaId, true)
    void enabling.catch(() => {})
    const deadline = Date.now() + 5000
    while (slowModelRequests === requestsBefore && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    check('the remount reached the in-flight listModels fetch', slowModelRequests > requestsBefore, true)
    const loadsAtDispose = workerLoadIds.length
    const disposing = runtime.dispose()
    check('dispose is idempotent while remount is in flight', runtime.dispose() === disposing, true)
    await disposing
    await enabling.then(() => true, () => true)
    await new Promise(resolve => setTimeout(resolve, 150))
    check('no second channel worker starts after dispose', workerLoadIds.slice(loadsAtDispose).filter(id => id === betaId).length, 0)
    check('the second channel never reloads after the disposed remount', workerLoadIds.filter(id => id === betaId).length, betaLoadsBefore)
    check('no extension state is resurrected after dispose', runtime.listInstalled().map(row => [row.id, row.state]), [[alphaId, 'stopped'], [betaId, 'stopped']])
    check('the disposed runtime serves no catalog rows', runtime.catalog, [])
    const orphaned = [...workersLoaded].filter(worker => !workersBefore.has(worker) && !workersStopped.has(worker))
    check('no worker from the disposed remount is left running', orphaned.length, 0)
    const closeDeadline = Date.now() + 1000
    while (slowModelSockets.size > 0 && Date.now() < closeDeadline) await new Promise(resolve => setTimeout(resolve, 10))
    check('the in-flight remount fetch socket is closed', slowModelSockets.size, 0)
    const secondDispose = runtime.dispose()
    check('the second dispose returns the same idle promise', secondDispose === disposing, true)
    check('the second dispose resolves cleanly', await secondDispose.then(() => true, () => false), true)
  } finally {
    if (runtime) await runtime.dispose().catch(() => {})
    for (const socket of slowModelSockets) socket.destroy()
    slowModelGate = true
  }
}

server.close()
upstream.close()
stores.dispose()
fs.rmSync(dataDir, { recursive: true, force: true })

console.log(failures === 0 ? '\nall extension checks passed' : `\n${failures} extension check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1

// The verdict is on stdout and the workers are terminated; Node's worker
// teardown on Windows can wedge the loop at exit (libuv handle race), so the
// script leaves synchronously instead of draining it.
process.exit(process.exitCode)
