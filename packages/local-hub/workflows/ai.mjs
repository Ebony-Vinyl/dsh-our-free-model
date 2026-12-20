import { LocalHubError } from '../contracts.mjs'
import { NODE_TYPE_LIST, TASK_DIFFICULTIES } from './constants.mjs'
import { autoLayout, normalizeDocument, normalizeGraph, validateGraph } from './schema.mjs'
import { autoLayoutTasks, deriveTasksFromGraph, normalizeTasks, taskTopologicalOrder } from './tasks.mjs'

const NODE_GUIDE = [
  'trigger: inputs [{key,label,type,default,required}] — run entry; one per workflow.',
  'prompt: template string — render text from variables.',
  'llm: model, system, prompt, temperature, maxTokens — single model call. Do not set json:true; JSON response mode is unsupported.',
  'agent: model, system, prompt, tools [names], maxSteps — model + tool loop (tools: web_search, calculator, memory_search, memory_save, time_now, or installed extension tools).',
  'knowledge: query, topK, mode "search"|"answer", model — Local Hub knowledge base.',
  'memory: mode "recall"|"save"|"distill", query/text, kind, scope, project, tags, importance, topK.',
  'tool: tool, input — direct tool call.',
  'web_fetch: url — SSRF-safe public web page fetch.',
  'code: code (JavaScript body returning a JSON value), input, timeoutMs — isolated sandbox.',
  'parallel: no config — fork multiple outgoing edges.',
  'condition: expression — outputs ports "true" and "false". Expressions support paths, comparisons, && || !, contains(), startsWith(), endsWith(), length(), empty(), exists(), number().',
  'switch: expression, cases [{id,label,expression}] — output ports "case:<id>" and "default".',
  'loop: items (array or template returning array), itemVar, maxIterations (<=50), steps [{type,config}] (prompt/llm/agent/knowledge/memory/tool/web_fetch/code), until? — inline sequential loop.',
  'approval: message — outputs ports "approved" and "rejected"; pauses for a human decision.',
  'code_review: scope "all"|"committed"|"uncommitted", base?, mode "auto"|"coderabbit"|"ofm", focus?, model?, workspaceId? — review a change and return findings.',
  'output: value — final workflow result (template may return an object).',
]

export function systemPrompt({ current, mode, preserveModels = false }) {
  return [
    'You design OFM visual AI workflows. Return ONLY one JSON object with keys: name, description, explanation, document, tasks, graph.',
    'graph must contain: nodes [{id,type,name,position:{x,y},config,outputKey?}], edges [{id,source,sourcePort,target,targetPort,label?}], variables [{name,type,default?,description?}], settings {timeoutMs,maxConcurrency,errorPolicy}.',
    'Also return document (a concise Markdown requirements / acceptance document) and tasks (the task DAG that the workflow implements).',
    'tasks must be an array of 1-24 objects: {id:"t-...", title, description, difficulty:"easy"|"medium"|"hard"|"expert", difficultyScore:1-100, difficultyReason, status:"todo", dependsOn:["t-..."], acceptance, estimateMinutes, nodeIds:["n-..."]}.',
    'Task difficulty must reflect reasoning depth, ambiguity, risk and verification effort. Dependencies must be acyclic and may only reference other task ids in the same array. Each task should link to the workflow node ids that perform it when applicable.',
    'document must be clean Markdown with sections such as goals, scope, constraints, deliverables and acceptance criteria. When the user supplies a document, keep its facts and structure and refine it rather than discarding it.',
    `Node types: ${NODE_TYPE_LIST.join(', ')}.`,
    ...NODE_GUIDE.map(line => `- ${line}`),
    'Port rules: every non-trigger node has target port "in". Normal outputs use sourcePort "out". condition has "true"/"false"; switch has "case:<caseId>"/"default"; approval has "approved"/"rejected".',
    'Template syntax: {{ input.path }}, {{ vars.name }}, {{ node.outputKey.path }}, with optional filters |json, |text, |upper, |lower, |trim, |length, |default("...").',
    'Use unique ids like n-start, n-plan, n-review; edge ids like e1, e2. Place nodes left-to-right so edges flow cleanly.',
    'Include exactly one trigger node and at least one output node, all nodes connected from the trigger. Keep graphs focused: 3-14 nodes unless the user asks for more. No secrets, credentials, absolute paths or localhost URLs.',
    'Workflow settings may include defaultModel: "" when no workflow-level model is selected. A node with model "" inherits settings.defaultModel.',
    'Set llm/agent model to "" when the user did not choose one, so the UI asks for a model or uses the workflow default. Set temperature 0.2-0.5 for analytical tasks.',
    preserveModels
      ? 'Preserve the existing workflow defaultModel and every existing node/loop model assignment. Do not replace a chosen model; only new model nodes may use "".'
      : 'Keep any existing model assignments only when they are still appropriate; otherwise leave new model fields empty.',
    mode === 'edit'
      ? 'The user wants to modify the provided workflow. Preserve unchanged node ids, task ids, statuses, configs and positions; return the complete updated graph, document and tasks.'
      : 'Create a new workflow tailored to the request.',
  ].join('\n')
}

export function extractJson(text) {
  const trimmed = String(text ?? '').trim()
  const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(trimmed)
  for (const candidate of fenced ? [fenced[1].trim(), trimmed] : [trimmed]) {
    try { return JSON.parse(candidate) } catch {}
    const start = candidate.indexOf('{'), end = candidate.lastIndexOf('}')
    if (start >= 0 && end > start) { try { return JSON.parse(candidate.slice(start, end + 1)) } catch {} }
  }
  return null
}

const aiError = (code, status, reason) => new LocalHubError(code, status, undefined, reason ? { reason } : undefined)

function readDocument(value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw aiError('LH_INVALID_INPUT', 400, 'AI_DOCUMENT_INVALID')
  try { return normalizeDocument(value) }
  catch (error) {
    throw aiError('LH_INVALID_INPUT', 400, error.message === 'WORKFLOW_DOCUMENT_TOO_LARGE' ? 'AI_DOCUMENT_TOO_LARGE' : 'AI_DOCUMENT_INVALID')
  }
}

function normalizePrompt(value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string' || value.length > 8000 || value.includes('\u0000')) throw aiError('LH_INVALID_INPUT', 400, 'AI_PROMPT_INVALID')
  return value.trim()
}

function fallbackDocument({ name, description, prompt }) {
  const title = String(name || 'Workflow').trim().slice(0, 120) || 'Workflow'
  const intro = String(description || prompt || '').trim() || 'Generated by OFM Workflow Studio.'
  return `# ${title}\n\n${intro}\n`
}

function preserveModelAssignments(graphInput, current) {
  const currentGraph = current?.graph
  if (!currentGraph) return graphInput
  const input = structuredClone(graphInput)
  input.settings = { ...(input.settings ?? {}) }
  if (currentGraph.settings?.defaultModel) input.settings.defaultModel = currentGraph.settings.defaultModel
  const previous = new Map((currentGraph.nodes ?? []).map(node => [node.id, node]))
  input.nodes = (input.nodes ?? []).map(node => {
    const old = node?.id ? previous.get(node.id) : null
    if (!old || !node || typeof node !== 'object') return node
    const config = { ...(node.config ?? {}) }
    if (old.config?.model) config.model = old.config.model
    if (node.type === 'loop' && Array.isArray(old.config?.steps) && Array.isArray(config.steps)) {
      config.steps = config.steps.map((step, index) => {
        const prior = old.config.steps[index]
        if (prior && step && prior.type === step.type && prior.config?.model) {
          return { ...step, config: { ...(step.config ?? {}), model: prior.config.model } }
        }
        return step
      })
    }
    return { ...node, config }
  })
  return input
}

function selectCandidateModels(rows, preferred, limit = 56) {
  const valid = (Array.isArray(rows) ? rows : []).filter(row => row && typeof row.id === 'string' && row.id)
  const selected = []
  const seen = new Set()
  const add = row => {
    if (!row || seen.has(row.id) || selected.length >= limit) return
    seen.add(row.id)
    selected.push({ id: row.id, contextWindow: Number.isFinite(row.contextWindow) ? row.contextWindow : null, efforts: Array.isArray(row.efforts) ? row.efforts.slice(0, 12) : [] })
  }
  if (preferred) add(valid.find(row => row.id === preferred))
  const providers = new Map()
  for (const row of valid) {
    const slash = row.id.indexOf('/')
    const provider = slash > 0 ? row.id.slice(0, slash) : 'other'
    if (!providers.has(provider)) providers.set(provider, [])
    providers.get(provider).push(row)
  }
  const groups = [...providers.values()].map(group => group.sort((left, right) =>
    (right.contextWindow ?? 0) - (left.contextWindow ?? 0)
    || (right.efforts?.length ?? 0) - (left.efforts?.length ?? 0)
    || left.id.localeCompare(right.id)))
  groups.sort((left, right) => (right[0]?.contextWindow ?? 0) - (left[0]?.contextWindow ?? 0))
  for (let index = 0; selected.length < limit; index++) {
    let added = false
    for (const group of groups) {
      if (!group[index]) continue
      add(group[index])
      added = true
      if (selected.length >= limit) break
    }
    if (!added) break
  }
  return selected
}

function buildGraphFromParsed(parsed, { document, current, preserveModels, prompt }) {
  const rawGraph = parsed.graph ?? { nodes: parsed.nodes, edges: parsed.edges, variables: parsed.variables, settings: parsed.settings }
  if (!rawGraph || typeof rawGraph !== 'object' || Array.isArray(rawGraph)) throw new Error('AI_PLAN_INVALID')
  let graphInput = structuredClone(rawGraph)
  if (!Array.isArray(graphInput.tasks) && Array.isArray(parsed.tasks)) graphInput.tasks = parsed.tasks
  if (graphInput.document === undefined) graphInput.document = parsed.document ?? document
  if (preserveModels) graphInput = preserveModelAssignments(graphInput, current)
  const graph = normalizeGraph(graphInput)
  if (!graph.document) graph.document = document || current?.graph?.document || fallbackDocument({ name: parsed.name, description: parsed.description, prompt })
  if (!graph.tasks.length) graph.tasks = deriveTasksFromGraph(graph)
  if (graph.nodes.every(node => node.position.x === 0 && node.position.y === 0)) graph.nodes = autoLayout(graph.nodes, graph.edges)
  return graph
}

function finalizeWorkflowPlan(parsed, { document, current, preserveModels, prompt }) {
  const graph = buildGraphFromParsed(parsed, { document, current, preserveModels, prompt })
  const validation = validateGraph(graph)
  const taskCycle = graph.tasks.length > 0 && !taskTopologicalOrder(graph.tasks)
  if (validation.errors.length || taskCycle) throw new Error(taskCycle ? 'WORKFLOW_TASK_CYCLE' : validation.errors.map(row => row.code).join(', '))
  return {
    name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim().slice(0, 120) : 'AI workflow',
    description: typeof parsed.description === 'string' ? parsed.description.slice(0, 800) : '',
    explanation: typeof parsed.explanation === 'string' ? parsed.explanation.slice(0, 2000) : '',
    graph,
    validation: { ok: validation.ok, errors: validation.errors, warnings: validation.warnings },
  }
}

function planUserContext({ request, sourceDocument, current, mode, preserveModels, documentLimit = 32000 }) {
  const currentDocument = typeof current?.graph?.document === 'string' ? current.graph.document : ''
  const currentTasks = Array.isArray(current?.graph?.tasks) ? current.graph.tasks : []
  return [
    request ? `Request: ${request}` : '',
    sourceDocument ? `Source document (Markdown):\n${sourceDocument.slice(0, documentLimit)}` : '',
    currentDocument && currentDocument !== sourceDocument ? `Existing workflow document (Markdown):\n${currentDocument.slice(0, 24000)}` : '',
    current ? `Current workflow JSON:\n${JSON.stringify({ name: current.name, description: current.description, tasks: currentTasks, graph: { ...current.graph, document: undefined, tasks: undefined } }, null, 1).slice(0, 32000)}` : '',
    `Mode: ${mode}. Preserve existing model assignments: ${preserveModels ? 'yes' : 'no'}.`,
  ].filter(Boolean).join('\n\n')
}

export function buildCliPlanPrompt({ prompt, document, current, mode = 'create', preserveModels = false } = {}) {
  const request = normalizePrompt(prompt)
  const sourceDocument = readDocument(document)
  if (!request && !sourceDocument) throw aiError('LH_INVALID_INPUT', 400, 'AI_PROMPT_INVALID')
  return [
    'You are running as a headless planning worker for OFM Workflow Studio. Complete this request purely in text.',
    'Do NOT run shell commands, do NOT edit or create files, do NOT call tools, and do NOT ask follow-up questions.',
    'Return ONLY one valid JSON object. No Markdown fences and no commentary outside the JSON.',
    '',
    systemPrompt({ current, mode, preserveModels }),
    '',
    planUserContext({ request, sourceDocument, current, mode, preserveModels, documentLimit: 256 * 1024 }),
    '',
    'Required top-level keys: name, description, explanation, document, tasks, graph.',
    'The tasks array must be a valid acyclic dependency DAG and the graph must be structurally complete and runnable with a default model or explicit node models.',
  ].join('\n')
}

export function buildCliPlanRepairPrompt({ previousPrompt, previousOutput, reason }) {
  return [
    'Your previous response could not be accepted as an OFM workflow plan.',
    `Validation error: ${reason}`,
    'Return ONLY the corrected complete JSON object with name, description, explanation, document, tasks and graph. No Markdown fences.',
    'Do not run commands, edit files or call tools.',
    '',
    'Previous response (truncated):',
    String(previousOutput ?? '').slice(0, 12000),
    '',
    previousPrompt,
  ].join('\n')
}

export function parseWorkflowPlanText(text, { prompt, document, current, preserveModels = false } = {}) {
  const parsed = extractJson(text)
  if (!parsed || (!parsed.graph && !parsed.nodes)) throw aiError('LH_OPERATION_FAILED', 502, 'AI_PLAN_INVALID')
  try {
    return finalizeWorkflowPlan(parsed, { document: readDocument(document), current, preserveModels, prompt: normalizePrompt(prompt) })
  } catch (error) {
    const reason = typeof error?.message === 'string' && /^[A-Z][A-Z0-9_:.-]{0,120}$/.test(error.message) ? error.message : 'AI_PLAN_INVALID'
    throw aiError('LH_OPERATION_FAILED', 502, reason)
  }
}

export async function generateWorkflowPlan({ chat, models, prompt, document, current, mode = 'create', model, preserveModels = false, signal } = {}) {
  const request = normalizePrompt(prompt)
  const sourceDocument = readDocument(document)
  if (!request && !sourceDocument) throw aiError('LH_INVALID_INPUT', 400, 'AI_PROMPT_INVALID')
  if (typeof chat !== 'function') throw aiError('LH_NOT_READY', 503, 'MODEL_RUNTIME_UNAVAILABLE')
  let selectedModel = typeof model === 'string' && model.trim() ? model.trim() : ''
  if (!selectedModel && typeof models === 'function') {
    const rows = await models().catch(() => [])
    selectedModel = Array.isArray(rows) ? rows[0]?.id ?? '' : ''
  }
  if (!selectedModel) throw aiError('LH_NOT_READY', 503, 'MODEL_NOT_CONFIGURED')

  const user = planUserContext({ request, sourceDocument, current, mode, preserveModels })
  const messages = [
    { role: 'system', content: systemPrompt({ current, mode, preserveModels }) },
    { role: 'user', content: user },
  ]
  let responseText = String((await chat({ model: selectedModel, messages, temperature: 0.2, maxTokens: 6144, json: true, signal }))?.text ?? '')
  let validationMessage = 'Response was not valid JSON.'
  for (let attempt = 0; attempt < 3; attempt++) {
    const parsed = extractJson(responseText)
    if (parsed && (parsed.graph || parsed.nodes)) {
      try {
        const plan = finalizeWorkflowPlan(parsed, { document: sourceDocument, current, preserveModels, prompt: request })
        return { plan, model: selectedModel }
      } catch (error) {
        validationMessage = error.message
      }
    } else validationMessage = 'Response was not valid JSON or missing graph.'
    if (attempt >= 2) break
    const repair = await chat({
      model: selectedModel, temperature: 0.1, maxTokens: 6144, json: true, signal,
      messages: [...messages, { role: 'assistant', content: responseText.slice(0, 6000) },
        { role: 'user', content: `Return ONLY the corrected JSON object. Include graph, tasks and document. Fix: ${validationMessage}` }],
    })
    responseText = String(repair?.text ?? '')
  }
  throw aiError('LH_OPERATION_FAILED', 502, validationMessage.startsWith('WORKFLOW_') ? validationMessage : 'AI_PLAN_INVALID')
}

export async function planWorkflowTasks({ chat, models, prompt, document, tasks = [], graph, model, mode = 'generate', signal } = {}) {
  if (!['generate', 'assess', 'dependencies'].includes(mode)) throw aiError('LH_INVALID_INPUT', 400, 'AI_TASK_MODE_INVALID')
  const request = normalizePrompt(prompt)
  const sourceDocument = readDocument(document)
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : []
  const currentTasks = normalizeTasks(Array.isArray(tasks) ? tasks : [], nodes)
  if (mode === 'generate' && !request && !sourceDocument && !currentTasks.length) throw aiError('LH_INVALID_INPUT', 400, 'AI_PROMPT_INVALID')
  if (mode !== 'generate' && !currentTasks.length) throw aiError('LH_INVALID_INPUT', 400, 'AI_TASKS_REQUIRED')
  if (typeof chat !== 'function') throw aiError('LH_NOT_READY', 503, 'MODEL_RUNTIME_UNAVAILABLE')
  let selectedModel = typeof model === 'string' && model.trim() ? model.trim() : ''
  if (!selectedModel && typeof models === 'function') {
    const rows = await models().catch(() => [])
    selectedModel = Array.isArray(rows) ? rows[0]?.id ?? '' : ''
  }
  if (!selectedModel) throw aiError('LH_NOT_READY', 503, 'MODEL_NOT_CONFIGURED')

  const taskShape = 'Each task: {"id":"t-...","title":"...","description":"...","difficulty":"easy"|"medium"|"hard"|"expert","difficultyScore":1-100,"difficultyReason":"...","status":"todo","dependsOn":["t-..."],"acceptance":"...","estimateMinutes":30,"nodeIds":["n-..."]}'
  const instruction = mode === 'generate'
    ? `Create a task breakdown and dependency DAG from the request/document. ${taskShape} Return ONLY JSON: {"tasks":[...],"explanation":"..."}. Dependencies must be acyclic and reference other task ids. Estimate difficulty from reasoning depth, ambiguity, risk and verification effort.`
    : mode === 'assess'
      ? `Re-assess difficulty for the existing tasks. Keep every existing task id and do not add/remove tasks. Return ONLY JSON: {"tasks":[{"id":"...","difficulty":"easy"|"medium"|"hard"|"expert","difficultyScore":1-100,"difficultyReason":"..."}],"explanation":"..."}.`
      : `Infer or repair the dependency DAG for the existing tasks. Keep every task id and preserve tasks that need no change. Return ONLY JSON: {"dependencies":[{"id":"...","dependsOn":["other task id"]}],"explanation":"..."}. Dependencies must be acyclic, cannot include self or unknown ids.`
  const nodeSummary = nodes.slice(0, 80).map(node => ({ id: node.id, type: node.type, name: node.name }))
  const user = [
    request ? `Request: ${request}` : '',
    sourceDocument ? `Document (Markdown):\n${sourceDocument.slice(0, 28000)}` : '',
    currentTasks.length ? `Existing tasks:\n${JSON.stringify(currentTasks.map(task => ({
      id: task.id, title: task.title, description: task.description, difficulty: task.difficulty,
      difficultyScore: task.difficultyScore, dependsOn: task.dependsOn, acceptance: task.acceptance, nodeIds: task.nodeIds,
    })), null, 1).slice(0, 24000)}` : '',
    nodeSummary.length ? `Workflow nodes available for nodeIds:\n${JSON.stringify(nodeSummary).slice(0, 8000)}` : '',
  ].filter(Boolean).join('\n\n')
  const messages = [
    { role: 'system', content: `You are the OFM task planner. ${instruction} Do not include Markdown fences.` },
    { role: 'user', content: user },
  ]
  let responseText = String((await chat({ model: selectedModel, messages, temperature: 0.1, maxTokens: 4096, json: true, signal }))?.text ?? '')
  let validationMessage = 'Response was not valid JSON.'
  for (let attempt = 0; attempt < 3; attempt++) {
    const parsed = extractJson(responseText)
    if (parsed) {
      try {
        let nextTasks
        if (mode === 'generate') {
          if (!Array.isArray(parsed.tasks) || !parsed.tasks.length) throw new Error('AI_TASKS_EMPTY')
          nextTasks = normalizeTasks(parsed.tasks.map(task => ({
            ...task,
            status: task?.status && ['todo', 'in_progress', 'pending_acceptance', 'done', 'blocked'].includes(task.status) ? task.status : 'todo',
            source: task?.source ?? 'ai',
          })), nodes)
        } else if (mode === 'assess') {
          const ratings = Array.isArray(parsed.tasks) ? parsed.tasks : Array.isArray(parsed.ratings) ? parsed.ratings : []
          const byId = new Map(ratings.filter(row => row && typeof row.id === 'string').map(row => [row.id, row]))
          if (!byId.size) throw new Error('AI_TASK_RATINGS_INVALID')
          nextTasks = normalizeTasks(currentTasks.map(task => {
            const rating = byId.get(task.id)
            if (!rating) return task
            const difficulty = TASK_DIFFICULTIES.includes(rating.difficulty) ? rating.difficulty : task.difficulty
            return {
              ...task,
              difficulty,
              ...(Number.isFinite(rating.difficultyScore) ? { difficultyScore: rating.difficultyScore } : {}),
              ...(typeof rating.difficultyReason === 'string' ? { difficultyReason: rating.difficultyReason } : {}),
            }
          }), nodes)
        } else {
          const rows = Array.isArray(parsed.dependencies) ? parsed.dependencies : []
          const byId = new Map(rows.filter(row => row && typeof row.id === 'string' && Array.isArray(row.dependsOn))
            .map(row => [row.id, row.dependsOn.filter(ref => typeof ref === 'string')]))
          if (!byId.size) throw new Error('AI_TASK_DEPENDENCIES_INVALID')
          nextTasks = normalizeTasks(currentTasks.map(task => byId.has(task.id) ? { ...task, dependsOn: byId.get(task.id) } : task), nodes)
        }
        if (!nextTasks.length) throw new Error('AI_TASKS_EMPTY')
        if (!taskTopologicalOrder(nextTasks)) throw new Error('WORKFLOW_TASK_CYCLE')
        return {
          tasks: autoLayoutTasks(nextTasks),
          explanation: typeof parsed.explanation === 'string' ? parsed.explanation.slice(0, 2000) : '',
          model: selectedModel,
        }
      } catch (error) {
        validationMessage = error.message
      }
    } else validationMessage = 'Response was not valid JSON.'
    if (attempt >= 2) break
    const repair = await chat({
      model: selectedModel, temperature: 0.1, maxTokens: 4096, json: true, signal,
      messages: [...messages, { role: 'assistant', content: responseText.slice(0, 5000) },
        { role: 'user', content: `Return ONLY corrected JSON. Fix: ${validationMessage}` }],
    })
    responseText = String(repair?.text ?? '')
  }
  throw aiError('LH_OPERATION_FAILED', 502, 'AI_TASKS_INVALID')
}

export async function recommendWorkflowModel({ chat, models, prompt, document, tasks, graph, model, preferred, signal } = {}) {
  const request = normalizePrompt(prompt)
  const sourceDocument = readDocument(document)
  const taskRows = Array.isArray(tasks) ? tasks.slice(0, 80).map(task => ({
    id: typeof task?.id === 'string' ? task.id : '',
    title: typeof task?.title === 'string' ? task.title.slice(0, 140) : '',
    difficulty: typeof task?.difficulty === 'string' ? task.difficulty : '',
    acceptance: typeof task?.acceptance === 'string' ? task.acceptance.slice(0, 300) : '',
  })) : []
  const graphRows = Array.isArray(graph?.nodes) ? graph.nodes.slice(0, 80).map(node => ({
    id: node?.id, type: node?.type, name: node?.name,
  })) : []
  if (!request && !sourceDocument && !taskRows.length && !graphRows.length) throw aiError('LH_INVALID_INPUT', 400, 'AI_PROMPT_INVALID')
  if (typeof chat !== 'function') throw aiError('LH_NOT_READY', 503, 'MODEL_RUNTIME_UNAVAILABLE')
  const rows = typeof models === 'function' ? await models().catch(() => []) : []
  if (!Array.isArray(rows) || !rows.length) throw aiError('LH_NOT_READY', 503, 'MODEL_NOT_CONFIGURED')
  const currentDefault = typeof graph?.settings?.defaultModel === 'string' ? graph.settings.defaultModel : ''
  const preferredModel = typeof preferred === 'string' && preferred.trim() ? preferred.trim() : currentDefault
  const candidates = selectCandidateModels(rows, preferredModel, 56)
  const selectedModel = rows.some(row => row.id === model) ? model : candidates[0]?.id ?? rows[0].id
  const context = [
    request ? `Request: ${request}` : '',
    sourceDocument ? `Document (Markdown):\n${sourceDocument.slice(0, 16000)}` : '',
    taskRows.length ? `Tasks:\n${JSON.stringify(taskRows).slice(0, 12000)}` : '',
    graphRows.length ? `Workflow nodes:\n${JSON.stringify(graphRows).slice(0, 6000)}` : '',
  ].filter(Boolean).join('\n\n')
  const messages = [
    {
      role: 'system',
      content: [
        'You recommend one model from the provided OFM model catalog for a workflow.',
        'Return ONLY JSON: {"model":"exact candidate id","reason":"short justification","alternatives":["id",...]}.',
        'Pick exactly one id from the candidates. Consider task difficulty, context needs, reasoning/coding depth and efficiency. Never invent an id.',
      ].join('\n'),
    },
    {
      role: 'user',
      content: `Candidate models:\n${JSON.stringify(candidates)}\n\nWorkflow context:\n${context}`,
    },
  ]
  let responseText = String((await chat({ model: selectedModel, messages, temperature: 0.1, maxTokens: 1200, json: true, signal }))?.text ?? '')
  let validationMessage = 'Response was not valid JSON.'
  for (let attempt = 0; attempt < 3; attempt++) {
    const parsed = extractJson(responseText)
    if (parsed && typeof parsed.model === 'string') {
      const match = candidates.find(row => row.id === parsed.model.trim())
      if (match) {
        const alternatives = Array.isArray(parsed.alternatives)
          ? [...new Set(parsed.alternatives.filter(id => typeof id === 'string' && id !== match.id && candidates.some(row => row.id === id)))].slice(0, 4)
          : []
        return {
          recommendation: {
            model: match.id,
            reason: typeof parsed.reason === 'string' ? parsed.reason.slice(0, 1000) : '',
            alternatives,
            contextWindow: match.contextWindow,
            efforts: match.efforts,
          },
          usedModel: selectedModel,
        }
      }
      validationMessage = 'The selected model id is not in the candidate list.'
    } else validationMessage = 'Response was not valid JSON.'
    if (attempt >= 2) break
    const repair = await chat({
      model: selectedModel, temperature: 0.1, maxTokens: 1200, json: true, signal,
      messages: [...messages, { role: 'assistant', content: responseText.slice(0, 2500) },
        { role: 'user', content: `Return ONLY JSON. Choose one of these ids: ${candidates.map(row => row.id).join(', ')}. Fix: ${validationMessage}` }],
    })
    responseText = String(repair?.text ?? '')
  }
  throw aiError('LH_OPERATION_FAILED', 502, 'AI_MODEL_INVALID')
}
