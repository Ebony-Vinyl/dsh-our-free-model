/**
 * 豆包线协议：凭据形态、请求构造、流解析、目录解析与错误分类。
 *
 * 这个模块**不依赖宿主任何模块**（不 import cordis / dsh-llm / dsh-credentials），
 * 目的是让协议部分可以被单测直接加载：所有函数都是「输入 → 输出」，副作用只有
 * 调用方注入的 `fetch`。
 *
 * ## 与 OpenAI 的三处根本差别
 *
 * 1. **请求体**是客户端的 `messages[] + option + client_meta + ext` 四段，
 *    不是 `{ messages, tools, stream }`；模型键、思考档位、深度思考开关分别写在
 *    `option.model_config` / `option.aggregate_params` / `option.need_deep_think`
 *    三个位置（同一份值要在三处一致，少一处就会被服务端静默改档）。
 * 2. **响应帧**是 `id:` / `event:` / `data:` 三行一帧，不是 `data:` 一行的 SSE。
 *    通用 SSE 解析器会把这类响应**整段丢掉**（事件名不认识、data 前缀对不上）。
 * 3. **思考**不是 `reasoning_content` 字段，而是 `block_type: 10040` 的块；
 *    其增量由 `CHUNK_DELTA` 事件按 `id`（块 id）投递，必须先记住哪些块是思考块。
 *
 * @module doubao-protocol
 */

import {
  DOUBAO_CHAT_AGENT_MODE,
  DOUBAO_CLIENT_PARAMS,
  DOUBAO_DEEP_THINK_OFF,
  DOUBAO_DEEP_THINK_ON,
  DOUBAO_DEFAULT_BOT_ID,
  DOUBAO_MODEL_KEY_RE,
  DOUBAO_TEXT_BLOCK_TYPE,
  DOUBAO_THINKING_BLOCK_TYPE,
  DOUBAO_VERSION,
  type DoubaoReasoningLevel,
} from './doubao-product.js'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'

/** 凭据 JSON：只存 cookie 与展示信息，不存任何签名材料。 */
export interface DoubaoCredential {
  /** 版本号，便于将来迁移（当前恒为 1）。 */
  version: 1
  /** 可直接放进 `Cookie:` 的整串。 */
  cookieHeader: string
  /** 逐项 cookie（额度接口要单独取 `msToken`）。 */
  pairs: Record<string, string>
  /** 登录时抓到的展示昵称（可能没有）。 */
  nickname?: string
  /** 落盘时刻（毫秒）。 */
  savedAt: number
}

/** 认证必需的 4 个 cookie；缺任何一个都不算登录成功。 */
export const DOUBAO_CORE_COOKIES = ['sessionid', 'sessionid_ss', 'sid_tt', 'uid_tt'] as const

/** cookie 归属域：passport 与业务站点不同域，但同属这一组。 */
export const DOUBAO_COOKIE_DOMAIN_RE = /(^|\.)(doubao|bytedance|zijieapi)\.com$/i

/** 从 `name=value; name2=value2` 解析成表（重复名以最后一个为准，与浏览器一致）。 */
export function parseCookieHeader(header: string): Record<string, string> {
  const pairs: Record<string, string> = {}
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index < 1) continue
    const name = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (name === '') continue
    pairs[name] = value
  }
  return pairs
}

/** 把 cookie 表拼回 `Cookie:` 串。 */
export function joinCookieHeader(pairs: Record<string, string>): string {
  return Object.entries(pairs)
    .filter(([name, value]) => name.length > 0 && typeof value === 'string' && value.length > 0)
    .map(([name, value]) => `${name}=${value}`)
    .join('; ')
}

/** 解析凭据 JSON；形状不对返回带原因的结果而不是抛错（调用方要能给出提示）。 */
export function parseDoubaoCredential(value: string | unknown): { credential?: DoubaoCredential; reason?: string } {
  let parsed: unknown = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value)
    } catch {
      return { reason: '凭据不是合法 JSON' }
    }
  }
  if (parsed === null || typeof parsed !== 'object') return { reason: '凭据不是对象' }
  const record = parsed as Partial<DoubaoCredential>
  if (typeof record.cookieHeader !== 'string' || record.cookieHeader.trim() === '') {
    return { reason: '凭据缺少 cookieHeader' }
  }
  const pairs = record.pairs !== null && typeof record.pairs === 'object'
    ? Object.fromEntries(Object.entries(record.pairs).filter(([, v]) => typeof v === 'string')) as Record<string, string>
    : parseCookieHeader(record.cookieHeader)
  const missing = DOUBAO_CORE_COOKIES.filter((name) => pairs[name] === undefined || pairs[name] === '')
  if (missing.length > 0) return { reason: `缺少登录 cookie：${missing.join(', ')}` }
  return {
    credential: {
      version: 1,
      cookieHeader: record.cookieHeader,
      pairs,
      ...typeof record.nickname === 'string' && record.nickname !== '' ? { nickname: record.nickname } : {},
      savedAt: typeof record.savedAt === 'number' ? record.savedAt : Date.now(),
    },
  }
}

/**
 * 客户端身份请求头。
 *
 * 这三项（UA / Referer / sec-ch-ua）是**风控的判据**，不是装饰：换掉任意一项，
 * 同一份 cookie 会从正常应答变成 `710022004`。详见 `doubao-product.ts` 文件头。
 */
export function doubaoHeaders(credential: DoubaoCredential, extra: Record<string, string> = {}): Record<string, string> {
  return {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) '
      + `Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/${DOUBAO_VERSION}`,
    Referer: 'chrome://doubao-chat/',
    accept: '*/*',
    'accept-language': 'zh-CN,zh;q=0.9',
    'sec-ch-ua': '"Chromium";v="147", "Not.A/Brand";v="8"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    // 客户端的 JS 转换开关：缺它时部分接口按「旧客户端」处理。
    'agw-js-conv': 'str',
    // 每个请求独立的追踪串（客户端格式：两段 uuid + `-01`）。不参与鉴权。
    'x-flow-trace': `${randomTrace()}-${randomTrace()}-01`,
    'last-event-id': 'undefined',
    cookie: credential.cookieHeader,
    ...extra,
  }
}

/** 32 位十六进制追踪串（`crypto.randomUUID` 的紧凑形式；不引入依赖）。 */
function randomTrace(): string {
  const bytes = new Uint8Array(16)
    crypto.getRandomValues(bytes)
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** 查询串：客户端身份参数 + 随机 `web_tab_id`（可选 msToken）。 */
export function doubaoQueryUrl(endpoint: string, msToken?: string): string {
  const params = new URLSearchParams({ ...DOUBAO_CLIENT_PARAMS, web_tab_id: crypto.randomUUID() })
  if (msToken !== undefined && msToken !== '') params.set('msToken', msToken)
  const query = params.toString()
  return query === '' ? endpoint : `${endpoint}?${query}`
}

/* ------------------------------------------------------------------ *
 * 提示词与请求体
 * ------------------------------------------------------------------ */

/** 单条消息（只取用得到的字段，避免把宿主类型泄漏进来）。 */
export interface DoubaoPromptMessage {
  role?: string
  content?: unknown
  name?: string
  /** 0.1.7+ 的助手工具调用（块在顶层，不在 OpenAI 的 `tool_calls.function` 里）。 */
  toolCalls?: Array<{ id?: unknown; name?: unknown; arguments?: unknown }>
  /** ≤0.1.6 的 OpenAI 形状（只作兼容回退）。 */
  tool_calls?: Array<{ function?: { name?: string; arguments?: unknown } }>
  /** `role:'tool'` 消息的工具调用 id（没名字时用它标识结果属于谁）。 */
  toolCallId?: unknown
}

/** 把消息内容（字符串或多段）压平成纯文本。 */
export function flattenContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part
      if (part !== null && typeof part === 'object') {
        const record = part as Record<string, unknown>
        if (record.type === 'tool-result') {
          // 0.1.5 的包裹式工具结果：把结果体压平，并带上 id 让模型能配对。
          const id = typeof record.toolCallId === 'string' ? ` ${record.toolCallId}` : ''
          return `[tool_result${id}] ${flattenContent(record.content)}`
        }
        if (typeof record.text === 'string') return record.text
        if (record.type === 'image') return '[图片]'
      }
      return ''
    }).join('')
  }
  return ''
}

/**
 * 把 DSH 的对话压成豆包的一条提示词。
 *
 * 豆包端点只收一条 `text_block`，没有 role 结构，故角色必须写进文本：用户原文
 * 直接给（对齐客户端行为），其它角色用 `[role]` 前缀。工具结果带 `[tool_result 名]`
 * 前缀，因为模型需要知道这段是谁说的。
 */
export function buildDoubaoPrompt(system: string | undefined, messages: readonly DoubaoPromptMessage[]): string {
  const turns: string[] = []
  if (typeof system === 'string' && system.trim() !== '') turns.push(`[system] ${system.trim()}`)
  for (const message of messages) {
    const text = flattenContent(message.content)
    const role = message.role ?? 'user'
    if (role === 'tool') {
      // 0.1.7 的一等工具消息：名字可能缺失，用 `toolCallId` 兜底标识归属。
      const label = message.name
        ?? (typeof message.toolCallId === 'string' ? message.toolCallId : undefined)
      if (text !== '') turns.push(`[tool_result${label === undefined ? '' : ` ${label}`}] ${text}`)
      continue
    }
    // 助手工具调用：0.1.7 在顶层 `toolCalls`，旧形状在 `tool_calls.function` 里。
    const calls = Array.isArray(message.toolCalls)
      ? message.toolCalls
      : Array.isArray(message.tool_calls)
        ? message.tool_calls.map((call) => call.function ?? {})
        : undefined
    if (role === 'assistant' && calls !== undefined && calls.length > 0) {
      // 把历史里的工具调用回放成同一套围栏，保持「调用 → 结果」的配对可读。
      const fences = calls.map((call) => {
        const name = typeof call.name === 'string' ? call.name : ''
        let args: unknown = call.arguments ?? {}
        if (typeof args === 'string') {
          try { args = JSON.parse(args) } catch { /* 保留原串 */ }
        }
        return '```doubao-tool\n' + JSON.stringify({ name, arguments: args }) + '\n```'
      }).join('\n\n')
      const combined = text.trim() === '' ? fences : `${text.trim()}\n\n${fences}`
      turns.push(`[assistant] ${combined}`)
      continue
    }
    if (text === '') continue
    turns.push(role === 'user' ? text : `[${role}] ${text}`)
  }
  return turns.join('\n\n')
}

/** 工具声明的最小形状（只读 name / description / parameters）。 */
export interface DoubaoToolSpec {
  name: string
  description?: string
  parameters?: unknown
}

/**
 * 工具契约：告诉模型「需要调用时输出哪段围栏」。
 *
 * 豆包端点没有 `tools` 字段，工具只能靠提示词模拟。契约写在提示词尾部，
 * 与历史回放的围栏用同一语法 —— 模型看到过被回放的调用，就更容易照着写。
 */
export function buildDoubaoToolContract(tools: readonly DoubaoToolSpec[]): string {
  if (tools.length === 0) return ''
  const lines = [
    '你可以调用下列本地工具。需要调用时，在回复中输出一个代码块（可连续输出多个）：',
    '```doubao-tool',
    '{"name":"<工具名>","arguments":{...}}',
    '```',
    '不需要工具时直接回答问题。可用工具：',
  ]
  for (const tool of tools) {
    lines.push(`- ${tool.name}: ${tool.description ?? ''}`)
    if (tool.parameters !== undefined) {
      lines.push(`  参数：${JSON.stringify(tool.parameters)}`)
    }
  }
  return lines.join('\n')
}

/** 构造请求体需要的最小输入。 */
export interface DoubaoChatBodyInput {
  prompt: string
  modelKey: string
  level: DoubaoReasoningLevel
  /** 深度思考开关（关闭时发 0）。 */
  deepThink: boolean
  /** 追加在提示词末尾的工具契约。 */
  toolContract?: string
  /**
   * 项目绑定。豆包项目只接受「出生即在项目内」：新建会话的请求必须带
   * `conversation_init_option.project_id`，事后 move 会被 712017004 拒绝。
   */
  project?: { projectId: string; projectName?: string }
}

/** 工作模式的客户端参数（项目会话按官方工作形状发送）。 */
const TASK_AGENT_MODE = 1
const TASK_MODE_ID = '3'
const TASK_RUNTIME_LOCAL_PC = 2
const TASK_SANDBOX_AUTH_ALLOW_ALL = 2

/**
 * 构造 `ext.general_task_param`：项目会话必须用工作形状，项目上下文也在这里。
 *
 * 字段按官方客户端「工作任务 · 本地电脑」的抓包放置；外部客户端没有真实
 * 沙箱，路径与 sandbox_id 只是让服务端通过形状校验，不会在本地起任务。
 */
export function buildDoubaoProjectTaskParam(
  localMessageId: string,
  prompt: string,
  project: { projectId: string; projectName?: string },
): Record<string, unknown> {
  const workspace = process.cwd()
  const agentWorkspace = join(homedir(), '.doubao', 'agent_mode', 'workspace')
  return {
    thread_local_message_id: [localMessageId],
    client_option: {
      shared_folder_path: [workspace, agentWorkspace],
      enable_sandbox: true,
      os: process.platform === 'win32' ? 'Windows' : process.platform,
      client_env_id: crypto.randomUUID(),
      sandbox_id: `route-${crypto.randomUUID()}`,
      workspace,
      agent_workspace: {
        agent_workspace: agentWorkspace,
        local_skill_paths: [join(homedir(), 'Doubao', 'skills'), join(homedir(), '.agents', 'skills')],
      },
      sandbox_auth_type: TASK_SANDBOX_AUTH_ALLOW_ALL,
    },
    runtime_type: TASK_RUNTIME_LOCAL_PC,
    need_modify_conversation: false,
    agent_task_param: {
      runtime_type: TASK_RUNTIME_LOCAL_PC,
      device_name: hostname(),
      workspace,
      local_device_id: DOUBAO_CLIENT_PARAMS.device_id,
      local_app_id: DOUBAO_CLIENT_PARAMS.aid,
      sandbox_auth_type: TASK_SANDBOX_AUTH_ALLOW_ALL,
    },
    agent_task_param_change: {
      runtime_changed: false,
      device_changed: false,
      sandbox_auth_type_changed: false,
    },
    project_id: project.projectId,
    project_version: '0',
    task_input_json: JSON.stringify({
      text: prompt,
      files: [],
      skills: [],
      agents_md: { files: [], state: 2 },
      project_context: {
        project_id: project.projectId,
        project_name: project.projectName ?? '',
        projectUserRole: 'owner',
        folders: [],
      },
    }),
  }
}

/**
 * 构造 `/chat/completion` 的请求体。
 *
 * 值的摆放位置全部按客户端抓包：同一份模型键与档位要在
 * `conversation_init_ext`、`model_config`、`aggregate_params` 三处一致，
 * `need_deep_think` 与 `ext.use_deep_think` 也要一致 —— 只改一处时服务端会
 * 按它自己读到的那个字段执行，用户看到的就是「档位选了没生效」。
 */
export function buildDoubaoChatBody(input: DoubaoChatBodyInput): Record<string, unknown> {
  const { prompt, modelKey, level, deepThink } = input
  const finalPrompt = input.toolContract === undefined || input.toolContract === ''
    ? prompt
    : `${prompt}\n\n${input.toolContract}`
  const localMessageId = crypto.randomUUID()
  const needDeepThink = deepThink ? DOUBAO_DEEP_THINK_ON : DOUBAO_DEEP_THINK_OFF
  const project = input.project
  // 项目会话按官方工作形状发送：agent_mode 1 / mode_id "3"，项目 id 在创建
  // 选项和 general_task_param 两处都要有。
  const agentMode = project === undefined ? DOUBAO_CHAT_AGENT_MODE : TASK_AGENT_MODE
  const modeId = project === undefined ? '1' : TASK_MODE_ID
  const conversationInit = {
    need_ack_conversation: true,
    ...project === undefined ? {} : { project_id: project.projectId },
  }
  const taskParam = project === undefined
    ? { server_do_compare: true }
    : buildDoubaoProjectTaskParam(localMessageId, prompt, project)
  return {
    messages: [
      {
        local_message_id: localMessageId,
        message_status: 0,
        content_block: [
          {
            block_type: DOUBAO_TEXT_BLOCK_TYPE,
            block_id: crypto.randomUUID(),
            parent_id: '',
            meta_info: [],
            append_fields: [],
            content: {
              text_block: { text: finalPrompt, icon_url: '', icon_url_dark: '', summary: '' },
              pc_event_block: '',
            },
          },
        ],
      },
    ],
    option: {
      send_message_scene: '',
      create_time_ms: Date.now(),
      collect_id: '',
      is_audio: false,
      answer_with_suggest: false,
      agent_mode: agentMode,
      tts_switch: false,
      need_deep_think: needDeepThink,
      click_clear_context: false,
      from_suggest: false,
      is_regen: false,
      is_replace: false,
      is_from_click_option: false,
      is_from_click_softlink: false,
      disable_sse_cache: false,
      select_text_action: '',
      is_select_text: false,
      resend_for_regen: false,
      scene_type: 0,
      unique_key: crypto.randomUUID(),
      start_seq: 0,
      // 每轮都是一个新会话：插件侧无状态，历史已经在 prompt 里。
      need_create_conversation: true,
      conversation_init_option: conversationInit,
      conversation_init_ext: {
        model_item_key: modelKey,
        reasoning_effort: String(level.level),
        mode_id: modeId,
      },
      regen_query_id: [],
      edit_query_id: [],
      regen_instruction: '',
      no_replace_for_regen: false,
      message_from: 0,
      shared_app_name: '',
      shared_app_id: '',
      // 只有开了它才会收到 `STREAM_CHUNK` 增量，否则首帧后只有整段。
      sse_recv_event_options: { support_chunk_delta: true },
      support_lazy_fetch_stream: true,
      is_ai_playground: false,
      is_old_user: true,
      general_task_param: taskParam,
      recovery_option: {
        is_recovery: false,
        req_create_time_sec: Math.floor(Date.now() / 1000),
        append_sse_event_scene: 0,
      },
      message_storage_type: 0,
      related_deleted_message_ids: {},
      connector_info_list: [],
      model_config: {
        model_item_key: modelKey,
        model_extra_params: {},
        reasoning_effort: level.level,
      },
      aggregate_params: {
        mention_skill_list: '[]',
        mention_plugin_list: '[]',
        mention_ext: '[{}]',
        conversation_mode: deepThink ? '1' : '',
        mode_id: modeId,
        model_item_key: modelKey,
        agent_mode: String(agentMode),
        reasoning_effort: String(level.level),
        provider_id: '',
      },
    },
    client_meta: {
      local_conversation_id: `local_${crypto.randomUUID()}`,
      conversation_id: '',
      bot_id: DOUBAO_DEFAULT_BOT_ID,
      last_section_id: '',
      last_message_index: null,
      local_permissions: [
        { permission_name: 'ACCESS_COARSE_LOCATION', status: 1 },
        { permission_name: 'ACCESS_FINE_LOCATION', status: 1 },
        { permission_name: 'ACCESS_BACKGROUND_LOCATION', status: 1 },
      ],
    },
    user_context: [],
    ext: {
      agent_mode: String(agentMode),
      use_deep_think: String(needDeepThink),
      sub_conv_firstmet_type: '1',
      general_task_param: JSON.stringify(taskParam),
      collection_id: '',
      is_finish: '1',
      conversation_init_option: JSON.stringify(conversationInit),
      commerce_credit_config_enable: '0',
    },
  }
}

/* ------------------------------------------------------------------ *
 * 流解析
 * ------------------------------------------------------------------ */

/** 一帧：`id:` / `event:` / `data:` 三行 + 空行。 */
export interface DoubaoFrame {
  id?: string
  event?: string
  data: string
}

/**
 * 从解码后的文本缓冲里切出完整帧，返回帧与未闭合的尾巴。
 *
 * 以「空行」判定一帧结束，兼容 `\n` 与 `\r\n`；注释行（`:` 开头）按 SSE 规则跳过。
 * 不用 `indexOf('\n\n')` 搜索：帧内部可能夹带空行（`data` 是 JSON，但客户端偶尔
 * 会插入空行），逐行游标只扫描一次，行为与字节内容无关。
 */
export function parseDoubaoFrames(buffer: string): { frames: DoubaoFrame[]; rest: string } {
  const frames: DoubaoFrame[] = []
  let frame: DoubaoFrame | undefined
  let dataLines: string[] = []
  let lineStart = 0
  /** 最后一帧闭合（或一行注释被跳过）之后的字节偏移：尾巴从这里开始保留。 */
  let boundary = 0
  while (true) {
    const newline = buffer.indexOf('\n', lineStart)
    if (newline === -1) break
    const line = buffer.slice(lineStart, newline).replace(/\r$/, '')
    lineStart = newline + 1
    if (line === '') {
      if (frame !== undefined) {
        frame.data = dataLines.join('\n')
        frames.push(frame)
        frame = undefined
        dataLines = []
        boundary = lineStart
      }
      continue
    }
    if (line.startsWith(':')) {
      boundary = lineStart
      continue
    }
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '')
    if (field === 'id') {
      frame ??= { data: '' }
      frame.id = value
    } else if (field === 'event') {
      frame ??= { data: '' }
      frame.event = value
    } else if (field === 'data') {
      frame ??= { data: '' }
      dataLines.push(value)
    }
  }
  return { frames, rest: buffer.slice(boundary) }
}

/** 块收集状态：必须跨帧保留，思考块 id 与「当前目标是思考还是正文」都在这里。 */
export interface DoubaoBlockState {
  thinkingIds: Set<string>
  activeTarget?: 'answer' | 'thinking'
  hasFullThinkingText: boolean
}

export function createDoubaoBlockState(): DoubaoBlockState {
  return { thinkingIds: new Set<string>(), hasFullThinkingText: false }
}

/** 收集结果：答案片段、思考片段（顺序即到达顺序）。 */
export interface DoubaoCollected {
  answer: string[]
  thinking: string[]
}

/**
 * 从一帧的 JSON 里收集文本与思考增量。
 *
 * 三条路径都要走：
 * - `content_block[]` 里的 `block_type` 10000/10040（整段或补丁）；
 * - `{ text, id }` 的 `CHUNK_DELTA`（id 命中思考块 → 思考，否则正文）；
 * - `{ text }` 无 id 的增量（跟随后一次见过的块归属）。
 *
 * 之前只读其中一条的实现会「首句丢失」或「思考串进正文」，这两类问题在客户端
 * 抓包上都能直接复现。
 */
export function collectDoubaoBlocks(node: unknown, into: DoubaoCollected, state: DoubaoBlockState, depth = 0): void {
  if (Array.isArray(node)) {
    for (const item of node) collectDoubaoBlocks(item, into, state, depth)
    return
  }
  if (node === null || typeof node !== 'object') return
  const record = node as Record<string, unknown>

  if (typeof record.block_type === 'number') {
    const blockId = typeof record.block_id === 'string' && record.block_id !== '' ? record.block_id : undefined
    const parentId = typeof record.parent_id === 'string' ? record.parent_id : ''
    const isThinking = record.block_type === DOUBAO_THINKING_BLOCK_TYPE
      || (parentId !== '' && state.thinkingIds.has(parentId))
    if (record.block_type === DOUBAO_THINKING_BLOCK_TYPE && blockId !== undefined) {
      state.thinkingIds.add(blockId)
    }
    const content = record.content as {
      text_block?: { text?: unknown; summary?: unknown }
      thinking_block?: { empty_disable_click?: unknown }
    } | undefined
    const text = content?.text_block?.text
    const summary = content?.text_block?.summary
    if (isThinking) {
      if (text !== undefined && typeof text === 'string' && text !== '') {
        state.hasFullThinkingText = true
        into.thinking.push(text)
        if (record.is_finish !== true) state.activeTarget = 'thinking'
      } else if (typeof summary === 'string' && summary.trim() !== '') {
        // 只有摘要时按增量处理：摘要通常就是整段替换，重复推送会刷屏。
        into.thinking.push(summary)
        if (record.is_finish !== true) state.activeTarget = 'thinking'
      } else if (record.is_finish !== true) {
        state.activeTarget = 'thinking'
      }
    } else {
      if (typeof text === 'string' && text !== '') {
        into.answer.push(text)
        if (record.is_finish !== true) state.activeTarget = 'answer'
      } else if (record.is_finish !== true) {
        state.activeTarget = 'answer'
      }
    }
  } else if (
    typeof record.text === 'string'
    && record.text !== ''
    && !('content_block' in record)
    && !('message' in record)
    && (typeof record.id === 'string' || (depth === 0 && !('block_type' in record) && !('icon_url' in record)))
  ) {
    const isThinking = typeof record.id === 'string'
      ? state.thinkingIds.has(record.id)
      : state.activeTarget === 'thinking'
    if (isThinking) {
      state.hasFullThinkingText = true
      into.thinking.push(record.text)
    } else {
      into.answer.push(record.text)
    }
    return
  }

  for (const value of Object.values(record)) collectDoubaoBlocks(value, into, state, depth + 1)
}

/**
 * 合并「首帧正文」与「后续增量」。
 *
 * 豆包每轮回复的开头在 `STREAM_MSG_NOTIFY` 里，余下部分走 `STREAM_CHUNK`/
 * `CHUNK_DELTA`。两种客户端形态都出现过：增量补丁（chunk 不含开头，直接拼）
 * 与累计快照（chunk 从开头重新发一遍，再拼就会把开头说两次）。判据是
 * `chunks` 是否已经以 `notify` 开头——是就把它当完整文本，否则按增量拼。
 */
export function assembleDoubaoText(notify: string, chunks: string): string {
  if (notify === '') return chunks
  if (chunks === '') return notify
  return chunks.startsWith(notify) ? chunks : notify + chunks
}

/**
 * 文本围栏过滤器：边流边吐正文，同时把 ```doubao-tool 围栏从正文里摘出来。
 *
 * 需求是两个互相拉扯的目标：正文必须**实时**逐字吐（不能攒到最后一次性给，
 * 那样界面像卡住）；工具围栏必须**不出现在正文里**（用户不该看到原始 JSON）。
 * 做法是保留一个 ` ```doubao-tool` 长度的尾巴不吐：只要围栏还没开始，尾巴迟早
 * 会并进正文；一旦命中围栏起点就切到收集态，直到闭合 ``` 为止。
 */
export class DoubaoTextFilter {
  private pending = ''
  private fence: string | undefined
  private readonly fences: Array<{ name: string; arguments: Record<string, unknown> }> = []

  /** 围栏起点（含可选空白，避免 ` ```doubao-tool ` 前多吐空格）。 */
  private static readonly MARKER = '```doubao-tool'

  /** 推入一段正文，返回此刻可以安全吐出的前缀。 */
  push(text: string): string {
    if (this.fence !== undefined) {
      // 收集态也要**继续累积**：围栏体可能跨多个增量到达（实测按几十个字符
      // 切块），只保留第一段会把 JSON 截断，收尾时永远解析不出来。
      this.fence += text
      return ''
    }
    this.pending += text
    const start = this.pending.indexOf(DoubaoTextFilter.MARKER)
    if (start !== -1) {
      const head = this.pending.slice(0, start)
      // 保留从围栏起点起的**原文**：解析失败时要能原样吐回，不能丢字符。
      this.fence = this.pending.slice(start)
      this.pending = ''
      return head
    }
    // 只有「可能是围栏开头」的尾巴才需要保留：普通文本立刻全部吐出，
    // 短回答不会被固定长度的尾巴拖到流结束才出现。
    let hold = 0
    for (let k = Math.min(this.pending.length, DoubaoTextFilter.MARKER.length - 1); k > 0; k--) {
      if (this.pending.slice(-k) === DoubaoTextFilter.MARKER.slice(0, k)) {
        hold = k
        break
      }
    }
    const emit = this.pending.slice(0, this.pending.length - hold)
    this.pending = this.pending.slice(this.pending.length - hold)
    return emit
  }

  /** 收尾：吐出残留正文，并返回解析出的工具调用。 */
  finish(): { text: string; calls: Array<{ name: string; arguments: Record<string, unknown> }> } {
    if (this.fence !== undefined) {
      const markerEnd = DoubaoTextFilter.MARKER.length
      const close = this.fence.indexOf('\n```', markerEnd)
      if (close === -1) {
        // 围栏没有闭合：这不是工具调用，按普通正文原样吐出，不吞用户内容。
        return { text: this.pending + this.fence, calls: this.fences }
      }
      const body = this.fence.slice(markerEnd, close)
      const rest = this.fence.slice(close + 4)
      const parsed = parseToolFence(body)
      if (parsed !== undefined) this.fences.push(parsed)
      // 闭合围栏之后可能还有正文/第二个围栏：递归处理剩余串。
      this.fence = undefined
      const tail = new DoubaoTextFilter()
      const tailText = tail.push(rest)
      const tailFinish = tail.finish()
      for (const call of tailFinish.calls) this.fences.push(call)
      return { text: this.pending + (tailText + tailFinish.text), calls: this.fences }
    }
    return { text: this.pending, calls: this.fences }
  }
}

/** 解析一段围栏体；形状不对返回 undefined（按正文处理）。 */
export function parseToolFence(body: string): { name: string; arguments: Record<string, unknown> } | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(body.trim())
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object') return undefined
  const record = parsed as { name?: unknown; arguments?: unknown }
  if (typeof record.name !== 'string' || record.name === '') return undefined
  const args = record.arguments !== null && typeof record.arguments === 'object' && !Array.isArray(record.arguments)
    ? record.arguments as Record<string, unknown>
    : {}
  return { name: record.name, arguments: args }
}

/* ------------------------------------------------------------------ *
 * 目录解析
 * ------------------------------------------------------------------ */

/** 远端目录的一条模型。 */
export interface DoubaoModelEntry {
  id: string
  name: string
  reasoning: boolean
  /** 该模型自己的档位阶梯；缺省表示「按兜底阶梯」。 */
  levels?: Array<{ id: string; name: string; level: number }>
  /** 菜单里的倍率/角标文案。 */
  badge?: string
}

/** 档位 id 由 `level` 派生（菜单只给数字，展示名单独带）。 */
function levelIdOf(level: number, name: string): string {
  const known = { 3: 'low', 4: 'mid', 5: 'high', 6: 'xhigh', 7: 'max' } as Record<number, string>
  return known[level] ?? name
}

/**
 * 解析 `brief_list` 的模型菜单。
 *
 * 只接受形态合法的键（`0` / `3` / `person-*`），并**过滤「工作任务」模型**：
 * 它们需要桌面客户端的任务运行时，纯 HTTP 通道选中只会失败（见
 * `doubao-product.ts` 的说明）。
 */
export function parseDoubaoCatalog(payload: unknown): DoubaoModelEntry[] {
  const entries = (payload as {
    data?: {
      entry_list?: Array<{
        action_bar_key?: unknown
        active_switch_conf?: {
          menu_conf_v2?: { model_list?: { item_list?: unknown } }
          menu_conf?: { item_list?: unknown }
        }
      }>
    }
  } | null | undefined)?.data?.entry_list
  if (!Array.isArray(entries)) return []
  const ordered = [
    ...entries.filter((entry) => entry?.action_bar_key === 'coco_deep_thinking'),
    ...entries.filter((entry) => entry?.action_bar_key !== 'coco_deep_thinking'),
  ]
  const out: DoubaoModelEntry[] = []
  const seen = new Set<string>()
  for (const entry of ordered) {
    const items = entry?.active_switch_conf?.menu_conf_v2?.model_list?.item_list
      ?? entry?.active_switch_conf?.menu_conf?.item_list
    if (!Array.isArray(items)) continue
    for (const raw of items as Array<{
      model_item_key?: unknown
      name?: unknown
      default_mode?: unknown
      tag_list?: unknown
      reasoning_effort_config?: unknown
    }>) {
      const id = typeof raw?.model_item_key === 'string' ? raw.model_item_key : undefined
      const name = typeof raw?.name === 'string' ? raw.name : undefined
      if (id === undefined || name === undefined || !DOUBAO_MODEL_KEY_RE.test(id)) continue
      if (seen.has(id)) continue
      // 「工作任务」：菜单名以 `工作任务` 开头，或 `default_mode === '3'`。
      const taskOnly = name.startsWith('工作任务') || raw.default_mode === '3'
      if (taskOnly) continue
      seen.add(id)
      const levels = parseLevelOptions(raw.reasoning_effort_config)
      const badge = firstTagText(raw.tag_list)
      out.push({
        id,
        name,
        reasoning: levels !== undefined ? levels.length > 0 : id !== '0',
        ...levels !== undefined && levels.length > 0 ? { levels } : {},
        ...badge === undefined ? {} : { badge },
      })
    }
  }
  return out
}

/** 菜单的 `reasoning_effort_config.option_list` → 档位列表。 */
function parseLevelOptions(config: unknown): Array<{ id: string; name: string; level: number }> | undefined {
  const list = (config as { option_list?: unknown } | null | undefined)?.option_list
  if (!Array.isArray(list)) return undefined
  const out: Array<{ id: string; name: string; level: number }> = []
  for (const option of list as Array<{ level?: unknown; name?: unknown }>) {
    if (typeof option?.level !== 'number' || typeof option?.name !== 'string' || option.name === '') continue
    if (out.some((known) => known.level === option.level)) continue
    out.push({ id: levelIdOf(option.level, option.name), name: option.name, level: option.level })
  }
  return out.length === 0 ? [] : out
}

/** 取第一个角标文案（`0.8x` 这类倍率会出现在菜单的第一枚 tag 上）。 */
function firstTagText(tagList: unknown): string | undefined {
  if (!Array.isArray(tagList)) return undefined
  for (const tag of tagList as Array<{ text?: unknown }>) {
    const text = typeof tag?.text === 'string' ? tag.text.trim() : ''
    if (text !== '') return text
  }
  return undefined
}

/* ------------------------------------------------------------------ *
 * 额度解析
 * ------------------------------------------------------------------ */

/** 一个额度窗口（月度 / 活动赠送）。 */
export interface DoubaoQuotaWindow {
  type: 'monthly' | 'incentive'
  label: string
  usedPercent: number
  remainingPercent: number
  /** 重置时刻（毫秒；0 = 服务端没给，UI 不应自行推算）。 */
  resetsAt: number
  startsAt: number
  totalAmount?: number
  usedAmount?: number
}

/** 额度读数。 */
export interface DoubaoQuota {
  windows: DoubaoQuotaWindow[]
  plan?: string
  exhausted: boolean
  error?: string
}

/** 服务端金额串（"2,100"）→ 数字。 */
function amountOf(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string') return undefined
  const digits = value.replace(/[^0-9.]/g, '')
  if (digits === '') return undefined
  const parsed = Number(digits)
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * 解析额度汇总。
 *
 * 两个 section 都要读：`window_limit_section` 是常规额度，`incentive_quota_section`
 * 是「活动赠送额度」—— 只读前者会把正在被扣的那一档藏起来。
 *
 * `window_type`：3 = 活动赠送，4 = 月度。1/2（5 小时 / 周）在当前套餐里已不再
 * 下发，故不建模；遇到未知类型直接跳过，而不是硬猜一个周期。
 */
export function parseDoubaoQuota(payload: unknown): DoubaoQuota {
  const record = payload as {
    code?: unknown
    msg?: unknown
    message?: unknown
    data?: {
      window_limit_section?: QuotaSection
      incentive_quota_section?: QuotaSection
      current_subscription?: { display?: { short_name?: unknown } }
      member_info?: { hasActiveSubscription?: unknown }
    } | null
  } | null | undefined
  if (record !== null && record !== undefined && typeof record.code === 'number' && record.code !== 0) {
    const message = typeof record.msg === 'string' ? record.msg : (typeof record.message === 'string' ? record.message : '')
    return { windows: [], exhausted: false, error: `额度接口返回 ${record.code}${message === '' ? '' : `：${message}`}` }
  }
  const data = record?.data
  if (data === null || data === undefined || typeof data !== 'object') {
    return { windows: [], exhausted: false, error: '额度响应缺少 data' }
  }
  const windows: DoubaoQuotaWindow[] = []
  const sections: Array<[QuotaSection | undefined, string]> = [
    [data.window_limit_section, ''],
    [data.incentive_quota_section, ''],
  ]
  for (const [section] of sections) {
    for (const group of section?.window_limit_groups ?? []) {
      for (const limit of group?.window_limits ?? []) {
        const type = limit?.window_type === 3 ? 'incentive' : limit?.window_type === 4 ? 'monthly' : undefined
        if (type === undefined) continue
        const usedPercent = typeof limit.used_percent === 'number'
          ? Math.max(0, Math.min(100, limit.used_percent))
          : undefined
        const totalAmount = amountOf(limit.total_amount)
        const usedAmount = amountOf(limit.used_amount)
        const derived = totalAmount !== undefined && totalAmount > 0 && usedAmount !== undefined
          ? Math.max(0, Math.min(100, (usedAmount / totalAmount) * 100))
          : undefined
        const used = usedPercent ?? derived ?? 0
        windows.push({
          type,
          label: typeof group?.feature_group_name === 'string' && group.feature_group_name !== ''
            ? group.feature_group_name
            : type === 'incentive' ? '活动赠送额度' : '月度额度',
          usedPercent: Math.round(used * 10) / 10,
          remainingPercent: Math.max(0, Math.round((100 - used) * 10) / 10),
          resetsAt: typeof limit.end_time === 'number' ? limit.end_time : 0,
          startsAt: typeof limit.start_time === 'number' ? limit.start_time : 0,
          ...totalAmount === undefined ? {} : { totalAmount },
          ...usedAmount === undefined ? {} : { usedAmount },
        })
      }
    }
  }
  const exhausted = windows.length > 0 && windows.every((window) => window.remainingPercent <= 0)
  const plan = typeof data.current_subscription?.display?.short_name === 'string'
    ? data.current_subscription.display.short_name
    : undefined
  return { windows, exhausted, ...plan === undefined ? {} : { plan } }
}

interface QuotaSection {
  window_limit_groups?: Array<{
    feature_group_name?: unknown
    window_limits?: Array<{
      window_type?: unknown
      used_percent?: unknown
      start_time?: unknown
      end_time?: unknown
      total_amount?: unknown
      used_amount?: unknown
    }>
  }>
}

/* ------------------------------------------------------------------ *
 * 账号信息与错误分类
 * ------------------------------------------------------------------ */

/** 从账号信息响应里取昵称（不同账号等级下发的字段不一样，按序取第一个非空）。 */
export function parseDoubaoNickname(payload: unknown): string | undefined {
  const data = (payload as { data?: Record<string, unknown> } | null | undefined)?.data
  if (data === null || data === undefined || typeof data !== 'object') return undefined
  for (const key of ['screen_name', 'nickname', 'user_name', 'unique_name']) {
    const value = data[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  // 手机号按末 4 位展示，够区分账号又不把完整号码带进界面。
  for (const key of ['mobile', 'phone_number']) {
    const value = data[key]
    if (typeof value === 'string' && value.length >= 4) return `豆包 …${value.slice(-4)}`
  }
  return undefined
}

/** 上游失败的语义分类。 */
export type DoubaoFailureKind = 'auth' | 'quota' | 'rate' | 'risk' | 'content' | 'server' | 'transport' | 'truncated' | 'client'

/** HTTP/业务码 → 语义分类 + 给用户看的文案。 */
export function classifyDoubaoFailure(input: {
  status?: number
  code?: number
  message?: string
  transport?: boolean
  truncated?: boolean
}): { kind: DoubaoFailureKind; message: string } {
  if (input.transport === true) {
    return { kind: 'transport', message: '豆包请求网络失败（连接被重置或超时），不是账号问题。' }
  }
  if (input.truncated === true) {
    return { kind: 'truncated', message: '豆包在回答结束前关闭了流，内容不完整；请重试这一轮。' }
  }
  const code = input.code
  const message = input.message ?? ''
  if (code !== undefined) {
    if (code === 710022004) {
      // 风控/设备校验：换号或重发同一请求都不会恢复，必须停在用户侧处理。
      return { kind: 'risk', message: '豆包风控拦截（710022004）。这是终态：不要重试；请先在豆包网页完成人机验证并等待限制缓解。插件不绕过风控。' }
    }
    if (code === 710012001) {
      return { kind: 'auth', message: '豆包会话已失效（710012001）。请在豆包卡片里重新登录一次。' }
    }
    if (code === 710010702) {
      return { kind: 'server', message: '豆包任务运行时未连接（710010702）。本渠道只支持普通对话模型。' }
    }
  }
  if (input.status === 401 || input.status === 403) {
    return { kind: 'auth', message: `豆包拒绝了这次请求（HTTP ${input.status}），会话可能已过期，请重新登录。` }
  }
  if (input.status === 429) {
    return { kind: 'rate', message: '豆包限流（HTTP 429）。可以换一个账号或等待冷却后再试。' }
  }
  if (input.status === 402) {
    return { kind: 'quota', message: '豆包额度已用尽（HTTP 402）。请等待额度重置或换账号。' }
  }
  if (/content|censor|审核|安全/i.test(message)) {
    return { kind: 'content', message: `豆包内容审核拦截了这条消息：${message}` }
  }
  if (input.status !== undefined && input.status >= 500) {
    return { kind: 'server', message: `豆包服务端错误（HTTP ${input.status}），稍后重试。` }
  }
  return { kind: 'client', message: message === '' ? '豆包请求失败' : `豆包请求失败：${message}` }
}
