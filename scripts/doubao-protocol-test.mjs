/**
 * 豆包协议层单测：帧解析、围栏过滤、提示词/请求体、目录与额度、错误分类。
 *
 * 协议模块不 import 宿主模块，但仍以 `.ts` 源码存在；这里用仓库自带的 esbuild
 * 先把它打成一份临时 ESM，再按普通 JS 断言 —— 与其它 `scripts/*-test.mjs` 的
 * 加载方式同源，不需要 tsx/ts-node。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import esbuild from 'esbuild'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-doubao-protocol-'))
const outfile = path.join(scratch, 'doubao-protocol.mjs')
const root = fileURLToPath(new URL('..', import.meta.url))
await esbuild.build({
  entryPoints: [path.join(root, 'vendor/channel-pack/src/doubao-protocol.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile,
  external: ['node:*'],
  logLevel: 'silent',
})
const protocol = await import(pathToFileURL(outfile).href)

const profileOutfile = path.join(scratch, 'doubao-profile.mjs')
await esbuild.build({
  entryPoints: [path.join(root, 'vendor/channel-pack/src/doubao-profile.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile: profileOutfile,
  external: ['node:*'],
  logLevel: 'silent',
})
const profile = await import(pathToFileURL(profileOutfile).href)

// 1. 三行一帧：多帧、跨帧 data、CRLF、注释行、半截尾巴。
{
  const raw = 'id:1\nevent:STREAM_CHUNK\ndata:{"a":1}\r\n\r\nid:2\nevent:x\ndata:line1\ndata:line2\n\nid:3\nevent:PART\ndata:{"b":'
  const { frames, rest } = protocol.parseDoubaoFrames(raw)
  assert.equal(frames.length, 2)
  assert.equal(frames[0].event, 'STREAM_CHUNK')
  assert.deepEqual(JSON.parse(frames[0].data), { a: 1 })
  assert.equal(frames[1].data, 'line1\nline2')
  assert.equal(rest, 'id:3\nevent:PART\ndata:{"b":')
  console.log('ok  frames: multi-frame, multi-line data, CRLF and half frame')
}

// 2. 思考块 id 与 CHUNK_DELTA：思考不能串进正文。
{
  const into = { answer: [], thinking: [] }
  const state = protocol.createDoubaoBlockState()
  protocol.collectDoubaoBlocks({ block_type: 10040, block_id: 'th-1', content: { text_block: { text: '先想' } } }, into, state)
  protocol.collectDoubaoBlocks({ id: 'th-1', text: '再想' }, into, state)
  protocol.collectDoubaoBlocks({ block_type: 10000, block_id: 'tx-1', content: { text_block: { text: '答案' } } }, into, state)
  protocol.collectDoubaoBlocks({ text: '继续' }, into, state)
  assert.equal(into.thinking.join(''), '先想再想')
  assert.equal(into.answer.join(''), '答案继续')
  console.log('ok  blocks: thinking block id routes deltas to reasoning')
}

// 3. 围栏过滤：正文实时吐、围栏摘除、未闭合不吞内容。
{
  const filter = new protocol.DoubaoTextFilter()
  let visible = ''
  for (const piece of ['你好', '，世界', '\n```doubao', '-tool\n{"name":"read",', '"arguments":{"path":"/a"}}\n```', '\n结束']) {
    visible += filter.push(piece)
  }
  const tail = filter.finish()
  visible += tail.text
  assert.equal(visible, '你好，世界\n\n结束')
  assert.deepEqual(tail.calls, [{ name: 'read', arguments: { path: '/a' } }])

  const unclosed = new protocol.DoubaoTextFilter()
  assert.equal(unclosed.push('正文```doubao-tool\n{"name":'), '正文')
  assert.equal(unclosed.finish().text, '```doubao-tool\n{"name":')
  assert.deepEqual(unclosed.finish().calls, [])
  console.log('ok  fence filter: streams prose, extracts tool fence, keeps unclosed fence')
}

// 3b. 首帧与增量合并：累计快照不能把开头说两遍。
{
  assert.equal(protocol.assembleDoubaoText('你好', '，世界'), '你好，世界')
  assert.equal(protocol.assembleDoubaoText('你好', '你好，世界'), '你好，世界')
  assert.equal(protocol.assembleDoubaoText('', '增量'), '增量')
  assert.equal(protocol.assembleDoubaoText('只有开头', ''), '只有开头')
  console.log('ok  assemble: opening + delta and cumulative snapshot both handled')
}

// 4. 提示词：0.1.7 的 role/toolCalls 与 0.1.5 的包裹结果都要能回放。
{
  const prompt = protocol.buildDoubaoPrompt('sys', [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read', arguments: '{"path":"/a"}' }] },
    { role: 'tool', toolCallId: 'c1', content: 'ok' },
    { role: 'user', content: [{ type: 'tool-result', toolCallId: 'c2', content: 'wrapped' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
  ])
  assert.match(prompt, /^\[system\] sys\n\nhi/)
  assert.match(prompt, /```doubao-tool\n\{"name":"read","arguments":\{"path":"\/a"\}\}\n```/)
  assert.match(prompt, /\[tool_result c1\] ok/)
  assert.match(prompt, /\[tool_result c2\] wrapped/)
  assert.match(prompt, /\[assistant\] done$/)
  console.log('ok  prompt: system, user, assistant toolCalls, tool result, wrapped result')
}

// 5. 请求体：模型键/档位/深度思考在三处一致。
{
  const body = protocol.buildDoubaoChatBody({
    prompt: 'p',
    modelKey: '3',
    level: { id: 'high', name: '高', level: 5 },
    deepThink: true,
    toolContract: 'TOOLS',
  })
  const option = body.option
  assert.equal(body.messages[0].content_block[0].content.text_block.text, 'p\n\nTOOLS')
  assert.equal(option.conversation_init_ext.model_item_key, '3')
  assert.equal(option.model_config.model_item_key, '3')
  assert.equal(option.model_config.reasoning_effort, 5)
  assert.equal(option.aggregate_params.reasoning_effort, '5')
  assert.equal(option.need_deep_think, 3)
  assert.equal(body.ext.use_deep_think, '3')
  assert.equal(body.client_meta.conversation_id, '')
  console.log('ok  body: model key and effort consistent in option/ext/client_meta')
}

// 6. 目录：过滤工作任务模型、保留档位与角标。
{
  const catalog = protocol.parseDoubaoCatalog({ data: { entry_list: [
    { action_bar_key: 'coco_deep_thinking', active_switch_conf: { menu_conf_v2: { model_list: { item_list: [
      { model_item_key: '3', name: '豆包 2.1 Turbo', tag_list: [{ text: '专家' }], reasoning_effort_config: { option_list: [{ level: 3, name: '低' }, { level: 5, name: '高' }] } },
      { model_item_key: '5', name: '工作任务 图片生成', default_mode: '3' },
      { model_item_key: 'person-xxx', name: '角色模型' },
      { model_item_key: '中文键', name: '非法' },
    ] } } } },
  ] } })
  assert.deepEqual(catalog.map(item => item.id), ['3', 'person-xxx'])
  assert.equal(catalog[0].reasoning, true)
  assert.equal(catalog[0].badge, '专家')
  assert.deepEqual(catalog[0].levels.map(level => level.level), [3, 5])
  assert.equal(catalog[1].reasoning, true)
  console.log('ok  catalog: task models and illegal keys filtered, levels kept')
}

// 7. 额度：两个 section 都读，缺金额时用百分比，不编总额。
{
  const quota = protocol.parseDoubaoQuota({ data: {
    window_limit_section: { window_limit_groups: [{ feature_group_name: '月度额度', window_limits: [
      { window_type: 4, used_percent: 35.5, start_time: 100, end_time: 200, total_amount: '2,100', used_amount: '745' },
    ] }] },
    incentive_quota_section: { window_limit_groups: [{ window_limits: [{ window_type: 3, used_percent: 100 }] }] },
  } })
  assert.equal(quota.windows.length, 2)
  assert.equal(quota.windows[0].remainingPercent, 64.5)
  assert.equal(quota.windows[0].label, '月度额度')
  assert.equal(quota.windows[1].label, '活动赠送额度')
  assert.equal(quota.exhausted, false)
  assert.equal(quota.error, undefined)
  console.log('ok  quota: both sections parsed, percent fallback kept')
}

// 8. 错误分类：风控/失效/传输/截断分得开。
{
  assert.equal(protocol.classifyDoubaoFailure({ code: 710022004 }).kind, 'risk')
  assert.equal(protocol.classifyDoubaoFailure({ code: 710012001 }).kind, 'auth')
  assert.equal(protocol.classifyDoubaoFailure({ status: 401 }).kind, 'auth')
  assert.equal(protocol.classifyDoubaoFailure({ status: 429 }).kind, 'rate')
  assert.equal(protocol.classifyDoubaoFailure({ status: 402 }).kind, 'quota')
  assert.equal(protocol.classifyDoubaoFailure({ transport: true }).kind, 'transport')
  assert.equal(protocol.classifyDoubaoFailure({ truncated: true }).kind, 'truncated')
  console.log('ok  errors: risk control is terminal, 429 rate, 402 quota, expired session, transport and truncation classified')
}

// 9. 凭据：核心 cookie 缺失要给出可读原因，而不是静默当已登录。
{
  const bad = protocol.parseDoubaoCredential(JSON.stringify({ version: 1, cookieHeader: 'ttwid=e' }))
  assert.equal(bad.credential, undefined)
  assert.match(bad.reason, /sessionid/)
  const good = protocol.parseDoubaoCredential(JSON.stringify({
    version: 1,
    cookieHeader: 'sessionid=a; sessionid_ss=b; sid_tt=c; uid_tt=d; ttwid=e',
  }))
  assert.ok(good.credential)
  assert.equal(good.credential.pairs.sessionid, 'a')
  console.log('ok  credential: required cookies enforced, pairs rebuilt')
}

// 10. 浏览器 profile：实例 home + 凭据 ref 双重隔离。
{
  const homeA = path.join(scratch, 'instance-a')
  const homeB = path.join(scratch, 'instance-b')
  const refA = 'DOUBAO_ACCOUNT_AAAAAA'
  const refB = 'DOUBAO_ACCOUNT_BBBBBB'
  const a = profile.doubaoProfileDir(homeA, refA)
  const b = profile.doubaoProfileDir(homeA, refB)
  const c = profile.doubaoProfileDir(homeB, refA)
  assert.ok(a.startsWith(path.join(homeA, 'doubao-browser') + path.sep), a)
  assert.notEqual(a, b, '同实例不同账号不能共用 profile')
  assert.notEqual(a, c, '不同实例不能共用 profile')
  assert.match(path.basename(a), /^[A-Za-z0-9._-]+-[0-9a-f]{12}$/)
  assert.ok(profile.doubaoProfileDir(homeA, refA, path.join(scratch, 'injected-root')).startsWith(path.join(scratch, 'injected-root') + path.sep))
  assert.throws(() => profile.doubaoProfileDir('', refA, ''), /不能为空/)
  console.log('ok  profile: per-instance and per-ref browser storage isolated')
}

fs.rmSync(scratch, { recursive: true, force: true })
console.log('\nall doubao protocol checks passed')
