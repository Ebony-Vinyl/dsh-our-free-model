/**
 * 豆包（Doubao）渠道：产品常量、客户端身份与兜底模型目录。
 *
 * ## 协议来源与身份
 *
 * 对话走 `POST https://www.doubao.com/chat/completion`。它**不是** OpenAI
 * chat，也不是标准 SSE：请求体是客户端自己的 `option` / `client_meta` /
 * `ext` 三段，响应是 `id:` / `event:` / `data:` 三行一帧的字节流（见
 * `doubao-protocol.ts`）。
 *
 * 三个请求头决定这条请求能不能过风控（客户端实测，任一错位都会从「正常」
 * 变成 `710022004 rate limited`，且不会给出任何其它提示）：
 *
 *   1. `User-Agent` 必须带 `SamanthaDoubao/<版本>` 后缀；
 *   2. `Referer` 必须是 `chrome://doubao-chat/`（**不是** https 地址）；
 *   3. `sec-ch-ua` 必须是客户端真实的 brand 串。
 *
 * 本渠道不计算 `a_bogus` 签名：实测服务端对「cookie 会话」不校验它。
 *
 * ## 为什么模型目录默认写死一份兜底表
 *
 * 真正的目录在客户端菜单里（`model_item_key` 即线上真实的模型键），插件每次
 * 登录后从 `brief_list` 端点拉取一次（见 `doubao-protocol.ts` 的
 * `parseDoubaoCatalog`）。兜底表只解决「菜单拉不到」的第一次打开：此时仍要
 * 给出可以点的模型，而不是一个空选择器。
 *
 * 兜底表**不含**「工作任务」模型（`seed-lite-7b` / `5` / `9`）：这些模型把
 * 一轮对话交给桌面客户端的任务运行时执行，纯 HTTP 通道没有可用的执行器，
 * 选中只会得到一句占位失败。远端目录发现到它们时同样过滤掉（见
 * `parseDoubaoCatalog` 的 `taskOnly`），避免把做不到的事摆进选择器。
 *
 * @module doubao-product
 */

/** provider id：账号池、凭据 ref、模型前缀共用这一个字符串。 */
export const DOUBAO_ID = 'doubao'

/** 设置页与模型选择器展示的产品名。 */
export const DOUBAO_DISPLAY_NAME = '豆包（Doubao）'

/** 默认单凭据 ref（手动粘贴 cookie 的兜底路径使用）。 */
export const DOUBAO_DEFAULT_CREDENTIAL_REF = 'DOUBAO_COOKIE'

/** 站点 origin。 */
export const DOUBAO_ORIGIN = 'https://www.doubao.com'

/** 对话端点。 */
export const DOUBAO_CHAT_PATH = '/chat/completion'

/** 额度汇总端点（会员额度 + 活动赠送额度）。 */
export const DOUBAO_QUOTA_PATH = '/alice/commerce/sale/subscription/quota/summary/'

/** 模型菜单端点（客户端「更多模型」弹层用的那份目录）。 */
export const DOUBAO_CATALOG_PATH = '/alice/slot/action_bar_v3/brief_list'

/** 账号信息端点（登录后读取昵称）。 */
export const DOUBAO_ACCOUNT_PATH = '/passport/account/info/v2/'

/**
 * 客户端版本串。它们跟着豆包桌面版走：**升级豆包后要复核**，风控会拿会话
 * 里看到的值与这里比对。
 */
export const DOUBAO_VERSION = '2.31.4'
export const DOUBAO_RUNTIME_VERSION = '3.39.0'
export const DOUBAO_CHROMIUM_VERSION = '147.0.7727.149'

/**
 * 冻结的客户端身份参数（非机密）。它们在所有豆包会话里都一样，正因为如此，
 * 外部请求才能被风控看成「同一个安装」。
 */
export const DOUBAO_CLIENT_PARAMS: Readonly<Record<string, string>> = Object.freeze({
  aid: '582478',
  real_aid: '582478',
  version_code: '20800',
  pc_version: DOUBAO_VERSION,
  device_id: '2697515174213273',
  tea_uuid: '2697515174213273',
  web_id: '7677868049198630415',
  fp: 'verify_2697515174213273',
  chromium_version: DOUBAO_CHROMIUM_VERSION,
  runtime_version: DOUBAO_RUNTIME_VERSION,
  channel: 'win',
  language: 'zh',
  region: 'CN',
  sys_region: 'CN',
  tz_name: 'Asia/Shanghai',
  pkg_type: 'release_version',
  client_platform: 'pc_client',
  device_platform: 'web',
  doubao_device_platform: 'desktop',
  web_platform: 'desktop',
  samantha_web: '1',
  'use-olympus-account': '1',
})

/** 默认机器人（内容路由由服务端决定，这里只是客户端抓包里的常量）。 */
export const DOUBAO_DEFAULT_BOT_ID = '7338286299411103781'

/** 普通对话的 `agent_mode`；`1` 是「工作任务」，本渠道不发。 */
export const DOUBAO_CHAT_AGENT_MODE = 2

/** 文本块的 `block_type`；`10040` 是思考块。 */
export const DOUBAO_TEXT_BLOCK_TYPE = 10000
export const DOUBAO_THINKING_BLOCK_TYPE = 10040

/** 深度思考开关在 `need_deep_think` / `ext.use_deep_think` 上的取值。 */
export const DOUBAO_DEEP_THINK_OFF = 0
export const DOUBAO_DEEP_THINK_ON = 3

/** 会话窗口与单轮输出上限（客户端菜单未声明时的估值）。 */
export const DOUBAO_CONTEXT_WINDOW = 128_000
export const DOUBAO_MAX_TOKENS = 8_192

/** 模型键的形态判据：数字键（`0` / `3` / `5`）或 `person-*` 一类 slug。 */
export const DOUBAO_MODEL_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/

/** 模型的思考档位：`id` 是 DSH 侧档位名，`level` 是线上 `reasoning_effort` 值。 */
export interface DoubaoReasoningLevel {
  id: string
  name: string
  level: number
}

/**
 * 兜底档位阶梯。
 *
 * 低 / 中 / 高 是实测值（3/4/5）；极高 / 最高（6/7）来自新模型的菜单声明，
 * 尚未逐个完成过一轮请求，故只在对应模型**自己**声明时才出现 —— 档位以
 * 远端 `reasoning_effort_config.option_list` 为权威。
 */
export const DOUBAO_REASONING_LEVELS: readonly DoubaoReasoningLevel[] = Object.freeze([
  { id: 'low', name: '低', level: 3 },
  { id: 'mid', name: '中', level: 4 },
  { id: 'high', name: '高', level: 5 },
  { id: 'xhigh', name: '极高', level: 6 },
  { id: 'max', name: '最高', level: 7 },
])

/** 未指定档位时下发「高」（客户端菜单的默认档）。 */
export const DOUBAO_DEFAULT_REASONING_LEVEL_ID = 'high'

/** 兜底模型（只含普通对话模型，工作任务模型不在其中，理由见文件头）。 */
export interface DoubaoFallbackModel {
  id: string
  name: string
  reasoning: boolean
  /** 菜单里声明的倍率标记（如 `0.8x`），只用于展示。 */
  badge?: string
}

export const DOUBAO_FALLBACK_MODELS: readonly DoubaoFallbackModel[] = Object.freeze([
  // 「豆包 快速」关掉深度思考也能用：实测这条路由本身不回思考块。
  { id: '0', name: '豆包 快速', reasoning: false },
  { id: '3', name: '豆包 2.1 Turbo', badge: '专家', reasoning: true },
])

/** 默认模型：客户端自己在 `default_select_mode_map.chat` 里选的也是它。 */
export const DOUBAO_DEFAULT_MODEL_ID = '0'

/** 产品配置对象（渠道服务与适配器共用）。 */
export interface DoubaoProduct {
  id: string
  displayName: string
  defaultCredentialRef: string
  origin: string
  chatPath: string
  quotaPath: string
  catalogPath: string
  accountPath: string
  contextWindow: number
  maxTokens: number
  fallbackModels: readonly DoubaoFallbackModel[]
  defaultModelId: string
  /** 首字节与块间空闲上限（毫秒）。 */
  firstTokenTimeoutMs: number
  streamIdleTimeoutMs: number
  requestTimeoutMs: number
}

export const DOUBAO: DoubaoProduct = Object.freeze({
  id: DOUBAO_ID,
  displayName: DOUBAO_DISPLAY_NAME,
  defaultCredentialRef: DOUBAO_DEFAULT_CREDENTIAL_REF,
  origin: DOUBAO_ORIGIN,
  chatPath: DOUBAO_CHAT_PATH,
  quotaPath: DOUBAO_QUOTA_PATH,
  catalogPath: DOUBAO_CATALOG_PATH,
  accountPath: DOUBAO_ACCOUNT_PATH,
  contextWindow: DOUBAO_CONTEXT_WINDOW,
  maxTokens: DOUBAO_MAX_TOKENS,
  fallbackModels: DOUBAO_FALLBACK_MODELS,
  defaultModelId: DOUBAO_DEFAULT_MODEL_ID,
  firstTokenTimeoutMs: 120_000,
  streamIdleTimeoutMs: 300_000,
  requestTimeoutMs: 20_000,
})

/** 档位 id → 档位定义；未知 id 回落到默认档。 */
export function findDoubaoReasoningLevel(id: string | undefined): DoubaoReasoningLevel {
  if (id !== undefined) {
    const known = DOUBAO_REASONING_LEVELS.find((level) => level.id === id)
    if (known !== undefined) return known
    // 裸数字（远端菜单可能新增 8 档）：原值下发，不谎报成 5。
    if (/^\d{1,3}$/.test(id)) {
      const ordinal = Number(id)
      const named = DOUBAO_REASONING_LEVELS.find((level) => level.level === ordinal)
      if (named !== undefined) return named
      return { id, name: String(ordinal), level: ordinal }
    }
  }
  return DOUBAO_REASONING_LEVELS.find((level) => level.id === DOUBAO_DEFAULT_REASONING_LEVEL_ID)!
}

/** 兜底模型按 id 查表。 */
export function findDoubaoFallbackModel(id: string | undefined): DoubaoFallbackModel | undefined {
  return id === undefined ? undefined : DOUBAO_FALLBACK_MODELS.find((model) => model.id === id)
}
