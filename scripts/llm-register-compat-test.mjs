/**
 * Adapter registration ownership across plugin-fiber reloads (#1444).
 *
 * dsh-llm stores each registration on the llm service's root effect and returns
 * a disposer handle. The channel pack must keep that handle, release its own
 * predecessor before re-registering, and ignore a late disposer from an older
 * fiber so it cannot delete the successor's routes.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'
import ts from 'typescript'

const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url)
const rootPath = fileURLToPath(sourceRoot)
const stub = code => `data:text/javascript,${encodeURIComponent(code)}`
const stubs = new Map([
  ['./dead-model-store.js', stub('export function withDeadModelPruning(_id, target) { return target }')],
  ['./token-ledger.js', stub('export function recordTokenUsage() {} export function peekLedgerAccount() { return undefined }')],
  ['./openai-gateway/channel.js', stub('export function channelOfOptions() { return undefined }')],
])

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(sourceRoot.href) && stubs.has(specifier)) {
      return { url: stubs.get(specifier), shortCircuit: true }
    }
    if (context.parentURL?.startsWith(sourceRoot.href) && specifier.endsWith('.js')) {
      const tsUrl = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL)
      if (fs.existsSync(fileURLToPath(tsUrl))) return { url: tsUrl.href, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (!url.startsWith(sourceRoot.href) || !url.endsWith('.ts')) return nextLoad(url, context)
    const source = fs.readFileSync(fileURLToPath(url), 'utf8')
    return {
      format: 'module',
      shortCircuit: true,
      source: ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        fileName: fileURLToPath(url),
      }).outputText,
    }
  },
})

class FakeLlm {
  constructor() { this.adapters = new Map(); this.disposals = 0 }
  registerAdapter(providers, adapter) {
    for (const provider of providers) {
      if (this.adapters.has(provider)) {
        throw Object.assign(new Error(`an adapter for provider "${provider}" is already registered`), { code: 'DUPLICATE_ADAPTER' })
      }
    }
    for (const provider of providers) this.adapters.set(provider, adapter)
    const owned = new Set(providers)
    return () => {
      this.disposals += 1
      // Match dsh-llm: the disposer deletes by provider name. This is exactly
      // why a late old disposer must never run after the successor registers.
      for (const provider of owned) this.adapters.delete(provider)
      owned.clear()
    }
  }
}
const adapter = label => ({ label, async *stream() { yield { label } } })
const owner = () => {
  const effects = []
  return { effects, ctx: { effect(run, _label) { effects.push(run()); return effects.at(-1) } } }
}

try {
  const { registerAdapterIdempotent } = await import('../vendor/channel-pack/src/llm-register-compat.ts')
  let checks = 0
  const check = (name, run) => { run(); checks += 1; console.log(`ok ${checks} - ${name}`) }

  check('a first registration is stored and disposed with its owner fiber', () => {
    const llm = new FakeLlm(), first = adapter('first'), ctx = owner()
    registerAdapterIdempotent(llm, ['trae'], first, undefined, undefined, ctx.ctx)
    assert.equal(llm.adapters.get('trae').label, 'first')
    assert.equal(ctx.effects.length, 1)
    ctx.effects[0]()
    assert.equal(llm.adapters.has('trae'), false)
  })

  check('a reload takes over the route and a late old disposer cannot delete it', () => {
    const llm = new FakeLlm()
    const old = owner(), next = owner()
    registerAdapterIdempotent(llm, ['trae'], adapter('old'), undefined, undefined, old.ctx)
    registerAdapterIdempotent(llm, ['trae'], adapter('new'), undefined, undefined, next.ctx)
    assert.equal(llm.adapters.get('trae').label, 'new')
    assert.equal(llm.disposals, 1, 'the old handle is released synchronously before re-registering')
    old.effects[0]() // old fiber's delayed async disposal
    assert.equal(llm.adapters.get('trae').label, 'new', 'the old disposer must be inert after takeover')
    next.effects[0]()
    assert.equal(llm.adapters.has('trae'), false)
  })

  check('a multi-provider handle is released once before the replacement registers', () => {
    const llm = new FakeLlm(), ctx = owner()
    registerAdapterIdempotent(llm, ['a', 'b'], adapter('old'), undefined, undefined, ctx.ctx)
    registerAdapterIdempotent(llm, ['a'], adapter('new'), undefined, undefined, owner().ctx)
    assert.equal(llm.adapters.get('a').label, 'new')
    assert.equal(llm.adapters.has('b'), false)
    assert.equal(llm.disposals, 1)
  })

  check('a duplicate owned by another plugin is never stolen', () => {
    const llm = new FakeLlm(), warnings = []
    const foreign = adapter('foreign')
    llm.adapters.set('x', foreign)
    const result = registerAdapterIdempotent(llm, ['x'], adapter('ours'), message => warnings.push(message))
    assert.equal(result, undefined)
    assert.equal(llm.adapters.get('x'), foreign)
    assert.equal(llm.disposals, 0)
    assert.match(warnings[0], /非 OFM 当前注册表/)
  })

  check('a dead owner fiber rolls back the just-created route', () => {
    const llm = new FakeLlm()
    for (const code of ['INACTIVE_EFFECT', 'NOT_LIVE', 'DISPOSED']) {
      const error = Object.assign(new Error(code), { code, name: code === 'INACTIVE_EFFECT' ? 'CordisError' : 'FiberError' })
      const dead = { effect() { throw error } }
      assert.throws(() => registerAdapterIdempotent(llm, ['zcode'], adapter('dead-owner'), undefined, undefined, dead), e => e === error)
    }
    assert.equal(llm.adapters.has('zcode'), false)
  })

  check('non-duplicate registration failures still propagate', () => {
    const llm = new FakeLlm()
    llm.registerAdapter = () => { throw new TypeError('schema is broken') }
    assert.throws(() => registerAdapterIdempotent(llm, ['qoder'], adapter('broken')), /schema is broken/)
  })

  console.log(`llm-register-compat: ${checks}/${checks} checks passed`)
} finally {
  hooks.deregister()
}