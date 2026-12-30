/**
 * 离线验证 #469：provider 作用域枚举、只增不减合并、通过真实 ConfigEditor 契约
 * 应用到有效配置并触发 Loader/运行时更新、用户按钮入口与打包产物。
 * 不访问网络、不触碰用户 profile。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const savedFetch = globalThis.fetch
let networkCalls = 0
globalThis.fetch = async () => {
  networkCalls++
  throw new Error('subagent allowlist tests must remain offline')
}

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
    if (context.parentURL?.startsWith(sourceRoot) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
    }
    return next(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith(sourceRoot) && url.endsWith('.ts')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: ts.transpileModule(fs.readFileSync(fileURLToPath(url), 'utf8'), {
          fileName: fileURLToPath(url),
          compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
        }).outputText,
      }
    }
    return nextLoad(url, context)
  },
})

const settle = () => new Promise(resolve => setImmediate(resolve))

try {
  const allowlist = await import('../vendor/channel-pack/src/subagent-allowlist.ts')
  const { registerChannelPackRpc } = await import('../vendor/channel-pack/src/channel-pack-rpc.ts')
  const {
    SUBAGENT_SETTINGS_ID,
    SubagentAllowlistError,
    applySubagentAllowlist,
    buildSubagentAllowlistPlan,
    collectRegisteredSubagentRoutes,
    subagentRouteProviderScope,
    validateSubagentAllowlistConfig,
  } = allowlist

  const fixed = { provider: 'trae', model: 'auto' }
  for (const enabled of [true, false]) {
    for (const flag of [{}, { allowParentModel: undefined }, { allowParentModel: true }, { allowParentModel: false }]) {
      for (const defaults of [{}, { defaultModel: undefined }, { defaultModel: fixed }]) {
        for (const allowedModels of [[], [fixed]]) {
          const input = { enabled, ...flag, ...defaults, allowedModels }
          const validate = () => validateSubagentAllowlistConfig(input)
          if (enabled && flag.allowParentModel === undefined && !allowedModels.length) {
            assert.throws(validate, /empty allowedModels/)
          } else {
            assert.deepEqual(validate(), JSON.parse(JSON.stringify(input)))
          }
        }
      }
    }
  }
  for (const selection of [
    {}, { allowParentModel: undefined, defaultModel: undefined },
    { allowParentModel: false }, { defaultModel: fixed },
    { allowParentModel: true, defaultModel: fixed },
  ]) {
    const current = { enabled: true, allowedModels: [fixed], ...selection }
    const plan = buildSubagentAllowlistPlan({
      inheritedConfig: { allowParentModel: true, defaultModel: { provider: 'other', model: 'lower' } },
      overrideConfig: current,
      discoveredRoutes: [],
    })
    assert.deepEqual(plan.config, JSON.parse(JSON.stringify(current)))
  }
  for (const allowParentModel of [null, 0, 'false']) {
    assert.throws(() => validateSubagentAllowlistConfig({ enabled: true, allowParentModel, allowedModels: [] }), /boolean/)
  }

  {
    const calls = []
    const llm = {
      listProviders: () => [
        { id: 'external-provider' },
        { id: 'trae' },
        { id: 'our-free-model' },
        { id: 'trae' },
      ],
      async listModels(provider) {
        calls.push(provider)
        if (provider === 'trae') return [{ id: 'z-model', name: 'Z' }, { id: 'a-model', name: 'A' }, { id: 'a-model', name: 'dup' }]
        if (provider === 'our-free-model') return [{ id: 'main-model', name: 'Main' }]
        throw new Error('scope leakage: queried external or unregistered provider')
      },
    }
    const scope = subagentRouteProviderScope({
      trae: { listAllModels: () => [] },
      qoder: { listAllModels: () => [] },
    })
    assert.deepEqual(scope, ['our-free-model', 'our-free-model-region', 'qoder', 'trae'])
    const routes = await collectRegisteredSubagentRoutes(llm, scope)
    assert.deepEqual(routes, [
      { provider: 'our-free-model', model: 'main-model' },
      { provider: 'trae', model: 'a-model' },
      { provider: 'trae', model: 'z-model' },
    ])
    assert.deepEqual(calls, ['our-free-model', 'trae'], 'only registered providers in plugin scope are enumerated')
    assert.equal(networkCalls, 0)
  }
  console.log('ok subagent allowlist: runtime enumeration is provider-scoped, deduplicated and skips unregistered/external routes')

  {
    const inheritedConfig = {
      enabled: false,
      allowedModels: [
        { provider: 'openai', model: 'manual-model', customNote: 'preserve-field' },
        { provider: 'trae', model: 'old-unregistered-now' },
      ],
      inheritedOnly: { nested: true },
    }
    const overrideConfig = {
      enabled: false,
      allowedModels: [
        { provider: 'openai', model: 'manual-model', customNote: 'override-field' },
        { provider: 'trae', model: 'old-override-model' },
      ],
      overrideOnly: 7,
    }
    const inheritedBefore = JSON.stringify(inheritedConfig)
    const overrideBefore = JSON.stringify(overrideConfig)
    const discoveredRoutes = Object.freeze([
      { provider: 'our-free-model', model: 'new-model' },
      { provider: 'trae', model: 'new-trae-model' },
      { provider: 'our-free-model', model: 'new-model' },
    ])
    const plan = buildSubagentAllowlistPlan({ inheritedConfig, overrideConfig, discoveredRoutes })
    assert.equal(plan.discoveredCount, 2)
    assert.equal(plan.existingCount, 3, 'duplicate manual pair is counted once')
    assert.equal(plan.added, 2)
    assert.equal(plan.preserved, 3)
    assert.equal(plan.total, 5)
    assert.equal(plan.config.enabled, false, 'inherited enabled=false is never flipped')
    assert.equal(plan.config.inheritedOnly.nested, true, 'inherited unknown fields survive override')
    assert.equal(plan.config.overrideOnly, 7)
    assert.deepEqual(plan.config.allowedModels, [
      { provider: 'openai', model: 'manual-model', customNote: 'override-field' },
      { provider: 'trae', model: 'old-unregistered-now' },
      { provider: 'trae', model: 'old-override-model' },
      { provider: 'our-free-model', model: 'new-model' },
      { provider: 'trae', model: 'new-trae-model' },
    ])
    assert.equal(JSON.stringify(inheritedConfig), inheritedBefore, 'inherited snapshot is not mutated')
    assert.equal(JSON.stringify(overrideConfig), overrideBefore, 'override snapshot is not mutated')

    const enabledPlan = buildSubagentAllowlistPlan({
      inheritedConfig: { enabled: false, allowedModels: [] },
      overrideConfig: { enabled: true, allowedModels: [{ provider: 'openai', model: 'kept' }] },
      discoveredRoutes: [],
    })
    assert.equal(enabledPlan.config.enabled, true, 'override enabled value is preserved verbatim')
    const absentEnabled = buildSubagentAllowlistPlan({
      inheritedConfig: {},
      overrideConfig: {},
      discoveredRoutes: [{ provider: 'trae', model: 'only' }],
    })
    assert.equal(Object.hasOwn(absentEnabled.config, 'enabled'), false, 'enabled is never invented')

    const inheritedOn = { enabled: true, allowedModels: [{ provider: 'trae', model: 'from-bundle' }] }
    for (const current of [{}, { enabled: false }, { enabled: true }]) {
      const effective = { ...current, allowedModels: [{ provider: 'qoder', model: 'manual' }] }
      const after = buildSubagentAllowlistPlan({ inheritedConfig: inheritedOn, overrideConfig: effective,
        discoveredRoutes: [{ provider: 'trae', model: 'new' }] }).config
      assert.equal(after.enabled, effective.enabled, 'profile config replaces inherited switch, including omission')
      assert.equal(Object.hasOwn(after, 'enabled'), Object.hasOwn(effective, 'enabled'))
      const newSession = after.enabled ? after.allowedModels : undefined
      assert.deepEqual(newSession?.map(row => row.model), current.enabled ? ['from-bundle', 'manual', 'new'] : undefined)
    }

    const first = buildSubagentAllowlistPlan({ inheritedConfig, overrideConfig, discoveredRoutes })
    const second = buildSubagentAllowlistPlan({ inheritedConfig, overrideConfig, discoveredRoutes })
    assert.deepEqual(second, first, 'same inputs produce an identical additive plan')
  }
  console.log('ok subagent allowlist: inherited/manual/missing-runtime routes survive, enabled is never invented or flipped')

  {
    const invalid = [
      () => buildSubagentAllowlistPlan({ inheritedConfig: null, overrideConfig: {}, discoveredRoutes: [] }),
      () => buildSubagentAllowlistPlan({ inheritedConfig: [], overrideConfig: {}, discoveredRoutes: [] }),
      () => buildSubagentAllowlistPlan({ inheritedConfig: { allowedModels: 'not-array' }, overrideConfig: {}, discoveredRoutes: [] }),
      () => buildSubagentAllowlistPlan({ inheritedConfig: { enabled: 'false' }, overrideConfig: {}, discoveredRoutes: [] }),
      () => buildSubagentAllowlistPlan({ inheritedConfig: {}, overrideConfig: { allowedModels: [{ provider: 'openai' }] }, discoveredRoutes: [] }),
      () => buildSubagentAllowlistPlan({ inheritedConfig: {}, overrideConfig: { allowedModels: [{ provider: ' openai', model: 'm' }] }, discoveredRoutes: [] }),
      () => buildSubagentAllowlistPlan({ inheritedConfig: {}, overrideConfig: { allowedModels: [{ provider: 'openai', model: 'm\n' }] }, discoveredRoutes: [] }),
      () => buildSubagentAllowlistPlan({ inheritedConfig: {}, overrideConfig: {}, discoveredRoutes: 'not-array' }),
      () => buildSubagentAllowlistPlan({ inheritedConfig: {}, overrideConfig: {}, discoveredRoutes: [{ provider: '', model: 'm' }] }),
      () => buildSubagentAllowlistPlan({ inheritedConfig: JSON.parse('{"__proto__":{"polluted":true}}'), overrideConfig: {}, discoveredRoutes: [] }),
      () => buildSubagentAllowlistPlan({ inheritedConfig: { fn: () => {} }, overrideConfig: {}, discoveredRoutes: [] }),
      () => validateSubagentAllowlistConfig({ enabled: true, allowedModels: [] }),
      () => validateSubagentAllowlistConfig({ allowedModels: [{ provider: 'trae', model: 'x' }, { provider: 'trae', model: 'x' }] }),
      () => validateSubagentAllowlistConfig({}),
      () => validateSubagentAllowlistConfig({ allowedModels: [], extra: undefined }),
    ]
    for (const invoke of invalid) {
      assert.throws(invoke, error => error instanceof SubagentAllowlistError && error.code === 'bad-request')
    }

    const badLlms = [
      [undefined, ['trae']],
      [{}, ['trae']],
      [{ listProviders: () => 'bad', listModels: async () => [] }, ['trae']],
      [{ listProviders: () => [null], listModels: async () => [] }, ['trae']],
      [{ listProviders: () => [{ id: 'trae' }], listModels: async () => null }, ['trae']],
      [{ listProviders: () => [{ id: 'trae' }], listModels: async () => [{}] }, ['trae']],
    ]
    for (const [llm, scope] of badLlms) {
      await assert.rejects(
        collectRegisteredSubagentRoutes(llm, scope),
        error => error instanceof SubagentAllowlistError
          && ['llm-unavailable', 'llm-route-enumeration-failed'].includes(error.code),
      )
    }
    await assert.rejects(applySubagentAllowlist(undefined, []), error => error instanceof SubagentAllowlistError && error.code === 'config-editor-unavailable')
    await assert.rejects(applySubagentAllowlist({}, []), error => error instanceof SubagentAllowlistError && error.code === 'config-editor-unavailable')
  }
  console.log('ok subagent allowlist: invalid config, prototype pollution and missing ConfigEditor contract are rejected')

  {
    const routes = []
    const cleanups = []
    const llmCalls = []
    const fakeLlm = {
      listProviders: () => [
        { id: 'trae' },
        { id: 'our-free-model' },
        { id: 'external-provider' },
        { id: 'qoder' },
      ],
      async listModels(provider) {
        llmCalls.push(provider)
        if (provider === 'trae') return [{ id: 'runtime-a', name: 'A' }, { id: 'old-trae', name: 'Old' }]
        if (provider === 'our-free-model') return [{ id: 'root-model', name: 'Root' }]
        if (provider === 'qoder') return [{ id: 'qoder-model', name: 'Qoder' }]
        throw new Error(`external provider must not be enumerated: ${provider}`)
      },
    }
    const pool = {
      listAllAccounts: async () => [],
      listAccountsByProvider: () => [],
      listDisabledModels: () => ({}),
      disabledModelsFor: () => new Set(),
    }
    const auth = {}
    let editor
    const pendingEditorCallbacks = []
    const ctx = {
      logger: { info() {}, warn() {}, error() {} },
      connection: { fetch: { register(route) { routes.push(route); return () => {} } } },
      llm: fakeLlm,
      credentials: { resolve: async () => undefined, set: async () => {}, unset: async () => {} },
      get(name) {
        if (name === 'configEditor') return editor
        return this[name]
      },
      inject(names, callback) {
        if (names.includes('configEditor')) {
          if (editor === undefined) pendingEditorCallbacks.push(callback)
          else callback(this)
          return
        }
        callback(this)
      },
      effect(callback) {
        const cleanup = callback()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
      },
    }
    const modelAdapters = {
      trae: { listAllModels: () => [{ id: 'runtime-a', name: 'A' }] },
      qoder: { listAllModels: () => [{ id: 'qoder-model', name: 'Qoder' }] },
    }
    registerChannelPackRpc(ctx, pool, auth, auth, auth, auth, auth, auth, auth, auth, auth, auth, auth,
      modelAdapters, { disableOpencode: true })
    const route = routes.find(item => item.path === '/api/channel-pack')
    assert.ok(route, 'channel-pack endpoint is registered')
    const call = async (method, payload) => {
      const response = await route.fetch(new Request('http://localhost/api/channel-pack', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'fixture', method: 'channel-pack', payload: { method, payload } }),
      }))
      return (await response.json()).result
    }
    const unavailable = await call('subagent.allowlist.sync', {})
    assert.equal(unavailable.ok, false)
    assert.equal(unavailable.error.code, 'config-editor-unavailable', 'late binding reports unavailable before ConfigEditor publishes')
    assert.equal(llmCalls.length, 0, 'missing editor fails before enumerating')

    const entry = { options: { id: SUBAGENT_SETTINGS_ID, name: SUBAGENT_SETTINGS_ID } }
    const inheritedConfig = {
      enabled: false,
      allowedModels: [
        { provider: 'external-provider', model: 'hand-written-external' },
        { provider: 'trae', model: 'missing-from-runtime-at-first' },
      ],
      keep: { note: true },
    }
    // 模拟 profile 层已有 override 整体替换 inherited 配置时的有效值：仍须把继承项并回来。
    let effectiveConfig = { enabled: false, allowedModels: [{ provider: 'qoder', model: 'old-qoder' }] }
    let runtimeConfig
    let loaderEvents = 0
    let editCalls = 0
    let entries = [entry]
    let failEdit = false
    editor = {
      entries: () => entries,
      async edit(target, change) {
        assert.equal(target, entry, 'ConfigEditor receives the real settings entry')
        editCalls++
        if (failEdit) throw new Error('Configuration for subagent-model-selection-settings is overridden by a home patch')
        const next = change(structuredClone(effectiveConfig), structuredClone(inheritedConfig))
        const validated = validateSubagentAllowlistConfig(next)
        effectiveConfig = structuredClone(validated)
        loaderEvents++
        runtimeConfig = structuredClone(validated)
      },
    }
    for (const callback of pendingEditorCallbacks.splice(0)) callback(ctx)

    const synced = await call('subagent.allowlist.sync', {})
    assert.equal(synced.ok, true, JSON.stringify(synced))
    assert.deepEqual(synced.value, {
      applied: true,
      mode: 'config-editor',
      enabled: false,
      discovered: 4,
      existing: 3,
      added: 4,
      preserved: 3,
      total: 7,
    })
    assert.deepEqual(llmCalls, ['our-free-model', 'qoder', 'trae'], 'external provider is never queried')
    assert.equal(editCalls, 1, 'sync calls the host ConfigEditor edit channel')
    assert.equal(loaderEvents, 1, 'Loader reconciliation completed before the RPC resolved')
    assert.deepEqual(runtimeConfig.allowedModels, [
      { provider: 'external-provider', model: 'hand-written-external' },
      { provider: 'trae', model: 'missing-from-runtime-at-first' },
      { provider: 'qoder', model: 'old-qoder' },
      { provider: 'our-free-model', model: 'root-model' },
      { provider: 'qoder', model: 'qoder-model' },
      { provider: 'trae', model: 'old-trae' },
      { provider: 'trae', model: 'runtime-a' },
    ])
    assert.equal(runtimeConfig.enabled, false, 'enabled is carried through without flipping')
    assert.deepEqual(runtimeConfig.keep, { note: true }, 'inherited non-route fields survive ConfigEditor apply')
    assert.deepEqual(effectiveConfig, runtimeConfig, 'effective config and runtime policy agree after Loader reconciliation')

    const firstBytes = JSON.stringify(effectiveConfig)
    const repeated = await call('subagent.allowlist.sync', {})
    assert.equal(repeated.ok, true)
    assert.equal(repeated.value.added, 0)
    assert.equal(repeated.value.total, 7)
    assert.equal(JSON.stringify(effectiveConfig), firstBytes, 'repeated sync does not duplicate or remove routes')
    assert.equal(editCalls, 2)

    for (const badPayload of [{ inheritedConfig: {} }, [], null, 'bad']) {
      const result = await call('subagent.allowlist.sync', badPayload)
      assert.equal(result.ok, false)
      assert.equal(result.error.code, 'bad-request')
    }
    assert.equal(editCalls, 2, 'invalid RPC calls never reach ConfigEditor')

    entries = []
    const missingEntry = await call('subagent.allowlist.sync', {})
    assert.equal(missingEntry.ok, false)
    assert.equal(missingEntry.error.code, 'subagent-settings-unavailable')
    entries = [entry]
    failEdit = true
    const failedEdit = await call('subagent.allowlist.sync', {})
    assert.equal(failedEdit.ok, false)
    assert.equal(failedEdit.error.code, 'config-apply-failed')
    assert.match(failedEdit.error.message, /overridden by a home patch/)
    assert.equal(JSON.stringify(effectiveConfig), firstBytes, 'failed ConfigEditor edit leaves effective config intact')
    assert.equal(loaderEvents, 2)
    assert.equal(networkCalls, 0)
    for (const cleanup of cleanups.reverse()) cleanup()
  }
  console.log('ok subagent allowlist RPC: late-bound ConfigEditor applies merged config, reconciles Loader and keeps runtime effective')

  {
    // Cordis >= 4.2 把根上下文从普通属性 `ctx.root` 改成 `Context.root` 符号；
    // 直接读 `ctx.root` 会抛 `cannot get property "root" without inject`（issue #1406）。
    // 这里用代理还原该行为，并让当前上下文拿不到 llm、只能经根上下文回退，
    // 同时覆盖「同步不崩」与「模型开关仍能通知宿主目录刷新」。
    const routes = []
    const logs = []
    const emitted = []
    const rootLlm = {
      listProviders: () => [{ id: 'trae' }, { id: 'our-free-model' }],
      async listModels(provider) {
        if (provider === 'trae') return [{ id: 'runtime-a', name: 'A' }]
        if (provider === 'our-free-model') return [{ id: 'root-model', name: 'Root' }]
        throw new Error(`unexpected provider: ${provider}`)
      },
      emitAdaptersUpdated: () => emitted.push('picker'),
    }
    const rootCtx = {
      llm: rootLlm,
      get(name) { return this[name] },
    }
    let editor
    const pendingEditorCallbacks = []
    const raw = {
      logger: { info() {}, warn: message => logs.push(String(message)), error: message => logs.push(String(message)) },
      connection: { fetch: { register(route) { routes.push(route); return () => {} } } },
      credentials: { resolve: async () => undefined, set: async () => {}, unset: async () => {} },
      emit() {},
      get(name) {
        if (name === 'configEditor') return editor
        if (name === 'llm') return undefined
        return this[name]
      },
      inject(names, callback) {
        if (names.includes('configEditor')) {
          if (editor === undefined) pendingEditorCallbacks.push(callback)
          else callback(this)
          return
        }
        callback(this)
      },
      effect(callback) { callback() },
      [Symbol.for('cordis.root')]: rootCtx,
    }
    const ctx = new Proxy(raw, {
      get(target, prop, receiver) {
        if (prop === 'root') throw new Error('cannot get property "root" without inject')
        return Reflect.get(target, prop, receiver)
      },
    })
    assert.throws(() => ctx.root, /without inject/, 'fixture reproduces the Cordis 4.2 proxy guard')
    const pool = {
      listAllAccounts: async () => [],
      listAccountsByProvider: () => [],
      listDisabledModels: () => ({}),
      disabledModelsFor: () => new Set(),
      setModelDisabled: async () => {},
    }
    const auth = {}
    registerChannelPackRpc(ctx, pool, auth, auth, auth, auth, auth, auth, auth, auth, auth, auth, auth,
      { trae: { listAllModels: () => [{ id: 'runtime-a', name: 'A' }] } }, { disableOpencode: true })
    const route = routes.find(item => item.path === '/api/channel-pack')
    assert.ok(route, 'channel-pack endpoint is registered on a Cordis 4.2-like context')
    const call = async (method, payload) => {
      const response = await route.fetch(new Request('http://localhost/api/channel-pack', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'fixture', method: 'channel-pack', payload: { method, payload } }),
      }))
      return (await response.json()).result
    }
    const entry = { options: { id: SUBAGENT_SETTINGS_ID, name: SUBAGENT_SETTINGS_ID } }
    let effectiveConfig = { enabled: false, allowedModels: [] }
    editor = {
      entries: () => [entry],
      async edit(target, change) {
        effectiveConfig = structuredClone(change(structuredClone(effectiveConfig), structuredClone(effectiveConfig)))
      },
    }
    for (const callback of pendingEditorCallbacks.splice(0)) callback(ctx)

    const synced = await call('subagent.allowlist.sync', {})
    assert.equal(synced.ok, true, JSON.stringify(synced))
    assert.equal(synced.value.added, 2, 'root fallback still enumerates plugin routes')
    assert.deepEqual(effectiveConfig.allowedModels.map(row => `${row.provider}/${row.model}`),
      ['our-free-model/root-model', 'trae/runtime-a'])

    const disabled = await call('model.setDisabled', { provider: 'trae', modelId: 'runtime-a', disabled: true })
    assert.equal(disabled.ok, true, JSON.stringify(disabled))
    assert.deepEqual(emitted, ['picker'], 'model toggle still notifies the host llm service through the root context')
    assert.deepEqual(logs, [], 'no without-inject failure is logged')
    assert.equal(networkCalls, 0)
  }
  console.log('ok subagent allowlist RPC: Cordis 4.2 symbol root keeps sync and catalog notifications working without ctx.root')

  {
    let bundle
    const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    const window = { __ModuleLoader__: { load: value => { bundle = value } } }
    new Function('window', source)(window)
    const mountTools = ({ handle, enabled = true }) => {
      const cells = [], cleanups = new Map(), calls = []
      let effects = []
      let cursor = 0
      const same = (left, right) => left !== undefined && right !== undefined
        && left.length === right.length && left.every((value, index) => Object.is(value, right[index]))
      const react = {
        Fragment: 'fragment',
        createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
        useState(initial) {
          const index = cursor++
          if (!(index in cells)) cells[index] = typeof initial === 'function' ? initial() : initial
          return [cells[index], value => { cells[index] = typeof value === 'function' ? value(cells[index]) : value }]
        },
        useRef: value => cells[cursor++] ??= { current: value },
        useMemo(fn, deps) {
          const index = cursor++
          if (!same(cells[index]?.deps, deps)) cells[index] = { deps, value: fn() }
          return cells[index].value
        },
        useCallback: (fn, deps) => react.useMemo(() => fn, deps),
        useEffect(fn, deps) {
          const index = cursor++
          if (!same(cells[index], deps)) { cells[index] = deps; effects.push({ index, fn }) }
        },
      }
      const api = bundle.factory(() => react).__test
      const props = {
        enabled,
        t: key => api.DICT.en[key],
        rpc: async (method, payload) => { calls.push({ method, payload }); return handle(method, payload) },
      }
      const render = () => {
        cursor = 0; effects = []
        const tree = api.SubagentAllowlistTools(props)
        for (const { index, fn } of effects) { cleanups.get(index)?.(); cleanups.set(index, fn()) }
        return tree
      }
      const nodes = tree => Array.isArray(tree) ? tree.flatMap(nodes)
        : tree && typeof tree === 'object' ? [tree, ...nodes(tree.children)] : []
      const button = () => nodes(render()).find(node => node.type === 'button')
      const text = () => nodes(render()).flatMap(node => node.children.filter(value => typeof value === 'string')).join(' ')
      render()
      return {
        calls, button, text, render, nodes,
        unmount() { for (const fn of cleanups.values()) fn?.(); cleanups.clear() },
      }
    }

    const success = mountTools({ handle: async () => ({ applied: true, mode: 'config-editor', added: 1, total: 3 }) })
    assert.equal(success.button().props.disabled, false)
    success.button().props.onClick()
    await settle(); await settle()
    assert.deepEqual(success.calls, [{ method: 'subagent.allowlist.sync', payload: {} }])
    assert.match(success.text(), /Synced: 1 route\(s\) added, 3 allowed route\(s\) total/)
    assert.equal(success.nodes(success.render()).some(node => node.props?.role === 'status'), true)
    success.unmount()

    const saved = mountTools({ handle: async () => ({ applied: true, mode: 'config-editor', enabled: false, added: 2, total: 4 }) })
    saved.button().props.onClick()
    await settle(); await settle()
    assert.match(saved.text(), /Saved 2 new routes, 4 total.*still off/)
    saved.unmount()

    let release
    const waiting = new Promise(resolve => { release = resolve })
    const guarded = mountTools({ handle: () => waiting })
    guarded.button().props.onClick()
    guarded.button().props.onClick()
    await settle()
    assert.equal(guarded.calls.length, 1, 'repeated clicks during sync are guarded')
    assert.equal(guarded.button().props.disabled, true)
    assert.equal(guarded.button().props['aria-busy'], 'true')
    release({ applied: true, mode: 'config-editor', added: 0, total: 2 })
    await settle(); await settle()
    assert.equal(guarded.button().props.disabled, false)
    guarded.unmount()

    const missingEditor = mountTools({
      handle: async () => { throw Object.assign(new Error('host refused'), { code: 'config-editor-unavailable' }) },
    })
    missingEditor.button().props.onClick()
    await settle(); await settle()
    assert.match(missingEditor.text(), /does not provide the configuration editor/)
    assert.equal(missingEditor.nodes(missingEditor.render()).some(node => node.props?.role === 'alert'), true)
    missingEditor.unmount()

    const disabled = mountTools({ enabled: false, handle: async () => { assert.fail('disabled button must not call RPC') } })
    assert.equal(disabled.button().props.disabled, true)
    disabled.button().props.onClick()
    await settle()
    assert.equal(disabled.calls.length, 0)
    disabled.unmount()
  }
  console.log('ok subagent allowlist UI: discoverable channel-page button shows progress, success, localized failure and guards repeats')

  {
    const root = fileURLToPath(new URL('../', import.meta.url))
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    assert.ok(Array.isArray(pkg.files) && pkg.files.includes('vendor/channel-pack/pack.js'),
      'package.json files must ship the bundled channel-pack entry')
    const pack = fs.readFileSync(new URL('../vendor/channel-pack/pack.js', import.meta.url), 'utf8')
    for (const marker of [SUBAGENT_SETTINGS_ID, 'subagent.allowlist.sync', 'config-editor-unavailable']) {
      assert.ok(pack.includes(marker), `vendor/channel-pack/pack.js is missing ${marker}`)
    }
    const business = fs.readFileSync(new URL('../packages/standalone/channels/business.mjs', import.meta.url), 'utf8')
    for (const marker of [SUBAGENT_SETTINGS_ID, 'subagent.allowlist.sync', 'config-editor-unavailable']) {
      assert.ok(business.includes(marker), `standalone business bundle is missing ${marker}`)
    }
    const client = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    assert.ok(client.includes('chan.subagent.sync') && client.includes('subagent.allowlist.sync'),
      'client.js ships the channel page sync control')
    const integrity = JSON.parse(fs.readFileSync(new URL('../catalog/integrity.json', import.meta.url), 'utf8'))
    assert.ok(Array.isArray(integrity.files) && integrity.files.some(row => row.path === 'vendor/channel-pack/pack.js'),
      'catalog manifest tracks vendor/channel-pack/pack.js')
    const adapterSource = fs.readFileSync(new URL('../src/adapter.js', import.meta.url), 'utf8')
    assert.match(adapterSource, /export const ROUTE_MAIN = 'our-free-model'/,
      'root subagent provider scope stays aligned with src/adapter.js ROUTE_MAIN')
    assert.match(adapterSource, /export const ROUTE_REGION = 'our-free-model-region'/,
      'root subagent provider scope stays aligned with src/adapter.js ROUTE_REGION')
  }
  console.log('ok subagent allowlist packaging: ConfigEditor service path is in pack/standalone/client bundles and manifest file list')
} finally {
  hooks.deregister()
  globalThis.fetch = savedFetch
}
