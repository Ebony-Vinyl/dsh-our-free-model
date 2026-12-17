/**
 * checkpointFits() 只应省略「真图片」，不能按「键名」吞掉同名普通字段。
 *
 * 旧 replacer 把任何 key 为 image_url 或 data 的值都换成占位串，于是工具
 * JSON Schema 里叫 data / image_url 的子树被当成图片缩掉，续写请求的体积
 * 被低估，「装不下的续写」被判成「装得下」，多发一次上游必然 400 的请求
 * （cycles/C06 B-AUDIT §3）。
 *
 * 余量检查两侧统一到 token：窗口与输出预算本就是 token，payload/checkpoint 的字节
 * 对 ASCII 用 ESTIMATED_BYTES_PER_TOKEN 粗估，其他文字保留逐字节上界。200 KB 英文
 * payload 在 128K 窗口下被当成 20 万 token 误拒（#982）。
 *
 * 纯函数：不监听端口、不写临时文件、不 spawn 任何进程。
 * 运行：node scripts/recovery-estimate-test.mjs
 */
import { checkpointFits, ESTIMATED_BYTES_PER_TOKEN } from '../src/recovery.js'

const SCHEMA_PAD = 5000
const IMAGE_PAD = 100000
const WINDOW = 5000
const BUDGET = 4096
const CHECKPOINT = 'reasoning'

let failures = 0

const check = (name, payload, entry, expected, checkpoint = CHECKPOINT, budget = BUDGET) => {
  let actual
  try {
    actual = checkpointFits(payload, entry, checkpoint, budget)
  } catch (error) {
    failures++
    console.log('FAIL ' + name + ' — threw ' + (error?.message ?? error))
    return
  }
  const ok = actual === expected
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (ok ? '' : ' — got ' + actual + ', want ' + expected))
}

const toolPayload = properties => ({
  model: 'm',
  input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
  tools: [{
    type: 'function',
    name: 'write_blob',
    parameters: { type: 'object', properties },
  }],
})

// FIT-1：工具 schema 里叫 data 的普通子树，必须照实计入体积。
check('FIT-1 tool-schema-data-subtree-is-counted',
  toolPayload({
    data: { type: 'object', description: 'x'.repeat(SCHEMA_PAD), properties: { n: { type: 'number' } } },
  }),
  { contextWindow: WINDOW }, false)

// FIT-2：工具 schema 里叫 image_url 的普通子树同理。
check('FIT-2 tool-schema-image-url-subtree-is-counted',
  toolPayload({
    image_url: { type: 'string', description: 'y'.repeat(SCHEMA_PAD) },
  }),
  { contextWindow: WINDOW }, false)

// FIT-3：chat 车道真图片 {type:'image_url', image_url:{url:'data:'}} 仍被省略。
check('FIT-3 chat-image-url-data-uri-still-omitted', {
  model: 'm',
  messages: [{
    role: 'user',
    content: [
      { type: 'text', text: 'what is this?' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(IMAGE_PAD) } },
    ],
  }],
}, { contextWindow: WINDOW }, true)

// FIT-4：messages 车道真图片 {type:'image', source:{type:'base64', data}} 仍被省略。
check('FIT-4 messages-base64-source-still-omitted', {
  model: 'm',
  messages: [{
    role: 'user',
    content: [
      { type: 'text', text: 'what is this?' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'B'.repeat(IMAGE_PAD) } },
    ],
  }],
}, { contextWindow: WINDOW }, true)

// FIT-5：responses 车道真图片 {type:'input_image', image_url:'data:'} 仍被省略。
check('FIT-5 responses-input-image-still-omitted', {
  model: 'm',
  input: [{
    role: 'user',
    content: [
      { type: 'input_text', text: 'what is this?' },
      { type: 'input_image', image_url: 'data:image/png;base64,' + 'C'.repeat(IMAGE_PAD) },
    ],
  }],
}, { contextWindow: WINDOW }, true)

// FIT-6：普通对象里的 data 字段（父对象 type 不是 base64）必须计入。
check('FIT-6 plain-object-data-field-is-counted', {
  model: 'm',
  meta: { type: 'object', data: 'x'.repeat(4000) },
}, { contextWindow: WINDOW }, false)

// FIT-7：blob: URL 不是 data: 内联图片，不能被当图片省略（保守方向：计入体积）。
check('FIT-7 blob-url-is-counted', {
  model: 'm',
  messages: [{
    role: 'user',
    content: [
      { type: 'text', text: 'what is this?' },
      { type: 'image_url', image_url: { url: 'blob:http://localhost/' + 'D'.repeat(4000) } },
    ],
  }],
}, { contextWindow: WINDOW }, false)

// FIT-8：contextWindow 缺失或非有限时保持既有早退（直接认为装得下）。
check('FIT-8a missing-context-window-is-a-fit', { model: 'm' }, {}, true)
check('FIT-8b non-finite-context-window-is-a-fit', { model: 'm' }, { contextWindow: Number.NaN }, true)

// FIT-9：estimated tokens + budget 恰好等于窗口时严格判 false（只有严格小于才放行）。
const exactPayload = {
  model: 'm',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
}
const exactBytes = Buffer.byteLength(JSON.stringify(exactPayload), 'utf8')
const exactTokens = Math.ceil(exactBytes / ESTIMATED_BYTES_PER_TOKEN)
check('FIT-9 exact-equality-is-not-a-fit',
  exactPayload, { contextWindow: exactTokens + BUDGET }, false, '', BUDGET)

// FIT-10：窗口与预算按 token 计。200 KB 英文 payload 约 66K 估算 token + 8K 输出，
// 在 128K 窗口下放行；旧实现按字节比成 208K token，把恢复直接拒死。
const bigPayload = text => ({ model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text }] }] })
check('FIT-10 ascii-payload-is-measured-in-tokens',
  bigPayload('a'.repeat(200000)), { contextWindow: 128000 }, true, 'reasoning', 8192)

// FIT-11：相同字数的汉字可能需要完全不同的 token 数。无分词器时
// 不承诺 6 万字一定放得下，保留原本对纯非 ASCII 文本的保守上界。
check('FIT-11a cjk-payload-that-fits-even-at-the-byte-bound',
  bigPayload('中'.repeat(35000)), { contextWindow: 128000 }, true, 'reasoning', 8192)
check('FIT-11c uncertain-cjk-payload-keeps-the-existing-bound',
  bigPayload('中'.repeat(60000)), { contextWindow: 128000 }, false, 'reasoning', 8192)
check('FIT-11b cjk-payload-over-the-window-is-refused',
  bigPayload('中'.repeat(400000)), { contextWindow: 128000 }, false, 'reasoning', 8192)

// FIT-12：checkpoint 阈值同样按 token：10 万字节 ≈ 3.4 万 token，不到剩余窗口
// （128K - 8K = 120K token）的一半，放行；20 万字节 ≈ 6.7 万 token，超过一半，拒绝。
check('FIT-12a checkpoint-bytes-below-half-window-fit',
  bigPayload('hi'), { contextWindow: 128000 }, true, 'r'.repeat(100000), 8192)
check('FIT-12b checkpoint-bytes-above-half-window-are-refused',
  bigPayload('hi'), { contextWindow: 128000 }, false, 'r'.repeat(200000), 8192)

// A byte-level tokenizer can split a single Han character or emoji into
// several tokens. A universal bytes-per-token divisor undercounts these.
check('FIT-13 dense-han-does-not-borrow-the-ascii-discount',
  bigPayload('猫'.repeat(50000)), { contextWindow: 128000 }, false, 'reasoning', 8192)
check('FIT-14 supplementary-han-can-require-four-tokens',
  bigPayload('𠮷'.repeat(32000)), { contextWindow: 128000 }, false, 'reasoning', 8192)
check('FIT-15 emoji-checkpoint-keeps-the-half-window-reserve',
  bigPayload('hi'), { contextWindow: 128000 }, false, '🐈'.repeat(24000), 8192)
check('FIT-16 mixed-text-still-gets-the-ascii-discount',
  bigPayload('中'.repeat(25000) + 'word '.repeat(20000)), { contextWindow: 128000 }, true, 'reasoning', 8192)
check('FIT-17 one-token-under-the-window-is-a-fit',
  exactPayload, { contextWindow: exactTokens + BUDGET + 1 }, true, '', BUDGET)

console.log(failures === 0 ? '\nall recovery-estimate checks passed' : '\n' + failures + ' check(s) failed')
process.exitCode = failures === 0 ? 0 : 1
