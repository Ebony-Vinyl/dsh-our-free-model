import test from 'node:test'
import assert from 'node:assert/strict'
import { autoLayout, normalizeGraph, validateGraph } from '../schema.mjs'
import { WORKFLOW_TEMPLATES } from '../templates.mjs'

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

test('output values accept normalized JSON objects, arrays and scalars', () => {
  for (const value of [{ approved: '{{ input.approved }}', note: '{{ input.note }}' }, [1, 'x'], true, 0, null]) {
    const graph = base()
    graph.nodes[2].config.value = value
    const result = validateGraph(graph, { forRun: true })
    assert.equal(result.ok, true, JSON.stringify(value))
  }
  const empty = base()
  empty.nodes[2].config = {}
  assert.equal(validateGraph(empty, { forRun: true }).ok, true)
})

test('every built-in template passes run validation with a default model', () => {
  for (const template of WORKFLOW_TEMPLATES) {
    const graph = structuredClone(template.graph)
    graph.settings = { ...(graph.settings ?? {}), defaultModel: 'test/model' }
    const result = validateGraph(graph, { forRun: true })
    assert.equal(result.ok, true, `${template.id}: ${JSON.stringify(result.errors)}`)
  }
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

test('settings are integer-bounded and output keys cannot collide', () => {
  const graph = base()
  graph.settings = { ...graph.settings, maxConcurrency: 1.5, timeoutMs: 1500.9 }
  const normalized = normalizeGraph(graph)
  assert.equal(normalized.settings.maxConcurrency, 1)
  assert.equal(normalized.settings.timeoutMs, 1500)

  const duplicate = base()
  duplicate.nodes[1].outputKey = 'shared'
  duplicate.nodes[2].outputKey = 'shared'
  assert.equal(validateGraph(duplicate).ok, false)
  assert.ok(validateGraph(duplicate).errors.some(row => row.code === 'WORKFLOW_OUTPUT_KEY'))

  const collision = base()
  collision.nodes[1].outputKey = 'n-out'
  assert.equal(validateGraph(collision).ok, false)
  assert.ok(validateGraph(collision).errors.some(row => row.code === 'WORKFLOW_OUTPUT_KEY'))
})

test('switch case ids honor their 32-character port limit', () => {
  const graph = base()
  graph.nodes[1] = { id: 'n-switch', type: 'switch', name: 'Switch', position: { x: 10, y: 10 }, config: {
    expression: 'input.kind', cases: [{ id: 'x'.repeat(33), expression: '"x"' }],
  } }
  assert.equal(validateGraph(graph).ok, false)
})

test('loop steps use the same semantic config validation and item variables are bound', async () => {
  const graph = base()
  graph.nodes[1] = { id: 'n-loop', type: 'loop', name: 'Loop', position: { x: 100, y: 0 }, config: {
    items: '["a"]', itemVar: 'section', maxIterations: 2, until: 'true',
    steps: [{ type: 'memory', config: { mode: 'bogus' } }],
  } }
  graph.edges = [
    { id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-loop', targetPort: 'in' },
    { id: 'e2', source: 'n-loop', sourcePort: 'out', target: 'n-out', targetPort: 'in' },
  ]
  const result = validateGraph(graph, { forRun: true })
  assert.equal(result.ok, false)
  assert.ok(result.errors.some(row => row.code === 'WORKFLOW_CONFIG:memory.mode'))

  const badUntil = structuredClone(graph)
  badUntil.nodes[1].config = { ...badUntil.nodes[1].config, until: 'a ==' }
  assert.equal(validateGraph(badUntil, { forRun: true }).ok, false)
})

test('code review without a workspace requires a model in every mode', () => {
  const graph = base()
  graph.nodes[1] = { id: 'n-llm', type: 'code_review', name: 'Review', position: { x: 100, y: 0 }, config: { mode: 'auto' } }
  const result = validateGraph(graph, { forRun: true })
  assert.equal(result.ok, false)
  assert.ok(result.errors.some(row => row.code === 'WORKFLOW_MODEL_REQUIRED'))
})

test('trigger inputs and approval noteRequired enforce their declared contracts', () => {
  const inputs = base()
  inputs.nodes[0].config.inputs = [
    { key: 'ticket', label: 'Ticket', type: 'string', required: true },
    { key: 'payload', type: 'json', required: false, default: { source: 'manual' } },
  ]
  assert.equal(validateGraph(inputs, { forRun: true }).ok, true)

  const duplicate = structuredClone(inputs)
  duplicate.nodes[0].config.inputs.push({ key: 'ticket', type: 'string', required: false })
  assert.ok(validateGraph(duplicate, { forRun: true }).errors.some(row => row.code === 'WORKFLOW_CONFIG:trigger.input_duplicate'))

  const badRequired = structuredClone(inputs)
  badRequired.nodes[0].config.inputs[0].required = 'yes'
  assert.ok(validateGraph(badRequired, { forRun: true }).errors.some(row => row.code === 'WORKFLOW_CONFIG:trigger.input_required'))

  const badType = structuredClone(inputs)
  badType.nodes[0].config.inputs[0].type = 'date'
  assert.ok(validateGraph(badType, { forRun: true }).errors.some(row => row.code === 'WORKFLOW_CONFIG:trigger.input_type'))

  const approval = base()
  approval.nodes[1] = { id: 'n-llm', type: 'approval', name: 'Approval', position: { x: 10, y: 10 }, config: { message: 'Review', noteRequired: true } }
  approval.edges[1].sourcePort = 'approved'
  assert.equal(validateGraph(approval, { forRun: true }).ok, true)
  approval.nodes[1].config.noteRequired = 'yes'
  assert.ok(validateGraph(approval, { forRun: true }).errors.some(row => row.code === 'WORKFLOW_CONFIG:approval.noteRequired'))
})

test('condition, switch and loop expressions validate before a run and loop items accept arrays', () => {
  const condition = base()
  condition.nodes[1] = { id: 'n-llm', type: 'condition', name: 'Condition', position: { x: 10, y: 10 }, config: { expression: 'input.value ==' } }
  condition.edges[1].sourcePort = 'true'
  assert.equal(validateGraph(condition, { forRun: true }).ok, false)

  const switchGraph = base()
  switchGraph.nodes[1] = { id: 'n-llm', type: 'switch', name: 'Switch', position: { x: 10, y: 10 }, config: {
    expression: 'input.kind', cases: [{ id: 'bug', expression: 'contains(input.kind, "bug")' }],
  } }
  switchGraph.edges[1].sourcePort = 'case:bug'
  assert.equal(validateGraph(switchGraph, { forRun: true }).ok, true)
  switchGraph.nodes[1].config.cases[0].expression = 'contains('
  assert.equal(validateGraph(switchGraph, { forRun: true }).ok, false)

  const loop = base()
  loop.nodes[1] = { id: 'n-llm', type: 'loop', name: 'Loop', position: { x: 10, y: 10 }, config: {
    items: [{ title: 'one' }, { title: 'two' }],
    steps: [{ type: 'prompt', config: { template: '{{ item.title }}' } }],
  } }
  assert.equal(validateGraph(loop, { forRun: true }).ok, true)
})

test('llm JSON mode is explicitly rejected while the runtime cannot honor response_format', () => {
  const graph = base()
  graph.nodes[1].config.json = true
  const result = validateGraph(graph, { forRun: true })
  assert.equal(result.ok, false)
  assert.ok(result.errors.some(row => row.code === 'WORKFLOW_CONFIG:llm.json_unsupported'))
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

test('project-scoped memory nodes require a non-empty project', () => {
  for (const project of [undefined, '', '   ']) {
    const graph = base()
    graph.nodes[1] = { id: 'n-llm', type: 'memory', name: 'Memory', position: { x: 100, y: 0 }, config: {
      mode: 'recall', scope: 'project', ...(project === undefined ? {} : { project }),
    } }
    const result = validateGraph(graph, { forRun: true })
    assert.equal(result.ok, false)
    assert.ok(result.errors.some(row => row.code === 'WORKFLOW_CONFIG:memory.project'))
  }
})
