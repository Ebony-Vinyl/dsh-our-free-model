import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

const sourceRoot = new URL('../../vendor/channel-pack/src/', import.meta.url).href
const ts = (await import('typescript')).default
registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith(sourceRoot) && url.endsWith('.ts')) {
      const source = fs.readFileSync(fileURLToPath(url), 'utf8')
      return {
        format: 'module',
        source: ts.transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
          fileName: fileURLToPath(url),
        }).outputText,
        shortCircuit: true,
      }
    }
    return nextLoad(url, context)
  },
})

const m = await import(sourceRoot + 'trae-agent-v5-session.ts')
const sha = t => createHash('sha256').update(t, 'utf8').digest('hex')
const base = {
  updatedAt: Date.now(), contextId: 'ctx_1', history: ['h1', 'h2'],
  turn: { userMessageId: 'u', conversationId: 'c', agentRunId: 'a' },
  count: 3, prefix: 'p', calls: new Map(),
}
let failures = 0
let checks = 0
const ok = (label, cond) => {
  checks += 1
  if (cond) { console.log(`ok  ${label}`); return }
  failures += 1
  console.log(`FAIL ${label}`)
}

// 1. reserve 交出旧会话并从槽里移除
let r1 = m.reserveAgentV5Session('k1')
ok('reserve 首次 previous=undefined', r1.previous === undefined)
m.publishAgentV5Session('k1', base, { completed: true, historyUpdated: true, token: r1.token })
ok('发布后 peek 可取', m.peekAgentV5Session('k1')?.contextId === 'ctx_1')
let r2 = m.reserveAgentV5Session('k1')
ok('reserve 取到旧会话', r2.previous?.contextId === 'ctx_1')
ok('reserve 后槽内无会话', m.peekAgentV5Session('k1') === undefined)

// 2. 旧 token 发布被挡：并发分支只有最新占位能写回
m.publishAgentV5Session('k1', base, { completed: true, historyUpdated: true, token: r1.token })
ok('旧 token 发布被挡', m.peekAgentV5Session('k1') === undefined)
m.publishAgentV5Session('k1', base, { completed: true, historyUpdated: true, token: r2.token })
ok('新 token 发布成功', m.peekAgentV5Session('k1')?.contextId === 'ctx_1')

// 3. 未动 history / 未完成 → 不发布且清槽
let r3 = m.reserveAgentV5Session('k2')
m.publishAgentV5Session('k2', base, { completed: true, historyUpdated: false, token: r3.token })
ok('historyUpdated=false 不发布', m.peekAgentV5Session('k2') === undefined)
let r4 = m.reserveAgentV5Session('k3')
m.publishAgentV5Session('k3', base, { completed: false, historyUpdated: true, token: r4.token })
ok('completed=false 不发布', m.peekAgentV5Session('k3') === undefined)

// 4. 超长 context_id / 超量 history → 不发布
let r5 = m.reserveAgentV5Session('k4')
m.publishAgentV5Session('k4', { ...base, contextId: 'x'.repeat(2049) }, { completed: true, historyUpdated: true, token: r5.token })
ok('context_id>2048 不发布', m.peekAgentV5Session('k4') === undefined)

// 5. history 累积上限：600 条不应再被判 invalid
const h = new m.AgentV5History()
let invalid = 0
for (let i = 0; i < 600; i += 1) if (h.add('id' + String(i).padStart(6, '0')) === 'invalid') invalid += 1
ok(`600 条 history id 全部接受（invalid=${invalid}）`, invalid === 0 && h.size === 600)
ok('byteLength 与内容一致', h.byteLength === h.values().reduce((n, s) => n + s.length, 0))
ok('replace 报告实际删除', h.replace(['id000001']) === true && h.replace(['nope']) === false)

// ── 工具声明指纹门（对齐 work2api v5Fingerprint 把 tools/tool_choice 编进哈希）──
const mkTools = entries => new Map(entries.map(([n, d, p]) => [n, { name: n, description: d, parameters: p }]))
const toolsA = mkTools([['bash', 'run', '{"a":1}'], ['read', 'read file', '{"b":2}']])
const digestA = m.agentV5ToolDigest(toolsA)

ok('工具声明顺序不影响指纹',
  m.agentV5ToolDigest(mkTools([['read', 'read file', '{"b":2}'], ['bash', 'run', '{"a":1}']])) === digestA)
ok('description 变则指纹变',
  m.agentV5ToolDigest(mkTools([['bash', 'run shell', '{"a":1}'], ['read', 'read file', '{"b":2}']])) !== digestA)
ok('parameters 变则指纹变',
  m.agentV5ToolDigest(mkTools([['bash', 'run', '{"a":2}'], ['read', 'read file', '{"b":2}']])) !== digestA)
ok('新增工具则指纹变',
  m.agentV5ToolDigest(mkTools([['bash', 'run', '{"a":1}'], ['read', 'read file', '{"b":2}'], ['x', 'y', '{}']])) !== digestA)
ok('undefined 与空 Map 同指纹', m.agentV5ToolDigest(undefined) === m.agentV5ToolDigest(new Map()))

// plan 门：工具指纹一致才续接；一变就退回全量。
const msgs = [
  { role: 'user', content: 'hi' },
  { role: 'assistant', content: 'ok' },
  { role: 'user', content: 'next' },
]
const session = {
  updatedAt: Date.now(), contextId: 'ctx_t', history: ['h1'],
  turn: { userMessageId: 'u', conversationId: 'c', agentRunId: 'a' },
  count: 1, prefix: m.agentV5MessageDigest(msgs.slice(0, 1)),
  tools: digestA, calls: new Map(), reply: sha('ok'),
}
ok('工具指纹一致时命中续接（kind=user）',
  m.planAgentV5Resume(session, msgs, digestA)?.resume?.kind === 'user')
ok('工具指纹变化时退回全量',
  m.planAgentV5Resume(session, msgs, m.agentV5ToolDigest(mkTools([['bash', 'run', '{"a":1}']]))) === undefined)
ok('工具指纹一致但前缀不一致时仍退回全量',
  m.planAgentV5Resume(session, [{ role: 'user', content: 'changed' }, msgs[1], msgs[2]], digestA) === undefined)

// 门 1 单位回归：真实跨轮场景里 `count` 是本轮已发出的消息数（不含即将生成的
// assistant）。即上一轮发 M 条，本轮是 M+2 条（assistant + 新 user）。
// 旧式 `messages.length < count + 2` 正好卡在边界，只要上一轮不是以工具调用
// 收尾、或少了一条中间消息，就会直接假。
const turn1 = [
  { role: 'user', content: 'first' },
  { role: 'assistant', content: 'done' },
  { role: 'user', content: 'second' },
]
const crossTurn = {
  updatedAt: Date.now(), contextId: 'ctx_cross', history: ['h1', 'h2'],
  turn: { userMessageId: 'u', conversationId: 'c', agentRunId: 'a' },
  count: 1, prefix: m.agentV5MessageDigest(turn1.slice(0, 1)),
  tools: digestA, calls: new Map(), reply: sha('done'),
}
ok('跨轮纯文本轮命中续接',
  m.planAgentV5Resume(crossTurn, turn1, digestA)?.resume?.kind === 'user')
ok('无新增（长度未变）时退回全量',
  m.planAgentV5Resume(crossTurn, turn1.slice(0, 1), digestA) === undefined)

// 多步工具链跨轮：上一轮以 ToolSearch → DeferExecuteTool 两跳收尾，
// 本轮 messages = 旧前缀 + assistant/tool 交错 + 新 user。
// 这些 assistant/tool 都已由本进程发过、已在上游历史里，尾部形状不应把它们当陌生人。
const callA = { id: 'callA', type: 'function', function: { name: 'ToolSearch', arguments: '{"q":1}' } }
const callB = { id: 'callB', type: 'function', function: { name: 'DeferExecuteTool', arguments: '{"t":1}' } }
const multi = [
  { role: 'user', content: 'first' },
  { role: 'assistant', content: '', tool_calls: [callA] },
  { role: 'tool', tool_call_id: 'callA', content: 'r1' },
  { role: 'assistant', content: '', tool_calls: [callB] },
  { role: 'tool', tool_call_id: 'callB', content: 'r2' },
  { role: 'user', content: 'second' },
]
const multiSession = {
  updatedAt: Date.now(), contextId: 'ctx_multi', history: ['h1', 'h2', 'h3'],
  turn: { userMessageId: 'u', conversationId: 'c', agentRunId: 'a' },
  count: 1, prefix: m.agentV5MessageDigest(multi.slice(0, 1)),
  tools: digestA,
  calls: new Map([
    ['callA', { wire: 'ToolSearch', name: 'ToolSearch', args: sha('{"q":1}') }],
    ['callB', { wire: 'DeferExecuteTool', name: 'DeferExecuteTool', args: sha('{"t":1}') }],
  ]),
  reply: sha(''),
}
ok('多步工具链跨轮命中续接（kind=user）',
  m.planAgentV5Resume(multiSession, multi, digestA)?.resume?.kind === 'user')
ok('多步工具链里出现未记录调用时退回全量',
  m.planAgentV5Resume(multiSession, [multi[0], multi[1], multi[2], multi[3], multi[4], multi[5]]
    .map((x, i) => i === 3 ? { ...x, tool_calls: [{ ...callB, id: 'callX' }] } : x), digestA) === undefined)

if (failures > 0) {
  console.error(`FAIL ${failures}/${checks} checks failed`)
  process.exitCode = 1
} else {
  console.log(`ok  ${checks} checks passed`)
}
