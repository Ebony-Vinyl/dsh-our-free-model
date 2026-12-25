import test from 'node:test'
import assert from 'node:assert/strict'
import { publicJson } from '../../contracts.mjs'
import { createWorkflowsModule } from '../index.mjs'
import { textToMarkdown } from '../markdown.mjs'
import { normalizeGraph, validateGraph } from '../schema.mjs'

function fakeResponse() {
  const chunks = []
  return {
    chunks, headersSent: false, writableEnded: false, destroyed: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true },
    write(chunk) { chunks.push(String(chunk)); return true },
    end(chunk) { if (chunk !== undefined) chunks.push(String(chunk)); this.writableEnded = true; this.headersSent = true },
    destroy() { this.destroyed = true }, once() {},
  }
}

function fakeContext({ chat, models } = {}) {
  const values = new Map()
  const calls = []
  const ctx = {
    clock: () => Date.now(),
    signal: new AbortController().signal,
    store: {
      read: async (area, name, fallback) => structuredClone(values.get(`${area}/${name}`) ?? fallback),
      write: async (area, name, value) => { values.set(`${area}/${name}`, structuredClone(value)) },
    },
    events: { publish() {} },
    shared: new Map(),
    providers: {
      runtime: {
        chat: async request => {
          calls.push(request)
          return chat ? chat(request) : { text: 'ok' }
        },
        models: models ?? (async () => [
          { id: 'test/model', contextWindow: 32000, efforts: [] },
          { id: 'test/strong', contextWindow: 128000, efforts: ['high', 'max'] },
        ]),
      },
      tools: { list: async () => [], call: async () => ({ isError: false, result: null }) },
    },
  }
  return { ctx, values, calls }
}

async function callRoute(module, method, path, body = {}) {
  const segments = path.split('/').filter(Boolean)
  for (const route of module.routes) {
    if (route.method !== method) continue
    const expected = route.path.split('/').filter(Boolean)
    if (expected.length !== segments.length) continue
    const params = {}
    let match = true
    for (let index = 0; index < expected.length; index++) {
      if (expected[index].startsWith(':')) params[expected[index].slice(1)] = decodeURIComponent(segments[index])
      else if (expected[index] !== segments[index]) { match = false; break }
    }
    if (!match) continue
    const response = fakeResponse()
    const value = await route.handle({ params, body, query: new URLSearchParams(), res: response, signal: new AbortController().signal })
    return response.writableEnded ? response : publicJson(value ?? {})
  }
  throw new Error(`no route ${method} ${path}`)
}

async function waitFor(fn, predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await fn()
    if (predicate(value)) return value
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('timed out waiting for condition')
}

test('plain text converts to structured Markdown and existing Markdown stays intact', () => {
  const converted = textToMarkdown('项目交付计划\n目标: 完成工作流任务规划\n- 梳理需求\n- 拆分任务\n1. 实现接口\n2. 编写测试\nhttps://example.com/spec')
  assert.match(converted.markdown, /^# 项目交付计划/m)
  assert.match(converted.markdown, /^## 目标/m)
  assert.match(converted.markdown, /^- 梳理需求$/m)
  assert.match(converted.markdown, /^2\. 编写测试$/m)
  assert.match(converted.markdown, /<https:\/\/example\.com\/spec>/)
  assert.equal(converted.alreadyMarkdown, false)
  assert.ok(converted.stats.headings >= 2)

  const existing = '# 已有文档\n\n- [ ] 任务 A\n- [x] 任务 B\n'
  const kept = textToMarkdown(existing)
  assert.equal(kept.alreadyMarkdown, true)
  assert.match(kept.markdown, /- \[ \] 任务 A/)
  assert.equal(kept.stats.tasksOpen, 1)
  assert.equal(kept.stats.tasksDone, 1)
})

test('task graph normalizes, rejects dangling dependencies and reports dependency cycles', () => {
  const graph = {
    nodes: [
      { id: 'n-start', type: 'trigger', name: 'Start', position: { x: 0, y: 0 }, config: {} },
      { id: 'n-out', type: 'output', name: 'Output', position: { x: 400, y: 0 }, config: { value: '{{ input }}' } },
    ],
    edges: [{ id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-out', targetPort: 'in' }],
    variables: [], settings: { defaultModel: 'test/model' },
    document: '# Plan\n\nShip the task graph.',
    tasks: [
      { id: 't-plan', title: 'Plan', difficulty: 'medium', status: 'todo', dependsOn: [], nodeIds: ['n-start'] },
      { id: 't-build', title: 'Build', difficulty: 'hard', status: 'in_progress', dependsOn: ['t-plan'], nodeIds: [] },
    ],
  }
  const normalized = normalizeGraph(graph)
  assert.equal(normalized.document, '# Plan\n\nShip the task graph.')
  assert.equal(normalized.settings.defaultModel, 'test/model')
  assert.equal(normalized.tasks.length, 2)
  assert.ok(normalized.tasks.every(task => task.position && task.difficultyScore > 0))
  assert.equal(validateGraph(graph).ok, true)

  const dangling = structuredClone(graph)
  dangling.tasks[1].dependsOn = ['t-missing']
  assert.equal(validateGraph(dangling).ok, false)

  const cyclic = structuredClone(graph)
  cyclic.tasks[0].dependsOn = ['t-build']
  const result = validateGraph(cyclic)
  assert.equal(result.ok, true)
  assert.ok(result.warnings.some(row => row.code === 'WORKFLOW_TASK_CYCLE'))
})

test('workflow default model is inherited by empty model nodes at runtime', async () => {
  const { ctx, values } = fakeContext()
  const module = createWorkflowsModule(ctx)
  const graph = {
    nodes: [
      { id: 'n-start', type: 'trigger', name: 'Start', position: { x: 0, y: 0 }, config: {} },
      { id: 'n-llm', type: 'llm', name: 'LLM', position: { x: 100, y: 0 }, config: { model: '', prompt: '{{ input }}' } },
      { id: 'n-out', type: 'output', name: 'Output', position: { x: 200, y: 0 }, config: { value: '{{ input.text }}' } },
    ],
    edges: [
      { id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-llm', targetPort: 'in' },
      { id: 'e2', source: 'n-llm', sourcePort: 'out', target: 'n-out', targetPort: 'in' },
    ],
    variables: [], settings: { defaultModel: 'test/model' },
  }
  const created = (await callRoute(module, 'POST', '/workflows', { name: 'Default model', graph })).workflow
  const validation = await callRoute(module, 'POST', '/workflows/validate', { graph: created.graph, forRun: true })
  assert.equal(validation.ok, true)
  const run = (await callRoute(module, 'POST', `/workflows/${created.id}/run`, { input: {} })).run
  const finished = await waitFor(async () => (await callRoute(module, 'GET', `/workflow-runs/${run.id}`)).run, row => ['succeeded', 'failed'].includes(row.status))
  assert.equal(finished.status, 'succeeded', JSON.stringify(finished.nodes))
  assert.ok(values.has('workflows/workflows.json'))
  await module.close()
})

test('AI workflow plan includes Markdown document and task DAG with difficulty', async () => {
  const { ctx } = fakeContext({
    chat: async () => ({
      text: JSON.stringify({
        name: 'Release workflow',
        description: 'Plan, build and review a release',
        explanation: 'A three-step delivery flow.',
        document: '# Release\n\n## Acceptance\n- Tests pass\n- Human approval',
        tasks: [
          { id: 't-plan', title: 'Plan release', difficulty: 'medium', difficultyScore: 45, difficultyReason: 'Clear scope', status: 'todo', dependsOn: [], acceptance: 'Plan reviewed', nodeIds: ['n-llm'], estimateMinutes: 20 },
          { id: 't-review', title: 'Review release', difficulty: 'hard', difficultyScore: 78, difficultyReason: 'Security review needed', status: 'todo', dependsOn: ['t-plan'], acceptance: 'No critical findings', nodeIds: ['n-out'], estimateMinutes: 45 },
        ],
        graph: {
          nodes: [
            { id: 'n-start', type: 'trigger', name: 'Start', position: { x: 0, y: 0 }, config: {} },
            { id: 'n-llm', type: 'llm', name: 'Planner', position: { x: 0, y: 0 }, config: { model: '', prompt: '{{ input }}' } },
            { id: 'n-out', type: 'output', name: 'Output', position: { x: 0, y: 0 }, config: { value: '{{ input.text }}' } },
          ],
          edges: [
            { id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-llm', targetPort: 'in' },
            { id: 'e2', source: 'n-llm', sourcePort: 'out', target: 'n-out', targetPort: 'in' },
          ],
          variables: [], settings: {},
        },
      }),
    }),
  })
  const module = createWorkflowsModule(ctx)
  const result = await callRoute(module, 'POST', '/workflow-ai/generate', { prompt: 'Plan and review a release' })
  assert.equal(result.plan.name, 'Release workflow')
  assert.equal(result.plan.graph.tasks.length, 2)
  assert.equal(result.plan.graph.tasks[1].dependsOn[0], 't-plan')
  assert.equal(result.plan.graph.tasks[1].difficulty, 'hard')
  assert.match(result.plan.graph.document, /# Release/)
  assert.ok(result.plan.graph.tasks.every(task => task.position.x >= 0))
  await module.close()
})

test('AI task generation, difficulty assessment and dependency repair keep the task DAG valid', async () => {
  const responses = {
    generate: {
      tasks: [
        { id: 't-a', title: 'Research', difficulty: 'easy', difficultyScore: 20, difficultyReason: 'Known topic', status: 'todo', dependsOn: [] },
        { id: 't-b', title: 'Implement', difficulty: 'hard', difficultyScore: 80, difficultyReason: 'Complex change', status: 'todo', dependsOn: ['t-a'], acceptance: 'Tests pass' },
      ],
      explanation: 'Two dependent tasks.',
    },
    assess: {
      tasks: [
        { id: 't-a', difficulty: 'medium', difficultyScore: 55, difficultyReason: 'Some ambiguity' },
        { id: 't-b', difficulty: 'expert', difficultyScore: 92, difficultyReason: 'High risk' },
      ],
      explanation: 'Rated.',
    },
    dependencies: { dependencies: [{ id: 't-a', dependsOn: [] }, { id: 't-b', dependsOn: ['t-a'] }], explanation: 'Fixed.' },
  }
  const { ctx } = fakeContext({
    chat: async request => {
      const system = request.messages[0].content
      if (system.includes('Create a task breakdown')) return { text: JSON.stringify(responses.generate) }
      if (system.includes('Re-assess difficulty')) return { text: JSON.stringify(responses.assess) }
      if (system.includes('dependency DAG for the existing tasks')) return { text: JSON.stringify(responses.dependencies) }
      return { text: '{}' }
    },
  })
  const module = createWorkflowsModule(ctx)
  const generated = await callRoute(module, 'POST', '/workflow-ai/tasks', { mode: 'generate', document: '# Work\nBuild and test it.' })
  assert.equal(generated.tasks.length, 2)
  assert.equal(generated.tasks[1].dependsOn[0], 't-a')
  const assessed = await callRoute(module, 'POST', '/workflow-ai/tasks', { mode: 'assess', tasks: generated.tasks })
  assert.equal(assessed.tasks[0].difficulty, 'medium')
  assert.equal(assessed.tasks[0].title, 'Research')
  assert.equal(assessed.tasks[1].status, 'todo')
  const dependencies = await callRoute(module, 'POST', '/workflow-ai/tasks', {
    mode: 'dependencies',
    tasks: assessed.tasks.map(task => ({ ...task, dependsOn: [] })),
  })
  assert.deepEqual(dependencies.tasks[1].dependsOn, ['t-a'])
  await module.close()
})

test('AI model recommendation chooses from candidates and text-to-Markdown route works', async () => {
  const { ctx } = fakeContext({
    chat: async request => {
      if (request.messages[0].content.includes('recommend one model')) {
        return { text: JSON.stringify({ model: 'test/strong', reason: 'Needs long-context reasoning', alternatives: ['test/model'] }) }
      }
      return { text: '{}' }
    },
  })
  const module = createWorkflowsModule(ctx)
  const recommendation = await callRoute(module, 'POST', '/workflow-ai/recommend-model', { prompt: 'Refactor a large codebase' })
  assert.equal(recommendation.recommendation.model, 'test/strong')
  assert.equal(recommendation.recommendation.contextWindow, 128000)
  assert.match(recommendation.recommendation.reason, /reasoning/)
  const converted = await callRoute(module, 'POST', '/workflows/markdown/convert', { text: '标题\n说明文字\n- 第一项' })
  assert.match(converted.markdown, /^# 标题/)
  assert.match(converted.markdown, /^- 第一项$/m)
  await module.close()
})
