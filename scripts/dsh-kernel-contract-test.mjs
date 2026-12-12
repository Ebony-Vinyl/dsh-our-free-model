/**
 * Offline matrix against the two real npm archives, never npm install.
 * node --test scripts/dsh-kernel-contract-test.mjs
 * Archives: .verify/dsh-kernel/dsh-llm-{0.2.2-rc.5,0.3.0-rc.1}.tgz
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
import { createKernelHost } from './lib/dsh-kernel-host.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const archiveRoot = path.join(root, '.verify', 'dsh-kernel')
fs.mkdirSync(archiveRoot, { recursive: true })
const scratch = fs.mkdtempSync(path.join(archiveRoot, 'contracts-'))
const versions = {
  '0.2.2-rc.5': '3ec97fce9c4f53404277cedcc192c8dc0205c94fcb4d8a87672f44f1b56e13f7',
  '0.3.0-rc.1': 'c613d628ee856e580518ddfd750849dea909c47fbc5c80416e5eeb24b586adae',
}
const archivesPresent = Object.keys(versions).every(version => fs.existsSync(path.join(archiveRoot, `dsh-llm-${version}.tgz`)))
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

test('peer metadata keeps legacy pins and accepts both supported kernel lines', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'))
  for (const name of ['llm', 'commands', 'credentials']) {
    const key = `@deepseek-ai/dsh-${name}`
    assert.ok(pkg.peerDependencies[key].includes('^0.2.2-rc.1'))
    assert.ok(pkg.peerDependencies[key].includes('^0.3.0-rc.1'))
    assert.equal(lock.packages[''].peerDependencies[key], pkg.peerDependencies[key])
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
  test(`${version}: real package contracts and structural adapter lifecycle`, { skip: archivesPresent ? false : 'offline kernel archives are absent' }, async t => {
    const directory = unpack(version)
    const pkg = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'))
    currentKernel = pathToFileURL(path.join(directory, 'lib', 'index.js')).href
    const kernel = await import(currentKernel)
    const host = createKernelHost({ LlmRuntime: kernel.LlmRuntime, home: scratch })
    t.after(() => host.close())
    const type = file => fs.readFileSync(path.join(directory, 'lib', file), 'utf8')
    assert.equal(pkg.version, version)
    for (const entry of ['.', './types', './message', './assistant-stream', './remote', './typert']) {
      assert.ok(fs.existsSync(path.join(directory, pkg.exports[entry].types)))
      assert.ok(fs.existsSync(path.join(directory, pkg.exports[entry].default)))
    }
    assert.equal(Boolean(pkg.exports['./brand']), version === '0.2.2-rc.5')
    assert.equal(typeof kernel.normalizeApiKey, version === '0.2.2-rc.5' ? 'function' : 'undefined')
    assert.equal(typeof kernel.assertUsableApiKey, version === '0.2.2-rc.5' ? 'function' : 'undefined')
    const messages = await import(pathToFileURL(path.join(directory, pkg.exports['./message'].default)).href)
    if (version === '0.3.0-rc.1') {
      assert.equal(messages.extractTextContent([{ type: 'text', text: 'offline' }, { type: 'text', text: ' contract' }]), 'offline contract')
      assert.equal(typeof messages.uniqueRequestImageRefs, 'function')
    }
    assert.match(type('types/index.d.ts'), /registerAdapter\(providers: string\[\], adapter: LlmAdapter\)/)
    assert.match(type('types/types.d.ts'), /interface GenerateOptions/)
    assert.match(type('types/message.d.ts'), /interface SystemPromptMessageSource/)
    assert.match(type('types/assistant-stream.d.ts'), /class AssistantStreamAccumulator/)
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
    if (version === '0.3.0-rc.1') assert.equal(await host.llm.isModelInCatalog(ROUTE_MAIN, 'contract-model'), true)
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

  test(`${version}: plugin loads with scoped services, delayed web/commands/credentials and the real channel pack`, { skip: archivesPresent ? false : 'offline kernel archives are absent' }, async t => {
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
    const host = createKernelHost({ LlmRuntime: kernel.LlmRuntime, home, plugin: true })
    t.after(() => host.close())
    const { apply, inject } = await import('../index.js')
    assert.deepEqual(inject, ['llm'])
    apply(host.ctx, { distribution: 'managed' })
    assert.equal(host.llm.listProviders().length, 2, 'optional services must not block the model lane')
    const webRoutes = []
    host.mount('webServer', { register(route) { webRoutes.push(route); return () => webRoutes.splice(webRoutes.indexOf(route), 1) } })
    assert.equal(webRoutes.length, 2)
    assert.throws(() => host.ctx.webServer, /without inject/)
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
