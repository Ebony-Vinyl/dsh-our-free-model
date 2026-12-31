import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { t } from '../packages/standalone/frontend/i18n.mjs'

export async function verifySubscriptionDiscovery() {
  const require = createRequire(new URL('../packages/standalone/package.json', import.meta.url))
  const { transformSync } = require('esbuild')
  const agents = fs.readFileSync(new URL('../packages/standalone/frontend/agents.tsx', import.meta.url), 'utf8')
  const resources = fs.readFileSync(new URL('../packages/standalone/frontend/management.ts', import.meta.url), 'utf8')
  const hook = /^export (function useManagementResource\b[\s\S]*?^\})/m.exec(resources)
  assert.ok(hook, 'the production management resource hook must be extractable')
  const resourceCode = transformSync(hook[1], { loader: 'ts' }).code
  const agentsCode = agents.slice(agents.indexOf('export function Agents')).replace('export ', '')
  const slots = [], effects = [], calls = [], logs = []
  let index = 0, active = false, discoveryFails = false, importFails = false
  const context = {
    t, getLocale: () => 'zh', AbortController, Promise,
    AgentGraph: 'AgentGraph', Network: 'Network', useAgentGraphSummary: () => ({ counts: {}, refresh() {} }),
    h: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState(initial) {
      const slot = index++
      if (!(slot in slots)) slots[slot] = typeof initial === 'function' ? initial() : initial
      return [slots[slot], value => { slots[slot] = typeof value === 'function' ? value(slots[slot]) : value }]
    },
    useRef(value) { const slot = index++; return slots[slot] ??= { current: value } },
    useContext() { return true },
    useDocumentActive() { return true },
    PageActivity: Symbol('PageActivity'),
    useResource() { return { data: undefined, error: undefined, pending: false } },
    deduplicate(_key, request) { return request() },
    resources: new Map(),
    Resource: class {
      constructor(options) { this.options = options }
      start() { void this.options.request(new AbortController().signal); return () => {} }
      refresh() { return this.options.request(new AbortController().signal) }
      reset() {}
      read() { return { pending: false } }
    },
    useCallback(callback, deps) {
      const slot = index++, previous = slots[slot]
      if (previous && deps.every((value, offset) => value === previous.deps[offset])) return previous.value
      slots[slot] = { deps, value: callback }; return callback
    },
    useEffect(effect, deps) {
      const slot = index++, previous = slots[slot]
      if (previous && deps.every((value, offset) => value === previous.deps[offset])) return
      const value = { deps, cleanup: previous?.cleanup }
      slots[slot] = value
      effects.push(() => { value.cleanup?.(); value.cleanup = effect() })
    },
    useReveal: () => ({ current: null }),
    failureMessage: error => error.message,
    management: async (path, body) => {
      calls.push({ path, body })
      if (path === '/workbench') return { clients: [], accounts: [] }
      if (path === '/subscriptions') return { accounts: [] }
      if (path === '/subscriptions/discover') {
        if (discoveryFails) throw new Error('fixture-private-token')
        return { candidates: [{ provider: 'codex', label: 'Codex', available: true }] }
      }
      if (path === '/subscriptions/import-local' && importFails) throw new Error('fixture-private-token')
      return {}
    },
    console: { log: (...values) => logs.push(values), error: (...values) => logs.push(values) },
  }
  for (const name of ['Badge', 'Button', 'Input', 'Switch', 'Monitor', 'RefreshCw', 'CircleAlert', 'Terminal', 'Clock3', 'FolderSearch', 'Plus', 'Upload', 'Search', 'Check', 'KeyRound', 'Layers3', 'X', 'ClientRow', 'ImportSubscription', 'ProfileSaveDialog']) context[name] = name
  context.loadFavorites = () => []
  context.saveFavorites = () => {}
  vm.createContext(context)
  vm.runInContext(resourceCode, context)
  vm.runInContext(transformSync(agentsCode + '\nglobalThis.testAgents = Agents', { loader: 'tsx', jsxFactory: 'h' }).code, context)
  const render = () => { index = 0; return context.testAgents({ summary: { catalog: [] }, active, host: { refresh: async () => {} } }) }
  const flush = async () => { for (const effect of effects.splice(0)) effect(); await new Promise(resolve => setImmediate(resolve)) }
  const nodes = tree => tree && typeof tree === 'object' ? [tree, ...tree.children.flatMap(nodes)] : []
  const button = (tree, name) => nodes(tree).find(node => node.type === 'Button' && node.children.includes(t(name)))
  render(); await flush()
  assert.equal(calls.length, 0, 'inactive page does not request resources')
  active = true; render(); await flush()
  let tree = render()
  assert.equal(calls.some(call => call.path === '/subscriptions/discover'), false, 'activating the page does not read native credentials')
  button(tree, 'ag.discoverLocal').props.onClick(); tree = render(); await flush()
  assert.equal(calls.some(call => call.path === '/subscriptions/discover'), false, 'opening disclosure does not scan')
  for (const path of ['~/.codex/auth.json', '~/.claude/.credentials.json', '~/.gemini/oauth_creds.json']) assert.ok(JSON.stringify(tree).includes(path))
  assert.ok(JSON.stringify(tree).includes(t('ag.discoveryUse')))
  await button(tree, 'ag.scanLocal').props.onClick(); await flush(); tree = render()
  assert.equal(calls.filter(call => call.path === '/subscriptions/discover').length, 1)
  assert.equal(calls.some(call => call.path === '/subscriptions/import-local'), false, 'discovery does not import')
  await button(tree, 'ag.import').props.onClick(); await flush(); tree = render()
  assert.deepEqual(JSON.parse(JSON.stringify(calls.find(call => call.path === '/subscriptions/import-local').body)), { provider: 'codex' })
  discoveryFails = true
  await button(tree, 'ag.rediscover').props.onClick(); await flush(); tree = render()
  assert.ok(JSON.stringify(tree).includes(t('ag.discoveryFailed')))
  assert.equal(JSON.stringify(tree).includes('fixture-private-token'), false)
  importFails = true
  await button(tree, 'ag.import').props.onClick(); await flush(); tree = render()
  assert.ok(JSON.stringify(tree).includes(t('ag.localImportFailed')))
  assert.equal(JSON.stringify(tree).includes('fixture-private-token'), false)
  assert.deepEqual(logs, [], 'discovery and import errors must not be logged')
  active = false; render(); await flush(); active = true; render(); await flush()
  assert.equal(calls.filter(call => call.path === '/subscriptions/discover').length, 2, 'reactivation does not scan again')
  console.log('ok  standalone subscription discovery: explicit read, separate import, fixed errors and no credential logging')
}
