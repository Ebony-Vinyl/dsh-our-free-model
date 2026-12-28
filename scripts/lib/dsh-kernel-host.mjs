// Minimal Cordis composition for the offline kernel contract test. This models
// injection, effects and events; it does not implement Cordis or Typert IPC.
export function createKernelHost({ LlmRuntime, home, plugin = false, namespaced = false }) {
  const services = new Map([['profileContext', { name: 'kernel-contract', home }]])
  const listeners = new Map(), waiting = [], disposers = [], logs = [], injections = []
  const serviceNames = new Set(['llm', 'commands', 'credentials', 'webServer', 'loader', 'accountPool', 'connection', 'attachments', 'timer', 'profileContext'])
  const activePluginEffects = new Set([
    'our-free-model: account channel bridge', 'our-free-model: channel pack',
    'our-free-model: api routes', 'our-free-model: events stream',
    'our-free-model: adapter routes', 'our-free-model: stores',
    'our-free-model: push + watcher', 'our-free-model: connection trust',
  ])
  const once = callback => {
    let active = true
    const dispose = () => { if (active) { active = false; return callback() } }
    dispose[Symbol.dispose] = dispose
    disposers.push(dispose)
    return dispose
  }
  const emit = event => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener()
  }
  const mount = (name, value) => {
    serviceNames.add(name)
    services.set(name, value)
    for (const fiber of [...waiting]) {
      if (!fiber.names.every(dependency => services.has(dependency))) continue
      waiting.splice(waiting.indexOf(fiber), 1)
      fiber.callback(scoped(fiber.names))
    }
  }
  const base = {
    reflect: namespaced ? { namespace() {} } : {},
    logger: Object.fromEntries(['warn', 'info', 'error', 'debug'].map(level => [level, value => logs.push(`${level}: ${String(value)}`)])),
    fiber: { entry: { options: { id: 'our-free-model' } } },
    get: name => services.get(name), provide: mount, emit,
    events: { dispatch: (_kind, [event]) => [...(listeners.get(event) ?? [])] },
    waterfall: (_owner, _event, _options, dispatch) => dispatch(),
    on(event, callback) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(callback)
      return once(() => listeners.get(event).delete(callback))
    },
    effect(callback, label = '') {
      // Boot networking, updaters and timers are outside this contract. Keep
      // registration, resource teardown and the real channel pack active.
      if (plugin && label.startsWith('our-free-model:') && !activePluginEffects.has(label)) return once(() => {})
      const result = callback()
      if (result && typeof result.next === 'function') {
        const step = result.next()
        return once(() => { if (typeof step.value === 'function') step.value(); result.return?.() })
      }
      if (typeof result === 'function') return once(result)
      if (typeof result?.[Symbol.dispose] === 'function') return once(() => result[Symbol.dispose]())
      return once(() => {})
    },
    inject(names, callback) {
      injections.push(names)
      const fiber = { names, callback }
      if (names.every(name => services.has(name))) callback(scoped(names))
      else waiting.push(fiber)
      return once(() => { const index = waiting.indexOf(fiber); if (index >= 0) waiting.splice(index, 1) })
    },
  }
  const scoped = names => new Proxy(base, {
    get(target, key) {
      if (serviceNames.has(key)) {
        if (!names.includes(key)) throw new Error(`cannot get property "${key}" without inject`)
        return services.get(key)
      }
      return Reflect.get(target, key)
    },
  })
  const ctx = scoped(['llm'])
  // Use the real registry and dispatch implementation, while omitting the
  // Typert service constructor/transport and the full Cordis service graph.
  const llm = Object.assign(Object.create(LlmRuntime.prototype), {
    ctx, adapters: new Map(), directory: new Map(), discoveries: new Map(),
  })
  services.set('llm', llm)
  return {
    ctx, llm, logs, services, listeners, injections, mount,
    async close() {
      for (const dispose of disposers.splice(0).reverse()) await dispose()
    },
  }
}
