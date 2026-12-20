import { WORKFLOW_SCHEMA } from './constants.mjs'

const node = (id, type, name, x, y, config = {}, extra = {}) => ({ id, type, name, position: { x, y }, config, ...extra })
const edge = (id, source, sourcePort, target) => ({ id, source, sourcePort, target, targetPort: 'in' })
const settings = { timeoutMs: 30 * 60 * 1000, maxConcurrency: 4, errorPolicy: 'fail' }

function graph(nodes, edges, variables = []) {
  return { nodes, edges, variables, settings, viewport: { x: 40, y: 40, zoom: 0.9 } }
}

export const WORKFLOW_TEMPLATES = Object.freeze([
  {
    id: 'deep-research',
    name: 'Deep Research Brief',
    description: 'Research a topic, challenge the draft with a critic, then produce a concise cited brief.',
    category: 'research',
    graph: graph([
      node('n-start', 'trigger', 'Research request', 60, 80, { inputs: [
        { key: 'topic', label: 'Topic', type: 'string', required: true, default: '' },
        { key: 'audience', label: 'Audience', type: 'string', required: false, default: 'technical product team' },
      ] }),
      node('n-brief', 'prompt', 'Research brief template', 380, 80, {
        template: 'Topic: {{ input.topic }}\nAudience: {{ input.audience }}\n\nProduce a structured research request covering key questions, evidence needed, risks and competing hypotheses.',
      }),
      node('n-research', 'llm', 'Researcher', 700, 80, {
        model: '', system: 'You are a rigorous research analyst. Separate verified facts from assumptions, name uncertainties, and avoid inventing citations.',
        prompt: '{{ input.text }}\n\nWrite a thorough briefing with sections: executive summary, key findings, evidence gaps, risks, recommended next steps.',
        temperature: 0.4, maxTokens: 2400,
      }, { outputKey: 'draft' }),
      node('n-critic', 'llm', 'Critical reviewer', 1020, 80, {
        model: '', system: 'You are a skeptical reviewer. Look for unsupported claims, missing alternatives, and decision-relevant omissions. Be specific and concise.',
        prompt: 'Review this draft critically:\n\n{{ input.text }}\n\nReturn a prioritized list of issues and concrete improvements.',
        temperature: 0.2, maxTokens: 1600,
      }, { outputKey: 'critique' }),
      node('n-final', 'llm', 'Final editor', 1340, 80, {
        model: '', system: 'You integrate critique into a clean final deliverable. Keep only defensible claims and clearly label uncertainty.',
        prompt: 'Draft:\n{{ node.draft.text }}\n\nReviewer notes:\n{{ input.text }}\n\nProduce the final brief. Do not mention the review process.',
        temperature: 0.3, maxTokens: 2600,
      }, { outputKey: 'final' }),
      node('n-output', 'output', 'Deliverable', 1660, 80, { value: '{{ input.text }}' }),
    ], [
      edge('e1', 'n-start', 'out', 'n-brief'),
      edge('e2', 'n-brief', 'out', 'n-research'),
      edge('e3', 'n-research', 'out', 'n-critic'),
      edge('e4', 'n-critic', 'out', 'n-final'),
      edge('e5', 'n-final', 'out', 'n-output'),
    ]),
  },
  {
    id: 'code-review-delivery',
    name: 'Code Review & Approval',
    description: 'Review a change, turn findings into a fix plan, require human approval, then deliver.',
    category: 'engineering',
    graph: graph([
      node('n-start', 'trigger', 'Change input', 60, 90, { inputs: [
        { key: 'diff', label: 'Diff / patch', type: 'text', required: true, default: '' },
        { key: 'goal', label: 'Change goal', type: 'string', required: false, default: '' },
      ] }),
      node('n-review', 'code_review', 'Code review', 380, 90, {
        scope: 'uncommitted', mode: 'auto', focus: '{{ input.goal }}',
      }, { outputKey: 'review' }),
      node('n-plan', 'llm', 'Fix plan', 700, 90, {
        model: '', system: 'You are a senior engineer. Convert review findings into a minimal, ordered remediation plan with verification steps.',
        prompt: 'Goal: {{ vars.goal }}\n\nFindings JSON:\n{{ input.findings | json }}\n\nChange context:\n{{ vars.diff }}\n\nWrite an actionable fix plan. Call out any finding you believe is a false positive.',
        temperature: 0.2, maxTokens: 2000,
      }, { outputKey: 'plan' }),
      node('n-approval', 'approval', 'Human approval', 1020, 90, {
        message: 'Review the generated remediation plan before delivery.',
      }),
      node('n-output', 'output', 'Delivery', 1340, 90, {
        value: { approved: '{{ input.approved }}', note: '{{ input.note | default("") }}', plan: '{{ node.plan.text }}', findings: '{{ node.review.findings }}' },
      }),
    ], [
      edge('e1', 'n-start', 'out', 'n-review'),
      edge('e2', 'n-review', 'out', 'n-plan'),
      edge('e3', 'n-plan', 'out', 'n-approval'),
      edge('e4', 'n-approval', 'approved', 'n-output'),
      edge('e5', 'n-approval', 'rejected', 'n-output'),
    ]),
  },
  {
    id: 'rag-answer',
    name: 'Knowledge Base Q&A',
    description: 'Answer a question from the Local Hub knowledge base with citations.',
    category: 'knowledge',
    graph: graph([
      node('n-start', 'trigger', 'Question', 60, 90, { inputs: [
        { key: 'question', label: 'Question', type: 'string', required: true, default: '' },
      ] }),
      node('n-rag', 'knowledge', 'Knowledge answer', 380, 90, { query: '{{ input.question }}', topK: 6, mode: 'answer', model: '' }),
      node('n-output', 'output', 'Answer', 700, 90, { value: '{{ input.answer }}' }),
    ], [
      edge('e1', 'n-start', 'out', 'n-rag'),
      edge('e2', 'n-rag', 'out', 'n-output'),
    ]),
  },
  {
    id: 'memory-brief',
    name: 'Memory-Aware Briefing',
    description: 'Recall relevant memories, produce a personalized briefing, then store the new decision.',
    category: 'memory',
    graph: graph([
      node('n-start', 'trigger', 'Request', 60, 90, { inputs: [
        { key: 'topic', label: 'Topic', type: 'string', required: true, default: '' },
      ] }),
      node('n-recall', 'memory', 'Recall memories', 380, 90, {
        mode: 'recall', query: '{{ input.topic }}', topK: 8, maxChars: 4000, scope: 'global',
      }, { outputKey: 'memory' }),
      node('n-llm', 'llm', 'Briefing writer', 700, 90, {
        model: '', system: 'Use the recalled memories only when relevant. Never invent personal facts.',
        prompt: 'Topic: {{ vars.topic }}\n\nRelevant memories:\n{{ input.text }}\n\nWrite a focused briefing and end with one decision to remember.',
        temperature: 0.4, maxTokens: 1800,
      }, { outputKey: 'brief' }),
      node('n-save', 'memory', 'Save decision', 1020, 90, {
        mode: 'save', kind: 'decision', scope: 'global', importance: 0.7, text: '{{ input.text }}',
        tags: ['workflow', 'briefing'],
      }),
      node('n-output', 'output', 'Briefing', 1340, 90, { value: '{{ node.brief.text }}' }),
    ], [
      edge('e1', 'n-start', 'out', 'n-recall'),
      edge('e2', 'n-recall', 'out', 'n-llm'),
      edge('e3', 'n-llm', 'out', 'n-save'),
      edge('e4', 'n-save', 'out', 'n-output'),
    ]),
  },
  {
    id: 'multi-agent-delivery',
    name: 'Multi-Agent Software Delivery',
    description: 'Plan, implement, review, fix on demand, and gate delivery with human approval.',
    category: 'engineering',
    graph: graph([
      node('n-start', 'trigger', 'Task', 60, 90, { inputs: [
        { key: 'task', label: 'Task description', type: 'text', required: true, default: '' },
        { key: 'context', label: 'Repository context', type: 'text', required: false, default: '' },
      ] }),
      node('n-plan', 'llm', 'Planner', 380, 90, {
        model: '', system: 'You are the planning lead. Decompose work into small verifiable steps. Surface risks and acceptance checks.',
        prompt: 'Task:\n{{ vars.task }}\n\nContext:\n{{ vars.context }}\n\nWrite an implementation plan with test strategy.',
        temperature: 0.2, maxTokens: 1800,
      }, { outputKey: 'plan' }),
      node('n-build', 'agent', 'Implementer agent', 700, 90, {
        model: '', system: 'You are an implementation agent. Produce concrete code or patches and verify assumptions. Use tools when useful.',
        prompt: 'Task:\n{{ vars.task }}\n\nPlan:\n{{ input.text }}\n\nProduce the implementation and verification notes.',
        tools: ['web_search'], maxSteps: 5, maxTokens: 2600, temperature: 0.2,
      }, { outputKey: 'build' }),
      node('n-review', 'llm', 'Reviewer agent', 1020, 90, {
        model: '', system: 'You are an independent reviewer. Start your verdict with APPROVED or CHANGES_REQUIRED. Be strict but practical.',
        prompt: 'Task:\n{{ vars.task }}\n\nImplementation:\n{{ input.text }}\n\nReview for correctness, security, regressions and test coverage.',
        temperature: 0.1, maxTokens: 1800,
      }, { outputKey: 'review' }),
      node('n-condition', 'condition', 'Needs changes?', 1340, 90, {
        expression: 'contains(lower(node.review.text), "changes_required") || contains(lower(node.review.text), "not approved")',
      }),
      node('n-fix', 'llm', 'Fixer', 1660, 20, {
        model: '', system: 'Address the reviewer findings with the smallest correct change. Do not argue; fix or justify.',
        prompt: 'Task:\n{{ vars.task }}\n\nImplementation:\n{{ node.build.text }}\n\nReview:\n{{ node.review.text }}\n\nReturn the corrected implementation.',
        temperature: 0.2, maxTokens: 2600,
      }, { outputKey: 'fix' }),
      node('n-pass', 'prompt', 'Accepted', 1660, 190, { template: '{{ node.build.text }}' }),
      node('n-approval', 'approval', 'Delivery approval', 1980, 90, {
        message: 'Approve the final delivery package.',
      }),
      node('n-output', 'output', 'Delivery package', 2300, 90, {
        value: { implementation: '{{ input.text }}', approved: '{{ input.approved }}', note: '{{ input.note | default("") }}' },
      }),
    ], [
      edge('e1', 'n-start', 'out', 'n-plan'),
      edge('e2', 'n-plan', 'out', 'n-build'),
      edge('e3', 'n-build', 'out', 'n-review'),
      edge('e4', 'n-review', 'out', 'n-condition'),
      edge('e5', 'n-condition', 'true', 'n-fix'),
      edge('e6', 'n-condition', 'false', 'n-pass'),
      edge('e7', 'n-fix', 'out', 'n-approval'),
      edge('e8', 'n-pass', 'out', 'n-approval'),
      edge('e9', 'n-approval', 'approved', 'n-output'),
      edge('e10', 'n-approval', 'rejected', 'n-output'),
    ]),
  },
  {
    id: 'batch-content',
    name: 'Batch Content Pipeline',
    description: 'Loop over an outline and generate each section, then polish the combined draft.',
    category: 'content',
    graph: graph([
      node('n-start', 'trigger', 'Outline', 60, 90, { inputs: [
        { key: 'sections', label: 'Sections (JSON array or one per line)', type: 'text', required: true, default: '["Introduction","Core idea","Examples","Conclusion"]' },
        { key: 'tone', label: 'Tone', type: 'string', required: false, default: 'clear and concise' },
      ] }),
      node('n-loop', 'loop', 'Generate sections', 380, 90, {
        items: '{{ input.sections }}', itemVar: 'section', maxIterations: 12,
        steps: [
          { type: 'prompt', config: { template: 'Write the "{{ item }}" section. Tone: {{ vars.tone }}. Return 2-4 focused paragraphs.' } },
          { type: 'llm', config: { model: '', system: 'You are a precise editor. Never include meta commentary.', prompt: '{{ input.text }}', temperature: 0.5, maxTokens: 1200 } },
        ],
      }, { outputKey: 'sections' }),
      node('n-polish', 'llm', 'Polish full draft', 700, 90, {
        model: '', system: 'You assemble sections into one coherent document. Remove repetition and smooth transitions.',
        prompt: 'Assemble these sections into a polished document:\n\n{{ input.items | json }}',
        temperature: 0.3, maxTokens: 2600,
      }, { outputKey: 'final' }),
      node('n-output', 'output', 'Document', 1020, 90, { value: '{{ input.text }}' }),
    ], [
      edge('e1', 'n-start', 'out', 'n-loop'),
      edge('e2', 'n-loop', 'out', 'n-polish'),
      edge('e3', 'n-polish', 'out', 'n-output'),
    ]),
  },
])

export function templateById(id) {
  return WORKFLOW_TEMPLATES.find(row => row.id === id) ?? null
}

export function templateSummaries() {
  return WORKFLOW_TEMPLATES.map(({ schema, graph: _graph, ...row }) => row)
}

export function instantiateTemplate(id, name) {
  const template = templateById(id)
  if (!template) return null
  return {
    schema: WORKFLOW_SCHEMA,
    name: name ?? template.name,
    description: template.description,
    graph: structuredClone(template.graph),
    templateId: template.id,
  }
}
