import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  AGENT_META, CLIENT_TO_AGENT, DEFAULT_LIMIT, DEFAULT_WINDOW_HOURS, MAX_LIMIT, MAX_WINDOW_HOURS, SCAN_CACHE_MS,
  UNKNOWN_PROJECT, addCounts, emptyCounts, isRecord, makeFileCache, makeFileListCache, normalizeAgentNode, projectForNode,
  projectIdentity,
} from './shared.mjs'
import codex from './adapters/codex.mjs'
import claude from './adapters/claude.mjs'
import gemini from './adapters/gemini.mjs'
import qwen from './adapters/qwen.mjs'
import dsh from './adapters/dsh.mjs'
import zcode from './adapters/zcode.mjs'
import opencode from './adapters/opencode.mjs'
import qoder from './adapters/qoder.mjs'
import cline from './adapters/cline.mjs'
import vscode from './adapters/vscode.mjs'
import zed from './adapters/zed.mjs'
import generic from './adapters/generic-jsonl.mjs'

const MAX_GRAPH_BYTES = 2 * 1024 * 1024

const DEFAULT_ADAPTERS = [
  codex, claude, gemini, qwen, dsh, zcode, opencode, qoder,
  ...(Array.isArray(cline) ? cline : [cline]),
  ...(Array.isArray(vscode) ? vscode : [vscode]),
  zed, generic,
]

const DB_CACHE_MS = 12000

function normalizedClient(row) {
  if (!isRecord(row)) return null
  const clientId = String(row.id ?? row.clientId ?? row.agentId ?? '').trim()
  if (!clientId) return null
  const source = CLIENT_TO_AGENT[clientId] ?? (row.source ? String(row.source) : clientId)
  return {
    clientId,
    source,
    name: String(row.name ?? row.label ?? AGENT_META[source]?.name ?? clientId),
    installed: row.installed === true || row.detected === true,
    running: row.running === true,
    cwd: typeof row.cwd === 'string' ? row.cwd : '',
    model: typeof row.model === 'string' ? row.model : '',
    lastLaunchedAt: Number.isFinite(row.lastLaunchedAt) ? row.lastLaunchedAt : null,
  }
}

function configuredClients(dataDir, home) {
  if (!dataDir) return []
  const file = path.join(dataDir, 'workbench.json')
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > 512 * 1024) return []
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!isRecord(raw)) return []
    const rows = []
    for (const [id, value] of Object.entries(raw)) {
      if (!isRecord(value)) continue
      let installed = false
      if (typeof value.executable === 'string' && value.executable.trim() && path.isAbsolute(value.executable)) {
        try { installed = fs.statSync(value.executable).isFile() } catch { /* not installed */ }
      }
      rows.push({
        id, name: AGENT_META[CLIENT_TO_AGENT[id] ?? id]?.name ?? id,
        installed, running: false,
        cwd: typeof value.cwd === 'string' ? value.cwd : home,
        model: typeof value.model === 'string' ? value.model : '',
      })
    }
    return rows
  } catch {
    return []
  }
}

function gatherRuntime(options, home) {
  const byClient = new Map()
  const add = row => {
    const normalized = normalizedClient(row)
    if (!normalized) return
    const existing = byClient.get(normalized.clientId)
    byClient.set(normalized.clientId, existing ? {
      ...existing,
      ...normalized,
      installed: existing.installed || normalized.installed,
      running: existing.running || normalized.running,
      cwd: normalized.cwd || existing.cwd,
      model: normalized.model || existing.model,
      lastLaunchedAt: Math.max(existing.lastLaunchedAt ?? 0, normalized.lastLaunchedAt ?? 0) || null,
    } : normalized)
  }
  if (Array.isArray(options.clients)) for (const row of options.clients) add(row)
  if (typeof options.workbench?.clients === 'function') {
    try {
      const rows = options.workbench.clients()
      if (Array.isArray(rows)) for (const row of rows) add(row)
    } catch { /* workbench is optional */ }
  }
  if (Array.isArray(options.descriptors)) {
    for (const row of options.descriptors) {
      if (!isRecord(row)) continue
      add({
        id: row.clientId ?? row.agentId,
        name: row.name,
        installed: row.detected === true || row.installed === true,
        running: row.running === true,
      })
    }
  }
  if (!byClient.size) {
    for (const row of configuredClients(options.dataDir, home)) add(row)
  }
  return [...byClient.values()]
}

function publicAgent(node) {
  const { projectKey, projectName, _project, _projectName, ...rest } = node
  return rest
}

function sortAgentsForOutput(nodes) {
  return [...nodes].sort((left, right) => {
    if (left.role !== right.role) return left.role === 'main' ? -1 : 1
    if (left.depth !== right.depth) return left.depth - right.depth
    return (left.startedAt ?? left.updatedAt ?? 0) - (right.startedAt ?? right.updatedAt ?? 0)
  })
}

function limitAgents(nodes, maxAgents) {
  if (nodes.length <= maxAgents) return sortAgentsForOutput(nodes)
  const priority = node => node.status === 'running' || node.status === 'waiting' ? 0
    : node.status === 'failed' ? 1
      : node.role === 'main' ? 2
        : 3
  const sorted = [...nodes].sort((left, right) => {
    const diff = priority(left) - priority(right)
    if (diff) return diff
    return (right.updatedAt ?? 0) - (left.updatedAt ?? 0)
  })
  const kept = sorted.slice(0, maxAgents)
  const keptIds = new Set(kept.map(node => node.id))
  const byId = new Map(nodes.map(node => [node.id, node]))
  for (const node of [...kept]) {
    let parentId = node.parentId
    while (parentId && !keptIds.has(parentId)) {
      const parent = byId.get(parentId)
      if (!parent) break
      kept.push(parent)
      keptIds.add(parent.id)
      parentId = parent.parentId
    }
  }
  return sortAgentsForOutput(kept)
}

export function createAgentSessionGraph(options = {}) {
  const home = options.home ?? os.homedir()
  const env = options.env ?? process.env
  const dataDir = options.dataDir ?? null
  const clock = options.clock ?? (() => Date.now())
  const adapters = Array.isArray(options.adapters) ? options.adapters : DEFAULT_ADAPTERS
  const projectCache = new Map()
  const adapterCaches = new Map()
  const fileCaches = new Map()
  const fileListCache = makeFileListCache(12000)
  let snapshotCache = null

  function adapterFileCache(id) {
    if (!fileCaches.has(id)) fileCaches.set(id, makeFileCache())
    return fileCaches.get(id)
  }

  function scanAdapter(adapter, context, key) {
    const ttl = adapter.cacheMs ?? (['zcode', 'opencode', 'vscode', 'zed'].includes(adapter.id) ? DB_CACHE_MS : 8000)
    const cached = adapterCaches.get(key)
    if (cached && context.now - cached.at <= ttl) return cached.result
    let result
    try {
      const value = adapter.scan(context)
      result = {
        nodes: Array.isArray(value?.nodes) ? value.nodes : [],
        edges: Array.isArray(value?.edges) ? value.edges : [],
        found: value?.found === true,
        present: value?.present === true || value?.found === true,
      }
    } catch {
      result = { nodes: [], edges: [], found: false, present: false }
    }
    adapterCaches.set(key, { at: clock(), result })
    return result
  }

  function buildSnapshot({ windowHours, limit } = {}) {
    const now = clock()
    const hours = Number.isFinite(windowHours) ? Math.min(MAX_WINDOW_HOURS, Math.max(1, windowHours)) : DEFAULT_WINDOW_HOURS
    const maxAgents = Number.isFinite(limit) ? Math.min(MAX_LIMIT, Math.max(1, Math.floor(limit))) : DEFAULT_LIMIT
    if (snapshotCache && Math.abs(now - snapshotCache.at) < SCAN_CACHE_MS && snapshotCache.windowHours === hours && snapshotCache.limit === maxAgents) {
      return snapshotCache.snapshot
    }

    const runtimeClients = gatherRuntime(options, home)
    const runtimeBySource = new Map()
    for (const client of runtimeClients) {
      const existing = runtimeBySource.get(client.source)
      runtimeBySource.set(client.source, {
        installed: (existing?.installed ?? false) || client.installed,
        running: (existing?.running ?? false) || client.running,
      })
    }

    const context = {
      home, dataDir, env, now, windowHours: hours, limit: maxAgents,
      extraRoots: options.extraRoots, runtime: runtimeClients, fileListCache,
    }
    const rawNodes = []
    const rawEdges = []
    const adapterStates = new Map()
    const seenNodeKeys = new Set()

    for (let adapterIndex = 0; adapterIndex < adapters.length; adapterIndex++) {
      const adapter = adapters[adapterIndex]
      const key = `${adapter.id}:${adapterIndex}:${hours}:${maxAgents}`
      const result = scanAdapter(adapter, { ...context, fileCache: adapterFileCache(adapter.id) }, key)
      const state = adapterStates.get(adapter.id) ?? {
        id: adapter.id, name: adapter.name, kind: adapter.kind ?? 'agent', agent: adapter.agent ?? adapter.id,
        found: false, present: false,
      }
      state.found = state.found || result.found
      state.present = state.present || result.present
      adapterStates.set(adapter.id, state)
      for (const raw of result.nodes) {
        if (!isRecord(raw) || !raw.id) continue
        const node = normalizeAgentNode(raw, {
          source: adapter.id,
          agent: adapter.agent ?? adapter.id,
          agentName: adapter.name,
        })
        const dedupeKey = `${node.source}:${node.id}`
        if (seenNodeKeys.has(dedupeKey)) continue
        seenNodeKeys.add(dedupeKey)
        const project = projectForNode(node, projectCache)
        node.projectId = project.id
        node._projectName = project.name
        rawNodes.push(node)
      }
      for (const edge of result.edges) {
        if (!isRecord(edge) || !edge.from || !edge.to) continue
        rawEdges.push({ from: String(edge.from), to: String(edge.to), kind: String(edge.kind ?? 'message') })
      }
    }
    const sessionProjectBySource = new Map()
    for (const node of rawNodes) {
      if (node.capability === 'runtime') continue
      const set = sessionProjectBySource.get(node.source) ?? new Set()
      set.add(node.projectId)
      sessionProjectBySource.set(node.source, set)
    }

    const runtimeNodes = []
    for (const client of runtimeClients) {
      if (!client.installed && !client.running) continue
      const projectSet = sessionProjectBySource.get(client.source)
      if (projectSet?.size === 1 && !client.cwd) {
        // A single session project is the best available grouping for a client without cwd.
        const projectId = [...projectSet][0]
        if (rawNodes.some(node => node.source === client.source && node.projectId === projectId)) continue
        runtimeNodes.push(withProject(runtimeNodeFor(client, now), { id: projectId, name: rawNodes.find(node => node.projectId === projectId)?._projectName ?? 'Workspace' }))
        continue
      }
      const project = client.cwd ? projectIdentity(client.cwd, projectCache) : UNKNOWN_PROJECT
      if (rawNodes.some(node => node.source === client.source && node.projectId === project.id)) continue
      runtimeNodes.push(withProject(runtimeNodeFor(client, now), project))
    }

    const nodes = [...rawNodes, ...runtimeNodes]
    const byId = new Map()
    for (const node of nodes) {
      byId.set(node.id, node)
      if (node.parentId && !byId.has(node.parentId)) {
        // Parent may appear later; resolved after the full map is built.
      }
    }
    for (const node of nodes) {
      const guard = new Set([node.id])
      let cursor = node
      let depth = 0
      while (cursor.parentId && !guard.has(cursor.parentId)) {
        const parent = byId.get(cursor.parentId)
        if (!parent) break
        guard.add(parent.id)
        cursor = parent
        depth++
        if (depth > 32) break
      }
      if (depth > 0) node.depth = Math.max(node.depth, depth)
    }

    const projects = new Map()
    for (const node of nodes) {
      const entry = projects.get(node.projectId) ?? {
        id: node.projectId, name: node._projectName || UNKNOWN_PROJECT.name,
        counts: emptyCounts(), updatedAt: 0, nodes: [],
      }
      if (node._projectName && node._projectName !== UNKNOWN_PROJECT.name) entry.name = node._projectName
      addCounts(entry.counts, node)
      if ((node.updatedAt ?? 0) > entry.updatedAt) entry.updatedAt = node.updatedAt ?? 0
      entry.nodes.push(node)
      projects.set(node.projectId, entry)
    }

    const sources = []
    for (const state of adapterStates.values()) {
      const sourceNodes = nodes.filter(node => node.source === state.id)
      const sessionCount = sourceNodes.filter(node => node.capability !== 'runtime').length
      const runningCount = sourceNodes.filter(node => node.capability !== 'runtime' && (node.status === 'running' || node.status === 'waiting')).length
      const runtime = runtimeBySource.get(state.id) ?? { installed: false, running: false }
      const status = sessionCount > 0 ? 'sessions' : state.present || state.found || runtime.installed || runtime.running ? 'runtime' : 'not-found'
      sources.push({
        id: state.id, name: state.name, kind: state.kind, agent: state.agent,
        status, sessions: sessionCount, running: runningCount,
        installed: runtime.installed || sessionCount > 0, runtimeRunning: runtime.running,
      })
    }
    for (const [source, runtime] of runtimeBySource) {
      if (sources.some(entry => entry.id === source)) continue
      const client = runtimeClients.find(row => row.source === source)
      sources.push({
        id: source, name: client?.name ?? AGENT_META[source]?.name ?? source, kind: AGENT_META[source]?.kind ?? 'runtime', agent: source,
        status: runtime.installed || runtime.running ? 'runtime' : 'not-found', sessions: 0, running: 0,
        installed: runtime.installed, runtimeRunning: runtime.running,
      })
    }

    const projectList = [...projects.values()].sort((left, right) => {
      const runningLeft = left.counts.running + left.counts.waiting
      const runningRight = right.counts.running + right.counts.waiting
      if (runningLeft !== runningRight) return runningRight - runningLeft
      const activeLeft = left.counts.running + left.counts.waiting + left.counts.failed
      const activeRight = right.counts.running + right.counts.waiting + right.counts.failed
      if (activeLeft !== activeRight) return activeRight - activeLeft
      return (right.updatedAt || 0) - (left.updatedAt || 0)
    })

    const edgeSeen = new Set()
    const edges = []
    for (const edge of rawEdges) {
      const from = byId.get(edge.from)
      const to = byId.get(edge.to)
      if (!from || !to || from.projectId !== to.projectId) continue
      const key = `${edge.from}->${edge.to}:${edge.kind}`
      if (edgeSeen.has(key)) continue
      edgeSeen.add(key)
      edges.push(edge)
    }

    const snapshot = { at: new Date(now).toISOString(), maxAgents, projects: projectList, edges, sources }
    snapshotCache = { at: clock(), windowHours: hours, limit: maxAgents, snapshot }
    return snapshot
  }

  function withProject(node, project) {
    node.projectId = project.id
    node._projectName = project.name
    return node
  }

  function runtimeNodeFor(client, now) {
    const source = client.source
    const agentName = client.name || AGENT_META[source]?.name || source
    return normalizeAgentNode({
      id: `runtime:${client.clientId}`, parentId: null, rootId: `runtime:${client.clientId}`,
      projectKey: '', name: agentName, role: 'main', agentType: 'client',
      source, agent: source, agentName, capability: 'runtime',
      model: client.model || 'unknown',
      status: client.running ? 'running' : 'idle',
      activity: client.running ? { kind: 'running', label: '客户端运行中' } : { kind: 'idle' },
      prompt: '', preview: '', startedAt: client.lastLaunchedAt ?? null, endedAt: null, durationMs: null,
      tokens: null, tools: [], toolCount: 0, depth: 0,
      updatedAt: client.lastLaunchedAt ?? (client.running ? now : 0),
    }, { source, agent: source, agentName })
  }

  function projectDto(entry) {
    return {
      id: entry.id, name: entry.name,
      running: entry.counts.running, waiting: entry.counts.waiting,
      failed: entry.counts.failed, done: entry.counts.done, total: entry.counts.total,
    }
  }

  function graph({ project, windowHours, limit } = {}) {
    const snapshot = buildSnapshot({ windowHours, limit })
    const selected = snapshot.projects.find(entry => entry.id === project) ?? snapshot.projects[0] ?? null
    if (!selected) {
      return { at: snapshot.at, counts: emptyCounts(), projects: [], project: null, agents: [], edges: [], sources: snapshot.sources }
    }
    const chosen = limitAgents(selected.nodes, snapshot.maxAgents)
    const chosenIds = new Set()
    const agents = []
    let bytes = 0
    let truncated = false
    for (const node of chosen) {
      const agent = { ...publicAgent(node), projectId: node.projectId }
      const size = Buffer.byteLength(JSON.stringify(agent), 'utf8') + 2
      if (agents.length > 0 && bytes + size > MAX_GRAPH_BYTES) {
        truncated = true
        break
      }
      agents.push(agent)
      chosenIds.add(node.id)
      bytes += size
    }
    const edges = []
    for (const edge of snapshot.edges) {
      if (!chosenIds.has(edge.from) || !chosenIds.has(edge.to)) continue
      const size = Buffer.byteLength(JSON.stringify(edge), 'utf8') + 2
      if (bytes + size > MAX_GRAPH_BYTES) {
        truncated = true
        break
      }
      edges.push(edge)
      bytes += size
    }
    return {
      at: snapshot.at,
      counts: { ...selected.counts },
      projects: snapshot.projects.map(projectDto),
      project: projectDto(selected),
      agents,
      edges,
      truncated,
      sources: snapshot.sources,
    }
  }

  function summary({ windowHours, limit } = {}) {
    const snapshot = buildSnapshot({ windowHours, limit })
    const counts = emptyCounts()
    for (const project of snapshot.projects) {
      for (const key of ['total', 'subagents', 'running', 'waiting', 'failed', 'done', 'interrupted', 'idle']) {
        counts[key] += project.counts[key] ?? 0
      }
    }
    const defaultProject = snapshot.projects[0] ?? null
    return {
      at: snapshot.at,
      counts,
      project: defaultProject ? { id: defaultProject.id, name: defaultProject.name } : null,
      projectCount: snapshot.projects.length,
      sources: snapshot.sources,
    }
  }

  return { graph, summary }
}
