import { getLocale } from '../i18n.mjs'
import type { NodeType, WorkflowNode, WorkflowEdge } from './types'

export const L = (zh: string, en: string) => getLocale() === 'en' ? en : zh

export interface NodeKind {
  type: NodeType
  label: string
  description: string
  category: 'io' | 'ai' | 'knowledge' | 'logic' | 'tools' | 'quality'
  icon: string
  tone: string
  outputs: (node?: WorkflowNode) => string[]
}

const ports = (type: NodeType, node?: WorkflowNode): string[] => {
  if (type === 'trigger' || type === 'output') return type === 'trigger' ? ['out'] : []
  if (type === 'condition') return ['true', 'false']
  if (type === 'approval') return ['approved', 'rejected']
  if (type === 'switch') {
    const cases = Array.isArray(node?.config?.cases) ? node.config.cases : []
    return [...cases.map((row: any) => `case:${row.id}`), 'default']
  }
  return ['out']
}

export const NODE_KINDS: Record<NodeType, NodeKind> = {
  trigger: {
    type: 'trigger', label: L('开始', 'Start'), description: L('工作流入口与输入参数', 'Workflow entry and input parameters'),
    category: 'io', icon: 'play', tone: 'emerald', outputs: node => ports('trigger', node),
  },
  prompt: {
    type: 'prompt', label: L('提示词模板', 'Prompt template'), description: L('渲染文本或 JSON 模板', 'Render text or JSON templates'),
    category: 'io', icon: 'text', tone: 'slate', outputs: node => ports('prompt', node),
  },
  llm: {
    type: 'llm', label: L('模型调用', 'LLM'), description: L('调用 OFM 任意可用模型', 'Call any model routed by OFM'),
    category: 'ai', icon: 'sparkles', tone: 'violet', outputs: node => ports('llm', node),
  },
  agent: {
    type: 'agent', label: L('Agent', 'Agent'), description: L('带工具循环的自主 Agent', 'Autonomous agent with a tool loop'),
    category: 'ai', icon: 'bot', tone: 'blue', outputs: node => ports('agent', node),
  },
  knowledge: {
    type: 'knowledge', label: L('知识库', 'Knowledge'), description: L('检索或基于知识库回答', 'Search or answer from the knowledge base'),
    category: 'knowledge', icon: 'book', tone: 'amber', outputs: node => ports('knowledge', node),
  },
  memory: {
    type: 'memory', label: L('记忆', 'Memory'), description: L('召回、保存或蒸馏长期记忆', 'Recall, save or distill long-term memory'),
    category: 'knowledge', icon: 'brain', tone: 'pink', outputs: node => ports('memory', node),
  },
  tool: {
    type: 'tool', label: L('工具调用', 'Tool'), description: L('调用内置或扩展工具', 'Call a built-in or installed extension tool'),
    category: 'tools', icon: 'wrench', tone: 'orange', outputs: node => ports('tool', node),
  },
  web_fetch: {
    type: 'web_fetch', label: L('网页读取', 'Web fetch'), description: L('安全抓取公开网页正文', 'Safely read a public web page'),
    category: 'tools', icon: 'globe', tone: 'cyan', outputs: node => ports('web_fetch', node),
  },
  code: {
    type: 'code', label: L('代码转换', 'Code'), description: L('隔离沙箱中的 JavaScript 转换', 'JavaScript transform in an isolated sandbox'),
    category: 'tools', icon: 'code', tone: 'teal', outputs: node => ports('code', node),
  },
  parallel: {
    type: 'parallel', label: L('并行分支', 'Parallel'), description: L('同时启动多条下游分支', 'Fork multiple downstream branches'),
    category: 'logic', icon: 'gitFork', tone: 'indigo', outputs: node => ports('parallel', node),
  },
  condition: {
    type: 'condition', label: L('条件判断', 'Condition'), description: L('按表达式选择 true / false 分支', 'Route by an expression to true / false'),
    category: 'logic', icon: 'branch', tone: 'lime', outputs: node => ports('condition', node),
  },
  switch: {
    type: 'switch', label: L('多路分支', 'Switch'), description: L('按多个条件选择分支', 'Route across multiple cases'),
    category: 'logic', icon: 'split', tone: 'lime', outputs: node => ports('switch', node),
  },
  loop: {
    type: 'loop', label: L('循环', 'Loop'), description: L('批量处理列表或迭代优化', 'Batch items or iterate with inline steps'),
    category: 'logic', icon: 'repeat', tone: 'indigo', outputs: node => ports('loop', node),
  },
  code_review: {
    type: 'code_review', label: L('代码审查', 'Code review'), description: L('CodeRabbit CLI 或 OFM 模型审查变更', 'Review changes via CodeRabbit CLI or OFM model'),
    category: 'quality', icon: 'shield', tone: 'rose', outputs: node => ports('code_review', node),
  },
  approval: {
    type: 'approval', label: L('人工审核', 'Human approval'), description: L('暂停并等待批准或拒绝', 'Pause for an approve / reject decision'),
    category: 'quality', icon: 'userCheck', tone: 'amber', outputs: node => ports('approval', node),
  },
  output: {
    type: 'output', label: L('输出', 'Output'), description: L('定义工作流最终交付结果', 'Define the final workflow result'),
    category: 'io', icon: 'flag', tone: 'emerald', outputs: node => ports('output', node),
  },
}

export const NODE_TYPE_LIST = Object.keys(NODE_KINDS) as NodeType[]

export const PALETTE_GROUPS: { id: string; label: string; types: NodeType[] }[] = [
  { id: 'io', label: L('输入与输出', 'Input & output'), types: ['trigger', 'prompt', 'output'] },
  { id: 'ai', label: L('模型与 Agent', 'Models & agents'), types: ['llm', 'agent', 'knowledge', 'memory'] },
  { id: 'tools', label: L('工具与代码', 'Tools & code'), types: ['tool', 'web_fetch', 'code'] },
  { id: 'logic', label: L('流程控制', 'Flow control'), types: ['parallel', 'condition', 'switch', 'loop'] },
  { id: 'quality', label: L('质量与交付', 'Quality & delivery'), types: ['code_review', 'approval'] },
]

export function defaultConfig(type: NodeType): Record<string, any> {
  switch (type) {
    case 'trigger': return { inputs: [{ key: 'prompt', label: L('提示词', 'Prompt'), type: 'string', required: true, default: '' }] }
    case 'prompt': return { template: '{{ input }}' }
    case 'llm': return { model: '', system: '', prompt: '{{ input | json }}', temperature: 0.3, maxTokens: 1600 }
    case 'agent': return { model: '', system: '', prompt: '{{ input | json }}', tools: [], maxSteps: 5, maxTokens: 2000, temperature: 0.2 }
    case 'knowledge': return { query: '{{ input | text }}', topK: 6, mode: 'answer', model: '' }
    case 'memory': return { mode: 'recall', query: '{{ input | text }}', scope: 'global', maxChars: 4000 }
    case 'tool': return { tool: 'web_search', input: { query: '{{ input | text }}' } }
    case 'web_fetch': return { url: '{{ input.url }}' }
    case 'code': return { code: 'return input', input: '{{ input }}', timeoutMs: 5000 }
    case 'parallel': return {}
    case 'condition': return { expression: '!empty(input)' }
    case 'switch': return { expression: 'input.kind', cases: [{ id: 'case1', label: L('分支 1', 'Case 1'), expression: '"case1"' }] }
    case 'loop': return { items: '{{ input.items }}', itemVar: 'item', maxIterations: 10, steps: [{ type: 'prompt', config: { template: '{{ item }}' } }] }
    case 'approval': return { message: L('确认继续执行？', 'Approve to continue?'), noteRequired: false }
    case 'code_review': return { scope: 'uncommitted', mode: 'auto', focus: '' }
    case 'output': return { value: '{{ input }}' }
  }
}

export const NODE_WIDTH = 252
export const NODE_HEADER_HEIGHT = 44

export function nodePorts(node: WorkflowNode): { inputs: string[]; outputs: string[] } {
  return { inputs: node.type === 'trigger' ? [] : ['in'], outputs: NODE_KINDS[node.type].outputs(node) }
}

export function portLabel(port: string): string {
  if (port === 'true') return L('是', 'True')
  if (port === 'false') return L('否', 'False')
  if (port === 'approved') return L('批准', 'Approved')
  if (port === 'rejected') return L('拒绝', 'Rejected')
  if (port === 'default') return L('默认', 'Default')
  if (port.startsWith('case:')) return port.slice(5)
  return port
}

export function summarizeNode(node: WorkflowNode, defaultModel = ''): string {
  const config = node.config ?? {}
  if (node.type === 'llm' || node.type === 'agent') return config.model || (defaultModel ? L(`继承默认 · ${defaultModel}`, `Inherits · ${defaultModel}`) : L('未选择模型', 'No model selected'))
  if (node.type === 'condition') return String(config.expression ?? '').slice(0, 60) || L('未配置条件', 'No condition')
  if (node.type === 'code_review') return String(config.scope ?? 'uncommitted')
  if (node.type === 'web_fetch') return String(config.url ?? '').slice(0, 44)
  if (node.type === 'prompt') return String(config.template ?? '').slice(0, 44)
  if (node.type === 'knowledge') return `${config.mode ?? 'answer'} · top ${config.topK ?? 6}`
  if (node.type === 'memory') return String(config.mode ?? 'recall')
  if (node.type === 'approval') return L('等待人工确认', 'Human gate')
  if (node.type === 'loop') return L(`${config.steps?.length ?? 0} 个步骤`, `${config.steps?.length ?? 0} steps`)
  if (node.type === 'tool') return String(config.tool ?? '')
  return ''
}

export function nextNodeId(nodes: WorkflowNode[], type: NodeType): string {
  const used = new Set(nodes.map(node => node.id))
  let index = 1
  let id = `n-${type.replace('_', '-')}-${index}`
  while (used.has(id)) { index++; id = `n-${type.replace('_', '-')}-${index}` }
  return id
}

export function nextEdgeId(edges: WorkflowEdge[]): string {
  const used = new Set(edges.map(edge => edge.id))
  let index = edges.length + 1
  let id = `e${index}`
  while (used.has(id)) { index++; id = `e${index}` }
  return id
}

export function autoLayoutGraph(nodes: WorkflowNode[], edges: WorkflowEdge[]): WorkflowNode[] {
  const incoming = new Map(nodes.map(node => [node.id, [] as string[]]))
  const outgoing = new Map(nodes.map(node => [node.id, [] as string[]]))
  const indegree = new Map(nodes.map(node => [node.id, 0]))
  for (const edge of edges) {
    if (!incoming.has(edge.target) || !outgoing.has(edge.source)) continue
    incoming.get(edge.target)!.push(edge.source)
    outgoing.get(edge.source)!.push(edge.target)
    indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1)
  }
  const queue = nodes.filter(node => (indegree.get(node.id) ?? 0) === 0).map(node => node.id)
  const levels = new Map<string, number>()
  const order: string[] = []
  while (queue.length) {
    const id = queue.shift()!
    order.push(id)
    const level = incoming.get(id)!.reduce((max, source) => Math.max(max, (levels.get(source) ?? 0) + 1), 0)
    levels.set(id, level)
    for (const next of outgoing.get(id) ?? []) {
      indegree.set(next, (indegree.get(next) ?? 1) - 1)
      if (indegree.get(next) === 0) queue.push(next)
    }
  }
  const columns = new Map<number, number>()
  return nodes.map(node => {
    const level = levels.get(node.id) ?? 0
    const row = columns.get(level) ?? 0
    columns.set(level, row + 1)
    return { ...node, position: { x: 80 + level * 316, y: 84 + row * 164 } }
  })
}
