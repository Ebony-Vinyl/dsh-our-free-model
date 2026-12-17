/**
 * MiniMax 账号渠道的工具调用必须带上工具名。
 *
 * 共享网关（`toOpenAiSse` → `consumeChunk`）只从 `tool-call-delta` 上取
 * `function.name`，终态的 `block-end` 被整块忽略。所以消费侧若把名字只写在
 * `block-end` 上，调用方拿到的就是一个没有名字的 tool_call，无法执行——
 * 现象是「模型答了话，却从没调用过工具」。
 *
 * 这里直接驱动 MiniMax 的 SSE 消费者，把它产出的 chunk 当成契约来断言，
 * 不回退修复就必须变红。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
    if (context.parentURL?.startsWith(sourceRoot) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

const { consumeMinimaxSse } = await import('../vendor/channel-pack/src/minimax-messages.ts')

/** 把事件列表拼成 `response.body` 能吃的字节流。 */
const bodyOf = events => new Response(
  events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join(''),
).body

/** 真实抓到的形状：tool_use 的 name 只在 content_block_start 里出现一次。 */
const toolTurn = () => bodyOf([
  ['message_start', { type: 'message_start', message: { usage: { input_tokens: 9 } } }],
  ['content_block_start', {
    type: 'content_block_start',
    index: 1,
    content_block: { type: 'tool_use', id: 'call_mm_1', name: 'get_weather', input: {} },
  }],
  ['content_block_delta', {
    type: 'content_block_delta',
    index: 1,
    delta: { type: 'input_json_delta', partial_json: '{"city":' },
  }],
  ['content_block_delta', {
    type: 'content_block_delta',
    index: 1,
    delta: { type: 'input_json_delta', partial_json: '"Beijing"}' },
  }],
  ['content_block_stop', { type: 'content_block_stop', index: 1 }],
  ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 12 } }],
  ['message_stop', { type: 'message_stop' }],
])

const collect = async () => {
  const chunks = []
  for await (const chunk of consumeMinimaxSse({ body: toolTurn() })) chunks.push(chunk)
  return chunks
}

const chunks = await collect()
const deltas = chunks.filter(chunk => chunk.type === 'tool-call-delta')
const ends = chunks.filter(chunk => chunk.type === 'block-end')

assert.ok(deltas.length > 0, 'tool_use 块应当产出 tool-call-delta')

// 核心断言：名字必须出现在流式增量上，否则共享网关拼出来的是无名调用。
assert.equal(deltas[0].name, 'get_weather', '首个 tool-call-delta 必须带工具名')
assert.equal(deltas[0].id, 'call_mm_1', '首个 tool-call-delta 必须带调用 id')
assert.ok(
  deltas.every(chunk => chunk.name === undefined || chunk.name === 'get_weather'),
  '名字不应被改写成别的东西',
)

assert.equal(
  deltas.map(chunk => chunk.argumentsDelta).join(''),
  '{"city":"Beijing"}',
  '参数分片应当原样拼成完整 JSON',
)

// 终态块自己也要正确，客户端在没有增量时会退到它。
assert.equal(ends.length, 1, '应当有一个 block-end')
assert.equal(ends[0].block.name, 'get_weather', 'block-end 也要带工具名')
assert.equal(ends[0].block.arguments, '{"city":"Beijing"}')

hooks.deregister()
console.log('ok  minimax tool_use: 流式增量带工具名，block-end 与之保持一致')
