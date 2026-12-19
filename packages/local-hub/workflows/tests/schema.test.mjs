import test from 'node:test'
import assert from 'node:assert/strict'
import { autoLayout, normalizeGraph, validateGraph } from '../schema.mjs'

const base = () => ({
  nodes: [
    { id: 'n-start', type: 'trigger', name: 'Start', position: { x: 0, y: 0 }, config: { inputs: [{ key: 'prompt', type: 'string', default: 'hi' }] } },
    { id: 'n-llm', type: 'llm', name: 'LLM', position: { x: 10, y: 10 }, config: { model: 'test/model', prompt: '{{ input.prompt }}', maxTokens: 200 } },
    { id: 'n-out', type: 'output', name: 'Output', position: { x: 20, y: 20 }, config: { value: '{{ input.text }}' } },
  ],
  edges: [
    { id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-llm', targetPort: 'in' },
    { id: 'e2', source: 'n-llm', sourcePort: 'out', target: 'n-out', targetPort: 'in' },
  ],
  variables: [{ name: 'tone', type: 'string', default: 'concise' }],
  settings: { timeoutMs: 60000, maxConcurrency: 2, errorPolicy: 'fail' },
})

test('valid workflow graph normalizes and reports no errors', () => {
  const result = validateGraph(base(), { forRun: true })
  assert.equal(result.ok, true)
  assert.deepEqual(result.errors, [])
  assert.equal(result.graph.nodes.length, 3)
  assert.equal(result.graph.variables[0].name, 'tone')
})

test('run validation rejects missing trigger, missing output, cycles and unreachable nodes', () => {
  const noTrigger = base(); noTrigger.nodes[0].type = 'prompt'; noTrigger.nodes[0].config = { template: 'x' }
  assert.equal(validateGraph(noTrigger, { forRun: true }).ok, false)

  const noOutput = base(); noOutput.nodes[2].type = 'prompt'; noOutput.nodes[2].config = { template: 'x' }
  assert.equal(validateGraph(noOutput, { forRun: true }).ok, false)

  const cycle = base()
  cycle.nodes.push({ id: 'n-a', type: 'prompt', config: { template: 'a' } }, { id: 'n-b', type: 'prompt', config: { template: 'b' } })
  cycle.edges.push({ id: 'e3', source: 'n-a', sourcePort: 'out', target: 'n-b', targetPort: 'in' }, { id: 'e4', source: 'n-b', sourcePort: 'out', target: 'n-a', targetPort: 'in' })
  const result = validateGraph(cycle, { forRun: true })
  assert.equal(result.ok, false)
  assert.ok(result.errors.some(row => row.code === 'WORKFLOW_CYCLE'))

  const orphan = base(); orphan.nodes.push({ id: 'n-orphan', type: 'prompt', config: { template: 'x' } })
  const orphanResult = validateGraph(orphan, { forRun: true })
  assert.equal(orphanResult.ok, false)
  assert.ok(orphanResult.errors.some(row => row.code === 'WORKFLOW_UNREACHABLE_NODE'))
})

test('structural validation rejects duplicate ids, unknown config, bad ports and self edges', () => {
  const duplicate = base(); duplicate.nodes[1].id = 'n-start'
  assert.equal(validateGraph(duplicate).ok, false)
  const unknown = base(); unknown.nodes[1].config.headers = { a: 'b' }
  assert.equal(validateGraph(unknown).ok, false)
  const port = base(); port.edges[1].sourcePort = 'wrong'
  assert.equal(validateGraph(port).ok, false)
  const self = base(); self.edges[0].target = 'n-start'; self.edges[0].targetPort = 'in'
  assert.equal(validateGraph(self).ok, false)
})

test('switch nodes expose dynamic case ports and require unique case ids', () => {
  const graph = base()
  graph.nodes[1] = { id: 'n-llm', type: 'switch', name: 'Route', position: { x: 10, y: 10 }, config: {
    expression: 'input.kind',
    cases: [{ id: 'bug', expression: '"bug"' }, { id: 'feature', expression: '"feature"' }],
  } }
  graph.edges = [
    { id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-llm', targetPort: 'in' },
    { id: 'e2', source: 'n-llm', sourcePort: 'case:bug', target: 'n-out', targetPort: 'in' },
  ]
  assert.equal(validateGraph(graph).ok, true)
  graph.nodes[1].config.cases[1].id = 'bug'
  assert.equal(validateGraph(graph).ok, false)
})

test('autoLayout arranges nodes left to right by topological depth', () => {
  const graph = normalizeGraph(base())
  const positioned = autoLayout(graph.nodes.map(node => ({ ...node, position: { x: 0, y: 0 } })), graph.edges)
  const byId = Object.fromEntries(positioned.map(node => [node.id, node.position]))
  assert.ok(byId['n-start'].x < byId['n-llm'].x)
  assert.ok(byId['n-llm'].x < byId['n-out'].x)
})

test('models must be chosen before a run', () => {
  const graph = base(); graph.nodes[1].config.model = ''
  const result = validateGraph(graph, { forRun: true })
  assert.equal(result.ok, false)
  assert.ok(result.errors.some(row => row.code === 'WORKFLOW_MODEL_REQUIRED'))
})

test('model-backed knowledge, memory and code review modes require a model before running', () => {
  const cases = [
    ['knowledge', { query: 'question', mode: 'answer', model: '' }],
    ['memory', { mode: 'distill', text: 'material', model: '' }],
    ['code_review', { mode: 'ofm', focus: 'security', model: '' }],
  ]
  for (const [type, config] of cases) {
    const graph = base()
    graph.nodes[1] = { id: 'n-llm', type, name: type, position: { x: 100, y: 0 }, config }
    const result = validateGraph(graph, { forRun: true })
    assert.equal(result.ok, false, type)
    assert.ok(result.errors.some(row => row.code === 'WORKFLOW_MODEL_REQUIRED'), type)
    if (!('model' in config) || !config.model) {
      const validation = validateGraph(graph)
      assert.ok(validation.warnings.some(row => row.code === 'WORKFLOW_MODEL_REQUIRED'), type)
    }
  }
})
