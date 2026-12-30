/**
 * Offline matrix against four real npm archives, never npm install.
 * node --test scripts/dsh-kernel-contract-test.mjs
 * Archives: .verify/dsh-kernel/dsh-llm-{0.2.2-rc.5,0.3.0-rc.1,0.4.0-alpha.1,0.4.0-rc.1,0.4.0-rc.2,0.4.1-alpha.1}.tgz
 * Cordis effects/IPC and dsh-error are minimal host contracts; see architecture.md.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { registerHooks } from 'node:module'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { FreeModelAdapter, ROUTE_MAIN, ROUTE_REGION, createAccountChannelBridge } from '../src/adapter.js'
import { callRoute } from './lib/fake-kernel.mjs'
import { createKernelHost } from './lib/dsh-kernel-host.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const archiveRoot = path.join(root, '.verify', 'dsh-kernel')
fs.mkdirSync(archiveRoot, { recursive: true })
const scratch = fs.mkdtempSync(path.join(archiveRoot, 'contracts-'))
const versions = {
  '0.2.2-rc.5': '3ec97fce9c4f53404277cedcc192c8dc0205c94fcb4d8a87672f44f1b56e13f7',
  '0.3.0-rc.1': 'c613d628ee856e580518ddfd750849dea909c47fbc5c80416e5eeb24b586adae',
  '0.4.0-alpha.1': '031e2e4ce3ec168aad3f75a888e8984e6b3aea468db156d03ae216f5e7b38e4d',
  '0.4.0-rc.1': '69a4e858268bcc602545144f3fdebb0982248585beacabe36468e7b38b513b6e',
  '0.4.0-rc.2': '05ee454f8e5671a4f18fa9017b5e6e46e7c6c37ce0bd17048fb0016ef4dd4875',
  '0.4.1-alpha.1': '126eea85bd381ab29493220d431d7f98717f2edbbda47175ee2396f4bdbbc5f8',
}
const originalFetch = globalThis.fetch
globalThis.fetch = async () => { throw new Error('kernel contract tests prohibit network access') }
const environmentNames = ['DSH_HOME', 'DSH_CHANNEL_PACK_STATE_DIR', 'DSH_OPENAI_GATEWAY_ENABLED', 'QODER_MACHINE_TOKEN_PATH', 'QODER_RUNTIME_INFO']
const originalEnvironment = Object.fromEntries(environmentNames.map(key => [key, process.env[key]]))
const packKernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
// The installed development dependencies do not include dsh-error. The tested
// LlmRuntime/LlmAdapter/stream code is unchanged; only its external error base
// is supplied by this tiny shim. Never substitute the kernel being tested.
const errorShim = `data:text/javascript,${encodeURIComponent(`
export class HarnessError extends Error {
  constructor(message, code, options) { super(message, options); this.code = code }
}`)}`
let currentKernel
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (specifier === '@deepseek-ai/dsh-error') return { url: errorShim, shortCircuit: true }
  if (specifier.includes('/vendor/channel-pack/pack.js')) {
    const url = new URL(specifier, context.parentURL)
    url.searchParams.set('kernel-contract', currentKernel)
    return { url: url.href, shortCircuit: true }
  }
  if (context.parentURL?.includes('/vendor/channel-pack/pack.js') && specifier.startsWith('@deepseek-ai/')) {
    return { url: specifier === '@deepseek-ai/dsh-llm' ? currentKernel : packKernel, shortCircuit: true }
  }
  return next(specifier, context)
} })

function unpack(version) {
  const archive = path.join(archiveRoot, `dsh-llm-${version}.tgz`)
  assert.ok(fs.existsSync(archive), `Missing offline archive: ${archive}`)
  assert.equal(createHash('sha256').update(fs.readFileSync(archive)).digest('hex'), versions[version])
  const listing = spawnSync('tar', ['-tf', archive], { encoding: 'utf8', windowsHide: true })
  assert.equal(listing.status, 0, listing.stderr)
  for (const entry of listing.stdout.trim().split(/\r?\n/)) {
    assert.match(entry, /^package\//)
    assert.doesNotMatch(entry, /(?:^|\/)\.\.(?:\/|$)|\\/)
  }
  const destination = path.join(scratch, version)
  fs.mkdirSync(destination)
  const extracted = spawnSync('tar', ['-xf', archive, '-C', destination], { encoding: 'utf8', windowsHide: true })
  assert.equal(extracted.status, 0, extracted.stderr)
  return path.join(destination, 'package')
}

const catalog = [{ id: 'contract-model', name: 'Contract model', contextWindow: 131072, maxOutput: 8192 }]
function adapter() {
  const instance = new FreeModelAdapter({
    state: () => ({ catalog, membership: { [ROUTE_MAIN]: ['contract-model'] }, settings: {} }),
    recordUsage() {},
  })
  // Dispatch remains the real FreeModelAdapter.stream/prepareCall path. Only
  // the upstream generator is synthetic so no credential/network is required.
  instance.runStream = async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'offline contract' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'offline contract' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  return instance
}

test('peer metadata keeps legacy pins and accepts all supported kernel lines', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'))
  for (const name of ['llm', 'commands', 'credentials']) {
    const key = `@deepseek-ai/dsh-${name}`
    assert.ok(pkg.peerDependencies[key].includes('^0.2.2-rc.1'))
    assert.ok(pkg.peerDependencies[key].includes('^0.3.0-rc.1'))
    assert.ok(pkg.peerDependencies[key].includes('^0.4.0-alpha.1'))
    assert.ok(pkg.peerDependencies[key].includes('^0.4.1-alpha.1'))
    assert.equal(lock.packages[''].peerDependencies[key], pkg.peerDependencies[key])
  }
  for (const [name, range] of [['cordis', '^4.0.2 || ^4.3.1-alpha.1'], ['schemastery', '^3.18.4 || ^3.21.1-alpha.1']]) {
    const key = `@deepseek-ai/${name}`
    assert.equal(pkg.peerDependencies[key], range)
    assert.equal(lock.packages[''].peerDependencies[key], range)
  }
  assert.equal(pkg.devDependencies['dsh-llm-legacy'], 'npm:@deepseek-ai/dsh-llm@0.1.5-rc.2')
  assert.equal(lock.packages[''].devDependencies['dsh-llm-legacy'], pkg.devDependencies['dsh-llm-legacy'])
  assert.deepEqual(pkg.overrides['dsh-llm-legacy'], {
    '@deepseek-ai/dsh-brand': '0.1.5-rc.2', '@deepseek-ai/dsh-timeout': '0.1.5-rc.2',
    '@deepseek-ai/dsh-typert-protocol': '0.1.5-rc.2', '@deepseek-ai/dsh-util-crypto': '0.1.5-rc.2',
    '@deepseek-ai/dsh-util-values': '0.1.5-rc.2',
  })
})

for (const version of Object.keys(versions)) {
  const alpha = version === '0.4.1-alpha.1'
  const namespaced = version.startsWith('0.4.0-rc.') || alpha
  const archive = `dsh-llm-${version}.tgz`
  const skip = fs.existsSync(path.join(archiveRoot, archive)) ? false : `missing ${archive}`
  test(`${version}: real package contracts and structural adapter lifecycle`, { skip }, async t => {
    const directory = unpack(version)
    const pkg = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'))
    currentKernel = pathToFileURL(path.join(directory, 'lib', 'index.js')).href
    const kernel = await import(currentKernel)
    const host = createKernelHost({ LlmRuntime: kernel.LlmRuntime, home: scratch })
    t.after(() => host.close())
    assert.equal(pkg.version, version)
    for (const entry of ['.', './types', './message', './assistant-stream', './remote', './typert']) {
      assert.ok(fs.existsSync(path.join(directory, pkg.exports[entry].types)))
      assert.ok(fs.existsSync(path.join(directory, pkg.exports[entry].default)))
    }
    assert.equal(Boolean(pkg.exports['./brand']), version === '0.2.2-rc.5')
    assert.equal(typeof kernel.normalizeApiKey, version === '0.2.2-rc.5' ? 'function' : 'undefined')
    assert.equal(typeof kernel.assertUsableApiKey, version === '0.2.2-rc.5' ? 'function' : 'undefined')
    const messages = await import(pathToFileURL(path.join(directory, pkg.exports['./message'].default)).href)
    if (version !== '0.2.2-rc.5') {
      assert.equal(messages.extractTextContent([{ type: 'text', text: 'offline' }, { type: 'text', text: ' contract' }]), 'offline contract')
      assert.equal(typeof messages.uniqueRequestImageRefs, 'function')
    }
    if (namespaced) {
      assert.equal(pkg.peerDependencies['@deepseek-ai/cordis'], alpha ? '~4.3.1-alpha.1' : '~4.3.0')
      assert.equal(pkg.dependencies['@deepseek-ai/schemastery'], alpha ? '~3.21.1-alpha.1' : '~3.21.0')
      const types = fs.readFileSync(path.join(directory, pkg.exports['./types'].types), 'utf8')
      assert.match(types, /export type .*ContextFormed.*SystemMessage/)
      assert.match(types, /export type .*LlmCallConfig/)
      assert.equal((await import(pathToFileURL(path.join(directory, pkg.exports['./types'].default)).href)).LlmRuntime, undefined)
    }
    const instance = adapter()
    for (const method of Object.getOwnPropertyNames(kernel.LlmAdapter.prototype).filter(name => name !== 'constructor')) {
      assert.equal(typeof instance[method], 'function', `structural adapter must supply ${method}`)
    }
    assert.equal(instance instanceof kernel.LlmAdapter, false)
    let notifications = 0
    host.ctx.on('llm/adapters-updated', () => notifications++)
    const registration = host.llm.registerAdapter([ROUTE_MAIN, ROUTE_REGION], instance)
    assert.equal(notifications, 1)
    assert.equal(host.llm.listProviders().length, 2)
    const image = { width: 100, height: 80, bytes: 2048 }
    const target = host.llm.imageRequestTarget(ROUTE_MAIN, 'contract-model', image)
    const expectedTarget = kernel.LlmAdapter.prototype.imageRequestTarget(ROUTE_MAIN, 'contract-model', image)
    for (const [key, value] of Object.entries(expectedTarget)) assert.equal(target[key], value, key)
    assert.equal(host.llm.imageRequestPricing(ROUTE_MAIN, 'contract-model').priceImages([{}])[0].visualTokens, 1024)
    assert.equal((await host.llm.listModels(ROUTE_MAIN))[0].id, 'contract-model')
    assert.equal((await host.llm.resolveModelInfo(ROUTE_MAIN, 'contract-model')).context.contextWindow, 131072)
    assert.equal((await host.llm.resolveModelInfo(ROUTE_MAIN, 'missing')).context, undefined)
    const noWindow = { id: 'undisclosed-vision', name: 'Undisclosed', vision: true, declaredMetadata: true }
    catalog.push(noWindow)
    try {
      const unknown = await host.llm.resolveModelInfo(ROUTE_MAIN, noWindow.id)
      assert.equal(unknown.context, undefined)
      assert.deepEqual(unknown.inputModalities, ['text', 'image'])
    } finally { catalog.pop() }
    if (version !== '0.2.2-rc.5') assert.equal(await host.llm.isModelInCatalog(ROUTE_MAIN, 'contract-model'), true)
    const prepared = await host.llm.prepareCall({ provider: ROUTE_MAIN, model: 'contract-model' })
    const chunks = await Array.fromAsync(prepared.stream({ ...prepared.config, messages: [] }))
    assert.equal(chunks.find(chunk => chunk.type === 'text-delta')?.text, 'offline contract')
    assert.equal(chunks.at(-1).reason.kind, 'stop')
    const streamModule = await import(pathToFileURL(path.join(directory, pkg.exports['./assistant-stream'].default)).href)
    const accumulator = new streamModule.AssistantStreamAccumulator()
    const timed = chunks.map((chunk, index) => ({ time: index + 1, chunk }))
    for (const value of timed) accumulator.push(value)
    assert.deepEqual(streamModule.expandAssistantStream(accumulator.snapshot()), timed)
    registration.replace([ROUTE_MAIN])
    assert.equal(notifications, 2)
    assert.equal(host.llm.listProviders().length, 1)
    registration()
    assert.equal(notifications, 3)
    assert.deepEqual(host.llm.listProviders(), [])
    assert.throws(() => registration.replace([ROUTE_MAIN]), { code: 'REGISTRATION_DISPOSED' })
  })

  test(`${version}: plugin loads with scoped services, delayed web/commands/credentials and the real channel pack`, { skip }, async t => {
    const directory = path.join(scratch, version, 'package')
    currentKernel = pathToFileURL(path.join(directory, 'lib', 'index.js')).href
    const kernel = await import(currentKernel)
    const home = path.join(scratch, `home-${version}`)
    fs.mkdirSync(path.join(home, 'our-free-model'), { recursive: true })
    fs.writeFileSync(path.join(home, 'our-free-model', 'settings.json'), JSON.stringify({ enabled: false, magpieEnabled: false, forward: { enabled: false } }))
    process.env.DSH_HOME = home
    process.env.DSH_CHANNEL_PACK_STATE_DIR = home
    process.env.DSH_OPENAI_GATEWAY_ENABLED = '0'
    process.env.QODER_MACHINE_TOKEN_PATH = path.join(home, 'fixture-machine-token.json')
    process.env.QODER_RUNTIME_INFO = path.join(home, 'missing-runtime.exe')
    const host = createKernelHost({ LlmRuntime: kernel.LlmRuntime, home, plugin: true, namespaced })
    t.after(() => host.close())
    // Cordis 4.2.2-alpha.3 already used colons but lacked reflect.namespace.
    // Cover its published key here and the RC's delayed publication below.
    const key = version.startsWith('0.4.') ? 'connection:authentication' : 'connection.authentication'
    if (version === '0.4.0-alpha.1') host.mount(key, {})
    const { apply, inject } = await import('../index.js')
    assert.deepEqual(inject, ['llm'])
    apply(host.ctx, { distribution: 'managed' })
    assert.equal(host.llm.listProviders().length, 2, 'optional services must not block the model lane')
    const webRoutes = []
    host.mount('webServer', { register(route) { webRoutes.push(route); return () => webRoutes.splice(webRoutes.indexOf(route), 1) } })
    assert.equal(webRoutes.length, 2)
    assert.throws(() => host.ctx.webServer, /without inject/)
    assert.throws(() => host.ctx.loader, /without inject/)
    const api = webRoutes.find(route => route.kind === 'prefix')
    const summary = () => callRoute(api.handler, 'GET', '/api/our-free-model/summary')
    assert.equal((await summary()).status, 200, 'missing optional loader must not break the settings API')
    assert.deepEqual(host.injections.filter(names => names.includes('connection')), [['connection', key]])
    if (!host.services.has(key)) host.mount(key, {})
    host.mount('connection', { admit: () => ({ rejection: 401 }) })
    assert.equal((await summary()).status, 401)
    const commands = new Map(), credentialReads = []
    host.mount('commands', { register(definition) {
      commands.set(definition.name, definition)
      return () => commands.delete(definition.name)
    } })
    let mounted = false
    // The shipped pack currently declares commands without registering any.
    // This explicit host consumer verifies command plumbing, not a product
    // slash command or a desktop command runtime implementation.
    host.ctx.inject(['commands', 'credentials'], scoped => {
      scoped.effect(() => scoped.commands.register({ name: 'ofm-contract', description: 'offline fixture', handler() {} }))
      mounted = true
    })
    assert.equal(mounted, false)
    host.mount('credentials', {
      resolve: async ref => { credentialReads.push(ref); return undefined },
      describe: async () => undefined,
      set: async () => { throw new Error('credential writes are forbidden') },
      unset: async () => { throw new Error('credential deletion is forbidden') },
    })
    assert.equal(mounted, true)
    assert.equal(commands.size, 1)
    // Let loadChannelPack's real dynamic import and account-pool startup settle.
    for (let tick = 0; tick < 100 && !host.services.has('accountPool'); tick++) await new Promise(resolve => setImmediate(resolve))
    assert.ok(host.services.has('accountPool'), host.logs.join('\n'))
    assert.throws(() => host.ctx.accountPool, /without inject/)
    assert.equal(typeof host.ctx.get('accountPool').listAllAccounts, 'function')
    assert.ok(host.llm.listProviders().some(provider => provider.id === 'trae'))
    assert.ok(host.llm.adapters.get('trae').adapter instanceof kernel.LlmAdapter, 'channel pack must import the kernel version under test')
    const bridge = createAccountChannelBridge(host.llm, () => {}, () => host.ctx.get('accountPool').listAllAccounts())
    await bridge.refresh()
    // A real TRAE request must use the credential service and fail before any
    // upstream request when its fixture credential is absent.
    const denied = await Array.fromAsync(host.llm.stream({ provider: 'trae', model: 'auto', messages: [] }))
    assert.equal(denied.at(-1)?.reason?.failure?.code, 'MISSING_CREDENTIAL')
    assert.ok(credentialReads.includes('TRAE_ACCESS_TOKEN'), 'TRAE must resolve its declared credential reference')
    // #1392: exercise the mounted plugin with the real kernel's prepareCall path.
    // The only credentials and responses are in-memory fixtures.
    const credentials = host.services.get('credentials')
    const resolve = credentials.resolve
    const offline = globalThis.fetch
    const calls = []
    let limit = false
    try {
      credentials.resolve = async ref => ref === 'TRAE_ACCESS_TOKEN' ? { value: JSON.stringify({
        access_token: 'fixture', uid: 'fixture', device_id: 'fixture', machine_id: 'fixture',
      }) } : resolve(ref)
      globalThis.fetch = async (url, init) => {
        if (!new URL(url).pathname.endsWith('_chat')) return offline(url, init)
        calls.push(JSON.parse(init.body))
        if (limit) return Response.json({ code: 4011, message: 'slow down' }, { status: 403, headers: { 'Retry-After': '45' } })
        const frame = (event, data) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'
        const first = calls.length === 1
        return new Response(frame('output', first ? { reasoning_content: 'fixture draft' } : { response: 'fixture answer' })
          + frame('token_usage', { prompt_tokens: 60, completion_tokens: first ? 16_000 : 4, reasoning_tokens: first ? 16_000 : 0 })
          + frame('done', { finish_reason: 'stop' }), { headers: { 'content-type': 'text/event-stream' } })
      }
      const prepared = await host.llm.prepareCall({ provider: 'trae', model: 'deepseek-v4.1-flash-1214', maxTokens: 32_000 })
      const chunks = await Array.fromAsync(prepared.stream({ ...prepared.config, messages: [
        { role: 'user', content: [{ type: 'text', text: 'question' }] },
      ] }))
      assert.deepEqual(calls.map(call => call.max_tokens), [32_000, 8192], JSON.stringify(chunks.at(-1)))
      assert.notDeepEqual(calls[0].messages, calls[1].messages)
      assert.equal(chunks.find(row => row.type === 'text-delta')?.text, 'fixture answer')
      assert.deepEqual(chunks.filter(row => row.type === 'usage').map(row => row.usage.outputTokens), [16_004])
      assert.deepEqual(chunks.filter(row => row.type === 'finish').map(row => row.reason.kind), ['stop'])
      limit = true
      const denied = await Array.fromAsync(host.llm.stream({ provider: 'trae', model: 'deepseek-v4.1-flash-1214', messages: [] }))
      assert.equal(calls.length, 3, 'a rate refusal must not trigger another continuation or token refresh')
      assert.equal(denied.at(-1).reason.failure.code, 'RATE_LIMIT')
      assert.equal(denied.at(-1).reason.failure.status, 403, 'preserve the original HTTP status from the kernel error')
      assert.equal(denied.at(-1).reason.failure.providerRetryAfterMs, 45_000)
      // Exercise the generated pack, including a cache-only prefix before the final prompt count.
      for (const [frames, hit] of [
        [[{ prompt_tokens: 20, completion_tokens: 5, cache_read_input_tokens: 10,
          prompt_tokens_details: { cached_tokens: 30 }, usage: { cache_read_input_tokens: 10 } }], 10],
        [[{ cache_read_input_tokens: 10 }, { cache_read_input_tokens: 15 }, { prompt_tokens: 20, completion_tokens: 5 }], 15],
      ]) {
        let requests = 0
        globalThis.fetch = async (url, init) => {
          if (!new URL(url).pathname.endsWith('_chat')) return offline(url, init)
          requests++
          const frame = (event, data) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'
          return new Response(frame('output', { response: 'answer' }) + frames.map(row => frame('token_usage', row)).join('')
            + frame('done', { finish_reason: 'stop' }), { headers: { 'content-type': 'text/event-stream' } })
        }
        const chunks = await Array.fromAsync(host.llm.stream({ provider: 'trae', model: 'deepseek-v4.1-flash-1214', messages: [] }))
        assert.equal(requests, 1)
        assert.equal(chunks.at(-1).reason.kind, 'stop')
        assert.deepEqual(chunks.filter(row => row.type === 'usage').map(({ usage }) =>
          [usage.inputTokens, usage.cacheReadTokens ?? 0, usage.outputTokens, usage.totalTokens]), [[20 - hit, hit, 5, 25]])
      }
      for (const model of ['glm-5', 'deepseek-v4.1-flash-1214']) {
        for (const prefix of [{ response: 'partial' }, { tool_calls: [{ index: 0, id: 'fixture', function: { name: 'read', arguments: '{}' } }] }]) {
          let requests = 0
          globalThis.fetch = async (url, init) => {
            if (!new URL(url).pathname.endsWith('_chat')) return offline(url, init)
            requests++
            return new Response('event: output\ndata: ' + JSON.stringify(prefix)
              + '\n\nevent: error\ndata: {"msg":"HTTP 429 Too Many Requests"}\n\n', { headers: { 'content-type': 'text/event-stream' } })
          }
          const call = await host.llm.prepareCall({ provider: 'trae', model, maxTokens: 32_000 })
          const chunks = await Array.fromAsync(call.stream({ ...call.config, messages: [] }))
          const failure = chunks.at(-1).reason.failure
          assert.equal(failure.code, 'STREAM_CUT')
          assert.equal(kernel.resolveRetryPolicy(undefined, 'trae').retryableCodes.includes(failure.code), false)
          assert.equal(requests, 1)
        }
      }
    } finally { credentials.resolve = resolve; globalThis.fetch = offline }
    assert.equal(host.logs.some(line => /without inject|an llm\/adapters-updated listener failed|free-channel pack unavailable/.test(line)), false, host.logs.join('\n'))
    bridge.dispose()
    await host.close()
    assert.equal(commands.size, 0)
    assert.equal(webRoutes.length, 0)
  })
}

test.after(() => {
  hooks.deregister()
  globalThis.fetch = originalFetch
  for (const key of environmentNames) {
    if (originalEnvironment[key] === undefined) delete process.env[key]
    else process.env[key] = originalEnvironment[key]
  }
  const relative = path.relative(archiveRoot, scratch)
  assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'cleanup must stay inside the verification directory')
  fs.rmSync(scratch, { recursive: true, force: true })
})
