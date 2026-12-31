/**
 * TRAE（字节跳动 TRAE IDE）产品配置。
 *
 * ## 数据来源
 *
 * 基于对 `E:\Workplace\APP\Golang\trae2api` 的逆向分析（2026-08），
 * 以及上游项目 `Sliverkiss/traework2api` 的实测结果。
 *
 * - API 端点：`trae2api/internal/upstream/constants.go`（实测可用的 SOLO 免费通道）；
 * - 客户端常量：官方 TRAE CN 1.107.1 / appVersion `3.4.38`、版本码 `20261124`
 *   （上游按版本码选名册；`20260811` 只返回旧名册，缺 8 个新 config）；
 * - 兜底模型表：`trae2api/internal/server/handler.go:247-280` 的 staticModels；
 * - 登录 URL 格式：`trae2api/internal/server/login.go` 的 `BuildLoginURL`。
 *
 * 因此这里定义**平行**的 `TraeProduct`：共用的是架构模式（产品差异收敛到单一真相源），
 * 不是那个类型。
 */

import { isIP } from 'node:net'
import { DEFAULT_BODY_LIMITED_IMAGE_MAX_BYTES, DEFAULT_IMAGE_PIXEL_BUDGET } from './image-budget.js'

/**
 * 兜底模型目录中的一个条目（对齐 Go 端 staticModels 格式）。
 *
 * 数据来源：`handler.go:247-280`（2026-08 实测快照）。
 * 远端 `batch_get_detail_param` 拉取失败时用此表回退。
 *
 * ⚠️ **数值是估值**（采信实测主流值 `contextWindow=200000`），远端可用时
 * **完全采信远端**的 `context_window_tokens` 与 `max_tokens`。旧的 `131072` /
 * `maxOutputTokens: 128000` 是 2026-08 的估值，已被实测推翻（见 `AGENTS.md`）。
 */
export interface TraeFallbackModel {
  id: string
  name: string
  contextWindow?: number
  requiredPlan?: 'pro-plus'
  accessIdentities?: readonly number[]
  /** 已知的上游内部/隐藏条目（远端不可用时也不该出现在目录里）。 */
  isHidden?: boolean
}

/**
 * TRAE 产品配置。
 */
export interface TraeProduct {
  /** provider 标识：注册到 `ctx.llm` 的路由名，也是账号列表的 provider 字段值。 */
  id: 'trae'
  /** 设置页 / 模型选择器展示名。 */
  displayName: string
  /** 上游 API 基址（Agent 服务：对话 + 模型列表）。 */
  agentHost: string
  /**
   * 模型目录基址（`batch_get_detail_param`）；缺省回退 {@link agentHost}。
   *
   * 官方 TRAE CN 1.107.1 / appVersion 3.4.38 的目录请求发往
   * `api5-normal.mchost.guru`；网络失败或 5xx 时仍回退旧的
   * `trae-api-cn.mchost.guru`，避免既有用户被新域名阻断。
   */
  catalogHost?: string
  /** 签到/积分/Ug 基址。 */
  ugHost: string
  /** OAuth/认证基址（ExchangeToken / GetUserInfo）。 */
  oauthHost: string
  /** 登录门户基址。 */
  consoleHost: string
  /** 客户端 ID（OAuth2 的 client_id）。 */
  clientId: string
  /** App ID（请求头 X-App-Id）。 */
  appId: string
  /**
   * IDE/客户端版本号（`X-Ide-Version` / `X-App-Version`）。
   *
   * 官方 TRAE CN 1.107.1 的 `product.json` 里 `appVersion=3.4.38`，同机抓包
   * 的模型目录与签到请求都发送这个值。历史实现固定 `0.1.52`，与 3.4.38
   * 官方客户端不一致（issue #1460）。
   */
  ideVersion: string
  /** IDE 版本号代码（日期式；3.4.38 为 `20261124`）。 */
  ideVersionCode: string
  /** 设备品牌（请求头 X-Device-Brand）。 */
  deviceBrand: string
  /** 操作系统版本（请求头 X-OS-Version）。 */
  osVersion: string
  /**
   * CPU 厂商（请求头 X-Device-Cpu）。
   *
   * 官方客户端取 `getSystemInformation().cpuBrand`（由 CPU model 名归一化为
   * `Intel` / `AMD` / `Apple` 等，见 `out/main.js` 的 `hst()`），再作为风险控制
   * 头发送。插件固定一个值作为稳定设备指纹，不随宿主变化。
   */
  deviceCpu: string
  /**
   * 设备类型（请求头 X-Device-Type / 签到的 x-device-type）。
   *
   * 官方客户端取宿主 `os_name`（`windows` / `macos` / `linux`）；插件固定
   * 一个产品身份，不随宿主变化。
   */
  deviceType: string
  /**
   * **默认**对话通道（`function`），模型未标明所属通道时使用。
   *
   * ⚠️ 它不是「唯一的通道」——各通道模型集不同，真正的通道归属由远端目录
   * 的每条 `function` 决定（见 {@link channels}）。
   */
  function: string
  /**
   * **可调用通道白名单**，**顺序即优先级**。
   *
   * 真实 CN IDE 3.4.38 用 `batch_get_detail_param` 一次查 11 个 function，每个
   * function 各自一套模型目录；同一条目在不同通道的可用性（`is_custom_model`
   * / `is_invisible_to_user` / `config_switch`）**可以不同**，而且
   * **模型只在列出它的通道里可调用**（发错通道 → 流内错误码）。
   *
   * ⚠️ **本表是白名单，不只是排序表**（Issue IKJOZ7）：上游下发的 11 个
   * function 里，**只有一部分**在本插件的推理端点
   * （`/api/agent/v3/llm_utils_chat`）下真正可调用。此前实现让 `parseTraeBatchModelList`
   * 「目录声明了什么通道就照着发什么通道」，于是 38 条目录里有 **19 条（50%）**
   * 带着不可调用的 `function`（`chat` / `builder` / `inline_chat` / `git_ai` …），
   * 用户一选中就稳定失败 —— 而报错文案（`the model is unknown` /
   * `param is invalid`）指向**模型**，极易误判成「这个模型坏了」。
   *
   * 逐通道实测（2026-10-04，真实凭据，每个 function 各发一次最小请求；
   * 脚本 `scripts/probe-trae-channel-callable.mjs`）：
   *
   * | 结果 | function |
   * |---|---|
   * | ✅ 可调用（**本表内容，15 个**） | `solo_agent` / `solo_work_lite` / `solo_agent_remote` / `solo_work_remote` / `solo_agent_lite` / `solo_design_lite` / `solo_design_remote` / `solo_coder` / `chat_v3` / `builder_v3` / `git_ai` / `code_reviewer` / `code_review_summary` / `multimodal` / `system_diagnosis` |
   * | ❌ 稳定被拒 | `chat`（`code=4023 the model is unknown`）/ `builder`（`4001 param is invalid`）/ `inline_chat`（`3003 model service is unavailable`） |
   * | ⚪️ 目录恒空 | `ui_builder_v2` / `solo_builder` / `custom_agent_generation` / `utils` |
   *
   * ⚠️ 与 issue 原文的两处差异（都以上表实测为准，别照抄 issue 的推测）：
   * - **`chat_v3` 是可调用的**，不要与 `chat` 混为一谈（issue 把二者并列怀疑）；
   * - **`solo_coder` 首测超时、复测 4/4 成功** ⇒ 归为可调用；其独有模型
   *   （`minimax-m2.7` 等）因此得以保留。
   *
   * ⚠️ **顺序即优先级**：同一模型被多个白名单通道列出时，取更靠前者
   * （见 `parseTraeBatchModelList` 的规则 2）。`solo_agent` 排首位是对齐官方
   * Auto Mode 选择器；`solo_work_lite` 紧随其后以保既有模型的通道尽量不变。
   * 专用通道（`multimodal` / `git_ai` / `code_reviewer` …）排末尾：只有当某个
   * 模型**不在**任何通用通道里时，才会落到它们上面（如
   * `multimodal_image_kimi-k2.5`）。
   *
   * 可用 `DSH_TRAE_CHANNELS`（逗号分隔）覆盖以试验其它通道 —— ⚠️ 覆盖的是
   * **整张白名单**，写错即过滤掉全部模型（这是有意的：宁可空目录，也不要
   * 再让不可调用的通道流出去）。
   */
  channels: readonly string[]
  /**
   * 远端不可用时的兜底输出上限（`max_tokens`）。
   *
   * 实测主流模型在远端声明的即为此值；远端可用时**以远端为准**。
   * 不放进 `fallbackModels` 逐条声明是因为各模型真实值并不一致
   * （4000 ~ 384000），逐条填只会编造出更细的假数据。
   */
  fallbackMaxOutputTokens?: number
  /**
   * 是否启用 Max 路由。挂载时绑定到渠道偏好，`DSH_TRAE_MAX_MODE` 优先。
   * 默认关闭。仅使用远端支持 Max 的模型及其声明窗口，最大 1M，输出仍最多 32K。
   */
  maxMode?: boolean
  /**
   * 是否启用 agent-v3 任务通道（`create_agent_task`）。默认关闭；开启后
   * TRAE 对话走官方任务通道，旧 `llm_utils_chat` 通道被上游拒绝时仍可用。
   * 挂载时绑定到渠道偏好，`DSH_TRAE_AGENT_V3` 优先。
   */
  agentV3?: boolean
  agentV3Fallback?: boolean
  /**
   * 是否启用原生 agent-v5 通道（`/api/agent/v5/generate`）。默认关闭；开启后
   * 优先走 v5，失败时回退 agent-v3（若开启）或旧通道。挂载时绑定到渠道偏好，
   * `DSH_TRAE_AGENT_V5` 优先。
   */
  agentV5?: boolean
  /**
   * 是否启用 agent-v3 历史快照增量续接（实验性）。默认关闭；开启后纯文本
   * 连续轮次只发新增消息并带 `history_id_list`，减少积分消耗、加快回复，
   * 并避开全量重发的 `4000105`；测试样本小，遇到不匹配会自动换新会话全量重建。
   */
  agentIncremental?: boolean
  /**
   * Max 模式白名单（逗号分隔，`DSH_TRAE_MAX_MODELS`）。留空 = 所有
   * `max_mode=true` 的模型都生效；含 `*` 亦表示全部。
   *
   * 对齐 `Trae2api-cn` 的 `TRAE_REMOTE_MAX_MODELS`。
   */
  maxModeModels?: readonly string[]
  /**
   * @deprecated **不再生效**。`is_invisible_to_user` 过滤已移至
   * `parseTraeBatchModelList` 作为硬性过滤执行，不再由本开关控制。保留字段
   * 仅为避免破坏现有 profile 配置中显式设置了该值的用户。
   */
  hideInternalModels?: boolean
  /**
   * 登录 URL 的 `plugin_version` 参数（**不是** IDE 版本号）。
   *
   * 实测值 `2.3.62834`（`login.sh:54`）—— 与 `ideVersion` 是两个独立字段：
   * 前者是登录门户认的插件版本，后者是 chat 端点的模型准入版本。
   */
  pluginVersion: string
  /** 默认凭据 ref（无账号池时的单凭据回退）。 */
  defaultCredentialRef: string
  /** User-Agent。 */
  userAgent: string
  /** 单张请求图片的像素预算；缺省见 `projectRequestImage`。 */
  imagePixelBudget?: number
  /** 单张请求图片的编码字节目标；缺省为 `REQUEST_IMAGE_MAX_BYTES`（2 MiB）。 */
  imageMaxBytes?: number
  /** 远端模型列表不可用时的兜底模型目录。 */
  fallbackModels: readonly TraeFallbackModel[]
}

/** 上游 API 基址（Agent 服务）。 */
export const TRAE_AGENT_HOST = 'https://trae-api-cn.mchost.guru'

// TOS/CDN endpoints vary by region. Check the raw authority and object path
// before URL normalization can erase credentials, slashes or traversal.
export function traeUploadUrl(host: string, uri: string): string {
  try {
    const absolute = /^https:\/\//i.test(uri)
    const base = absolute ? '' : /^(?:https:\/\/)?([a-z0-9.-]+(?::443)?)\/?$/i.exec(host)?.[1]
    if (!absolute && (!base || /^[a-z][\w+.-]*:/i.test(uri))) throw new Error()
    const target = absolute ? uri : 'https://' + base + '/' + uri.replace(/^\//, '')
    if (/[\s\x00-\x1f\x7f\\#]/u.test(target)) throw new Error()
    const path = /^https:\/\/[a-z0-9.-]+(?::443)?(\/[^?]*)/i.exec(target)?.[1]
    if (!path) throw new Error()
    // Inspect only path segments; signed query parameters may contain %2F.
    for (const segment of path.slice(1).split('/')) {
      const part = decodeURIComponent(segment)
      if (!part || part === '.' || part === '..' || /[/\\\x00-\x1f\x7f]|%(?:25|2e|2f|5c)/i.test(part)) throw new Error()
    }
    const url = new URL(target)
    const name = url.hostname
    if (url.protocol !== 'https:' || url.port || url.username || url.password || isIP(name)
      || name.length > 253 || !name.includes('.') || /\.(?:localhost|local|localdomain|internal|lan|home|corp|test|invalid|onion|arpa|example)$/.test(name)
      || name.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw new Error()
    return url.href
  } catch { /* Never include a signed URL in diagnostics. */ }
  throw new Error('trae: untrusted image upload URL')
}
/** 官方 TRAE CN 1.107.1 / appVersion 3.4.38 的模型目录基址。 */
export const TRAE_CATALOG_HOST = 'https://api5-normal.mchost.guru'
/** 官方客户端版本（`product.json` 的 `appVersion`）。 */
export const TRAE_APP_VERSION = '3.4.38'
/** 官方客户端版本代码（目录/签到请求头 `20261124`）。 */
export const TRAE_APP_VERSION_CODE = '20261124'
/** 官方包类型（`package-type`）。 */
export const TRAE_PACKAGE_TYPE = 'stable_cn'
/** 官方 Market/VSCode 客户端版本（签到 `x-market-client-id`）。 */
export const TRAE_MARKET_VSCODE_VERSION = '1.107.1'
/** 官方 LSCBD 渠道号（`x-lscbd-aid`）。 */
export const TRAE_LSCBD_AID = '787976'
/** 官方 LSCBD 平台（`x-lscbd-platform`）。 */
export const TRAE_LSCBD_PLATFORM = 'windows'
/** 签到/积分/Ug 基址。 */
export const TRAE_UG_HOST = 'https://api.trae.cn'
/** OAuth/认证基址。 */
export const TRAE_OAUTH_HOST = 'https://api.trae.com.cn'
/** 登录门户基址。 */
export const TRAE_CONSOLE_HOST = 'https://www.trae.cn'

/** 读取非空环境变量；空白值按缺省处理。 */
function envValue(name: string, fallback: string): string {
  const raw = process.env[name]
  const value = typeof raw === 'string' ? raw.trim() : ''
  return value.length > 0 ? value : fallback
}

/** 读取基址类环境变量，去掉尾部斜杠。 */
function envHost(name: string, fallback: string): string {
  return envValue(name, fallback).replace(/\/+$/, '')
}

/**
 * 兜底模型目录（32 个，对齐 Go 端 staticModels）。
 *
 * 来源：`handler.go:247-280`，2026-08 实测快照。
 * 顺序照抄 Go 端，不重排。远端可用时完全采信远端，本表只在远端整体失败时顶替。
 */
const TRAE_FALLBACK_MODELS: readonly TraeFallbackModel[] = [
  { id: 'qwen4-max', name: 'Qwen4-Max (Pro+)', requiredPlan: 'pro-plus' },
  { id: 'qwen3.8-max', name: 'Qwen3.8-Max' },
  { id: 'glm-5.4', name: 'GLM-5.4' },
  { id: 'glm-5.3-flashx', name: 'GLM-5.3-FlashX' },
  { id: 'glm-5.3', name: 'GLM-5.3' },
  { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' },
  { id: 'kimi-k3.1-pro', name: 'Kimi-K3.1-Pro' },
  /**
   * 上游把这个变体叫 `kimi-k3.1-pro-highspeed`；`kimi-k3.1-highspeed` 不在
   * 任何通道的名册里，发出去会得到 `4001 config item is empty`。
   */
  { id: 'kimi-k3.1-pro-highspeed', name: 'Kimi-K3.1-Highspeed' },
  { id: 'kimi-k2.8-preview', name: 'Kimi-K2.8-Preview' },
  { id: 'mimo-v2.6-pro', name: 'MiMo-V2.6-Pro' },
  { id: 'mimo-v2.6-flash', name: 'MiMo-V2.6-Flash' },
  { id: 'minimax-m3.1-flash', name: 'MiniMax-M3.1-Flash' },
  { id: 'step-5-preview', name: 'Step-5-Preview' },
  /**
   * 兜底表的 `id` 会被当作上游 `config_name` 直接发出去（见
   * `trae-adapter.ts` 的 `bodyObj.config_name`），所以它必须是**上游名册里的
   * config_name**，不能是 `display_config.display_name`。
   *
   * 上游 `solo_agent` 名册里这两个模型是：
   *
   * ```jsonc
   * { "config_name": "deepseek-v4.1-flash-1214", "display_config": { "display_name": "DeepSeek-V4.1-Flash-1214" } }
   * { "config_name": "deepseek-v4.1-flash",     "display_config": { "display_name": "DeepSeek-V4.1-Flash" } }
   * ```
   *
   * 写成显示名时，请求会带着 `ConfigName: "DeepSeek-V4.1-Flash"` 发出，上游
   * 回答 `4001 config item is empty for config opt: {..., "ConfigName":
   * "DeepSeek-V4.1-Flash", ...}` —— 一个看起来像「模型不被支持」、实际是
   * 「模型名写错了」的错误。
   *
   * `step-5` 已从上游所有通道下架（只剩 `step-5-preview`），一并移除。
   */
  { id: 'deepseek-v4.1-flash-1214', name: 'DeepSeek-V4.1-Flash-1214' },
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' },
  { id: 'DeepSeek-V4-Flash-Official', name: 'DeepSeek V4 Flash Official', contextWindow: 200_000 },
  { id: 'Doubao-Seed-2.1-Pro', name: 'Doubao Seed 2.1 Pro', contextWindow: 200_000 },
  { id: 'seed-code-pro-0430', name: 'Seed Code Pro 0430', contextWindow: 200_000 },
  { id: 'Doubao-Seed-2.1-Turbo', name: 'Doubao Seed 2.1 Turbo', contextWindow: 200_000 },
  { id: 'Doubao-Seed-2.0-Code', name: 'Doubao Seed 2.0 Code', contextWindow: 200_000 },
  { id: 'browser_use_subagent', name: 'Browser Use Subagent', contextWindow: 200_000, isHidden: true },
  { id: 'glm-5.2', name: 'GLM-5.2', contextWindow: 200_000 },
  { id: 'glm-5-turbo', name: 'GLM-5 Turbo', contextWindow: 200_000 },
  { id: 'glm-5', name: 'GLM-5', contextWindow: 200_000 },
  { id: 'DeepSeek-V4-Pro', name: 'DeepSeek V4 Pro', contextWindow: 200_000 },
  { id: 'DeepSeek-V4-Flash', name: 'DeepSeek V4 Flash', contextWindow: 200_000 },
  { id: 'kimi-k3', name: 'Kimi K3', contextWindow: 200_000 },
  { id: 'kimi-k2.7-code', name: 'Kimi K2.7 Code', contextWindow: 200_000 },
  { id: 'kimi-k2.6', name: 'Kimi K2.6', contextWindow: 200_000 },
  { id: 'minimax-m3', name: 'MiniMax M3', contextWindow: 200_000 },
  { id: 'qwen-3.7-plus', name: 'Qwen 3.7 Plus', contextWindow: 200_000 },
  { id: 'sagitta', name: 'Sagitta', contextWindow: 200_000 },
  { id: 'aquila', name: 'Aquila', contextWindow: 200_000 },
  { id: 'custom_model_gemini', name: 'Custom Gemini', contextWindow: 200_000 },
  { id: 'custom_model_placeholder', name: 'Custom Placeholder', contextWindow: 200_000 },
  { id: 'custom_model_1M_text', name: 'Custom 1M Text', contextWindow: 200_000 },
  { id: 'custom_model_1M', name: 'Custom 1M', contextWindow: 200_000 },
  { id: 'custom_model_kimi', name: 'Custom Kimi', contextWindow: 200_000 },
  { id: 'custom_model_claude', name: 'Custom Claude', contextWindow: 200_000 },
  { id: 'custom_model_gpt-5', name: 'Custom GPT-5', contextWindow: 200_000 },
  { id: 'custom_model_no-fc', name: 'Custom No-FC', contextWindow: 200_000 },
  { id: 'custom_model_deepseek_chat', name: 'Custom DeepSeek Chat', contextWindow: 200_000 },
  { id: 'custom_model_deepseek_reasoner', name: 'Custom DeepSeek Reasoner', contextWindow: 200_000 },
  { id: 'custom_model_deepseek_v4', name: 'Custom DeepSeek V4', contextWindow: 200_000 },
  { id: 'explore_sub_agent_v13', name: 'Explore Sub Agent V13', contextWindow: 200_000, isHidden: true },
  { id: 'explore_sub_agent_v2', name: 'Explore Sub Agent V2', contextWindow: 200_000, isHidden: true },
  { id: 'summary', name: 'Summary', contextWindow: 200_000, isHidden: true },
]

/**
 * **可调用通道白名单**（顺序即优先级，详见 `TraeProduct.channels` 的注释）。
 *
 * 内容来自逐通道实测（2026-10-04）：只放行在
 * `/api/agent/v3/llm_utils_chat` 下真正可调用的 15 个 function。
 * `chat` / `builder` / `inline_chat` 实测稳定被拒，**不得**放入；
 * `ui_builder_v2` / `solo_builder` / `custom_agent_generation` / `utils`
 * 目录恒空，放进来也无意义。
 *
 * 前三条是通用通道（官方 Auto Mode 用的就是它们），其余为专用通道：
 * - `solo_agent`：**首位**，对应 Auto Mode 的模型列表，包含最多的模型
 *   （实测 18 条）与 `display_contact_config` / `reasoning_effort_config`。
 * - `solo_work_lite`：本项目既有通道。⚠️ 历史注释说 `glm-5-turbo` / `sagitta`
 *   在此可用 —— 那两个模型**已从目录下架**（2026-10-04 实测不在任何通道里），
 *   该说法是过期快照，不要据此断言。
 * - `solo_agent_remote`：补上 agent 专有模型（`glm-5.1` / `kimi-k2.7-code` 等）。
 *
 * 可用 `DSH_TRAE_CHANNELS`（逗号分隔）覆盖。
 */
export const TRAE_CHANNELS: readonly string[] = resolveChannelList(
  process.env.DSH_TRAE_CHANNELS,
)

/** 解析 `DSH_TRAE_CHANNELS`；空/非法时回退默认通道列表。 */
function resolveChannelList(raw: string | undefined): readonly string[] {
  const fallback: readonly string[] = [
    // ── 通用通道（顺序即优先级）──
    'solo_agent',
    'solo_work_lite',
    'solo_agent_remote',
    'solo_work_remote',
    'solo_agent_lite',
    // ── 专用通道（只有通用通道都不含某模型时才会命中）──
    'chat_v3',
    'builder_v3',
    'solo_coder',
    'solo_design_lite',
    'solo_design_remote',
    'git_ai',
    'code_reviewer',
    'code_review_summary',
    'multimodal',
    'system_diagnosis',
  ]
  if (raw === undefined) return fallback
  const parsed = raw.split(',').map((item) => item.trim()).filter((item) => item.length > 0)
  return parsed.length > 0 ? parsed : fallback
}

/** 解析布尔型开关环境变量；只有显式真值才算开启。 */
export function isTruthyFlag(raw: string | undefined): boolean {
  if (raw === undefined) return false
  const value = raw.trim().toLowerCase()
  return value === '1' || value === 'true' || value === 'yes'
}

/**
 * agent-v3 任务通道的环境变量兜底开关（默认关闭）。
 * 渠道挂载时 `TRAE.agentV3` 被偏好文件的 getter 覆盖，且 `DSH_TRAE_AGENT_V3`
 * 始终优先于界面开关。
 */
export function isTraeAgentV3Enabled(): boolean {
  return isTruthyFlag(process.env.DSH_TRAE_AGENT_V3)
}

/**
 * 原生 agent-v5 通道的环境变量兜底开关（默认关闭）。
 * 渠道挂载时 `TRAE.agentV5` 被偏好文件的 getter 覆盖，且 `DSH_TRAE_AGENT_V5`
 * 始终优先于界面开关。
 */
export function isTraeAgentV5Enabled(): boolean {
  return isTruthyFlag(process.env.DSH_TRAE_AGENT_V5)
}

/** agent-v3 历史快照增量续接开关（实验性，默认关闭）。 */
export function isTraeAgentIncrementalEnabled(): boolean {
  return isTruthyFlag(process.env.DSH_TRAE_AGENT_INCREMENTAL)
}

/**
 * 解析 `DSH_TRAE_MAX_MODELS` 白名单。
 *
 * 留空返回 `undefined`（而非空数组）：空数组在下游是「白名单存在但什么都不匹配」
 * 的语义，会把 Max 模式**全部**关掉，与「留空 = 全部生效」相反。
 */
function resolveMaxModeModels(raw: string | undefined): readonly string[] | undefined {
  if (raw === undefined) return undefined
  const parsed = raw.split(',').map((item) => item.trim()).filter((item) => item.length > 0)
  return parsed.length > 0 ? parsed : undefined
}

/**
 * TRAE provider 配置。
 */
export const TRAE: TraeProduct = {
  id: 'trae',
  displayName: 'TRAE (字节)',
  agentHost: TRAE_AGENT_HOST,
  catalogHost: envHost('DSH_TRAE_CATALOG_HOST', TRAE_CATALOG_HOST),
  ugHost: TRAE_UG_HOST,
  oauthHost: TRAE_OAUTH_HOST,
  consoleHost: TRAE_CONSOLE_HOST,
  clientId: 'en1oxy7wnw8j9n',
  appId: '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8',
  ideVersion: TRAE_APP_VERSION,
  /**
   * IDE 版本号代码（上游按这个数值**选模型名册**）。
   *
   * 上游不是返回一份固定目录，而是按 `X-Ide-Version-Code` 的值返回**不同的
   * 名册**。同一凭据、同一请求体，只改这一个头（实测，CN 消费网关
   * `POST /api/ide/v1/batch_get_detail_param`）：
   *
   * | version code | 唯一 config_name 数 |
   * | --- | --- |
   * | `20260811`（本值之前） | 118 |
   * | `20261124` | 126 |
   * | `20261217` | 126 |
   *
   * `20261124` 起新增 8 个 config，且**旧值独有的是严格子集**（升级安全）：
   *
   * ```
   * seed-code-20b-1210                [solo_agent]
   * search_agent_dpsk_v4.1_flash      [solo_agent]
   * Kuka-T                            [solo_agent, solo_agent_remote]
   * deepseek-v4.1-flash-350K          [solo_agent]
   * deepseek-v4.1-flash-400K          [solo_agent]
   * deepseek-v4.1-flash-450K          [solo_agent]
   * deepseek-v4.1-flash-500K          [solo_agent]
   * glm-5.3_advisor                   [solo_agent, solo_agent_remote]
   * ```
   *
   * 按通道的 config 数：`solo_agent` 78 → 88，`solo_agent_remote` 78 → 82。
   *
   * 3.4.38 官方客户端发送的组合是 `ideVersion=3.4.38` +
   * `ideVersionCode=20261124`；本配置两者一起对齐（issue #1460）。
   * 历史实现只把版本码提到 `20261124`、版本仍为 `0.1.52`，虽然目录可用，
   * 但请求身份不是官方形态。
   */
  ideVersionCode: TRAE_APP_VERSION_CODE,
  // Windows/Intel 设备档案；可用 DSH_TRAE_DEVICE_* 覆盖为宿主真实值。
  // 不把抓包者的笔记本型号写死成唯一档案。
  deviceBrand: envValue('DSH_TRAE_DEVICE_BRAND', 'Default string'),
  osVersion: envValue('DSH_TRAE_OS_VERSION', 'Windows 11'),
  deviceCpu: envValue('DSH_TRAE_DEVICE_CPU', 'Intel'),
  deviceType: envValue('DSH_TRAE_DEVICE_TYPE', 'windows'),
  function: 'solo_work_lite',
  channels: TRAE_CHANNELS,
  fallbackMaxOutputTokens: 32_000,
  get maxMode() { return isTruthyFlag(process.env.DSH_TRAE_MAX_MODE) },
  get agentV3() { return process.env.DSH_TRAE_AGENT_V3 === undefined ? undefined : isTraeAgentV3Enabled() },
  get agentV5() { return isTraeAgentV5Enabled() },
  get agentIncremental() { return isTraeAgentIncrementalEnabled() },
  maxModeModels: resolveMaxModeModels(process.env.DSH_TRAE_MAX_MODELS),
  hideInternalModels: isTruthyFlag(process.env.DSH_TRAE_HIDE_INTERNAL),
  pluginVersion: '2.3.62834',
  defaultCredentialRef: 'TRAE_ACCESS_TOKEN',
  userAgent: 'TraeClient/TTNet',
  // 网关按请求体体积设限（≈30 MB 回流内 413 EntryTooBig，#1055），原图截图会很快
  // 填满；按体积受限车道的档位缩图。只限单张大小，请求总量仍由宿主负责。
  imagePixelBudget: DEFAULT_IMAGE_PIXEL_BUDGET,
  imageMaxBytes: DEFAULT_BODY_LIMITED_IMAGE_MAX_BYTES,
  fallbackModels: TRAE_FALLBACK_MODELS,
}
