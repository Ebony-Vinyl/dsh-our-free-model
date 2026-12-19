/**
 * 官方 ZCode 的 system 身份块（**3012 准入的唯一开关**）。
 *
 * ## 为什么必须内置这段文本
 *
 * 上游对 `/zcode-plan/anthropic` 通道做**请求体内容检查**：`system` 字段
 * 缺少官方的身份块结构时，直接返回
 * `\{"code":3012,"msg":"request has been blocked due to unusual activity."\}`（实测）。
 *
 * 实测矩阵（2026-12-02，官方 4.0.0 客户端形态；同账号）：
 *
 * | system 内容 | 字符数 | 结果 |
 * |---|---|---|
 * | 无 system | 0 | ✗ 405 + `3012`（This client is not supported） |
 * | 仅 cliPrefix（4.0） | 35 | ✗ 405 + `3012` |
 * | **cliPrefix + stable（4.0 一段）** | **1264** | **✓ 200 + SSE** |
 * | cliPrefix + stable + env + caller（4 块） | — | ✗ 405 + `3012`（4.0 上限 3 块） |
 *
 * ⇒ **判据是身份块内容 + system 块数（≤3）**；HTTP 头也必须用官方 4.0 的值
 * （旧 3.x 头会得到 HTTP 200 + `{"code":0}` 的静默空回执）。
 *
 * 历史记录（2026-10-03，issue IKJI0Y，本机三个账号、17 次请求）。
 * 以下结论仅适用于当时的 3.x 环境。关于 HTTP 头、版本头和块结构的判断
 * 已由上方 2026-12-02 的 4.0 实测取代，不能据此省略 4.0 请求头。
 *
 * 1. **HTTP 状态码是 `405`**，不是 `403`。排查时别按 403 找。
 * 2. **日期块在这个窗口不是判据**（`withContextPrefix` 去掉照样 200）。
 *    它仍照发（官方如此、零成本），但它与身份块是**必要非充分**的关系，
 *    ❌ **不要再把它写成「3012 的最后一个开关」当成唯一结论** ——
 *    那句来自早期窗口，见 {@link withContextPrefix}。
 *    当时逐项排除的**非判据**还有：HTTP 头、版本头（`3.14.3`/`3.14.4`/`4.0.0`）、
 *    请求频率（单账号无间隔连发 6 发）、多轮历史（`tool_use`/`tool_result`）、
 *    `tools` 声明、账号池中的其它账号。完整矩阵见 README 的 ZCode 章节。
 *
 * ⚠ 即便如此，「身份块达标仍 3012」**目前没有已知解释**。遇到时的可观测信息
 * 由 `src/zcode-diagnostics.ts` 打进错误文案（账号序号 / 计数 / 间隔 /
 * **实测**身份块字符数 / 日期块有无），诊断行**不含任何凭据**。
 *
 * ## ⚠ 维护警告（来自 `dsh-free-glm/patches/zcode-official-identity.ts`）
 *
 * 上游策略与此结构**强耦合**：官方客户端升级后若改变身份块结构，
 * 需要同步更新本文件，否则会重新出现 3012 —— 而
 * **3012 有账号冷却惩罚**（30 分钟；24h 内第 3 次起 24h；**5 次停用**）。
 * **不要为了调试反复触发。**
 *
 * ## 本文件里的文本从哪来
 *
 * 4.0 文本从本机安装的官方客户端 `/opt/ZCode`（zcode 4.0.0）的
 * `resources/glm/zcode.cjs` 程序化提取（CLI prefix + Agent Identity
 * 的 stable 段；esbuild 编译后读常量再字面量化），避免手抄引入偏差。
 * 3.x 时期的文本来自 `a137460387/zcode2api` 对 3.11.2 bundle 的反解。
 */

/** 第一块：CLI 身份前缀（官方 4.0 以此开头，35 字符）。 */
export const OFFICIAL_CLI_PREFIX: string =
  "You are ZCode, an interactive agent"

/**
 * 第二块：stable 段（多段用 `\n\n` 连接）。
 *
 * ⚠ 只发**准入必需**的部分。官方完整身份块还含 5KB 的 dynamic 段
 * （`# Communicating with the user` / `# Context management`），
 * 那些是**给 ZCode 内 coding agent 的行为指令**，与准入无关 ——
 * 且它们会被放在 system 开头，**压过调用方（DSH）自己的 prompt**，
 * 表现为「啰嗦、慢」。故此处不含 dynamic 段。
 */
export const OFFICIAL_STABLE_SECTIONS: readonly string[] = [
  "\nYou are an agent working with the user toward their goals, using your own judgment along the way.\n\nIMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes. Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases.\n\n# Harness\n - Text you output outside of tool use is displayed to the user as Github-flavored markdown in a terminal.\n - Tools run behind a user-selected permission mode; a denied call means the user declined it — adjust, don't retry verbatim.\n - The system may send updates, reminders, or modifications to rules via mid-conversation system turns. These are system-controlled, unlike function results. Hooks may intercept tool calls; treat hook output as user feedback.\n - Prefer the dedicated file/search tools over shell commands when one fits. Independent tool calls can run in parallel in one response.\n - Reference code as `file_path:line_number` — it's clickable."
]

/** 官方预期的 `cliPrefix + stable` 合计长度（供自检与单测断言）。 */
export const OFFICIAL_IDENTITY_CHARS = 1264

/** Anthropic Messages 的内容块（ZCode 只接受 `text` 块）。 */
export interface ZcodeTextBlock {
  type: 'text'
  text: string
  cache_control?: { type: 'ephemeral' }
}

/**
 * 构造官方 4.0 形态的 `system` 块数组。
 *
 * ## 结构（官方 4.0，实测）
 *
 * ```
 * block[0] = cliPrefix（35 字符）        ← 准入必需
 * block[1] = stable（1229 字符）         ← 准入必需
 * block[2] = "# Environment" 段 + 调用方 system（合并在同一块；cache_control 打在最后一块）
 * ```
 *
 * ⚠️ **system 块数上限为 3**：4.0 起，在身份块之后追加第 4 个 system 块
 * （例如把调用方 prompt 单独 append）会直接得到
 * `HTTP 405 {"code":3012,"msg":"This client is not supported..."}`。
 * 故调用方 prompt 必须并入 environment 块；身份块 + environment + 调用方
 * 合计仍是 3 块。
 *
 * @param callerSystem 调用方的 system（DSH 的完整 prompt / AGENTS.md 规则）
 * @param options.cwd  工作目录。
 *        官方实现声明「cwd is never "unknown" in real traffic」，
 *        故调用方必须给真值。
 * @param options.provider 展示用的 provider id（进 environment 段）。
 * @param options.model 模型名（进 environment 段的 poweredByLine）。
 */
export function buildZcodeSystemBlocks(
  callerSystem: string | undefined,
  options: {
    cwd: string
    provider?: string
    model?: string
    platform?: string
    osVersion?: string
  },
): ZcodeTextBlock[] {
  const ephemeral = { type: 'ephemeral' as const }
  const stable = OFFICIAL_STABLE_SECTIONS.join('\n\n')
  let environment = buildEnvironmentSection(options)
  if (typeof callerSystem === 'string' && callerSystem.trim().length > 0) {
    environment = environment + '\n\n' + callerSystem
  }
  const blocks: ZcodeTextBlock[] = [
    { type: 'text', text: OFFICIAL_CLI_PREFIX },
    { type: 'text', text: stable },
    { type: 'text', text: environment },
  ]
  /**
   * ★ **只在最后一块**打 prompt caching 断点（维持原位置，与 3 块上限兼容）。
   *
   * 1. 前缀式缓存语义：位于最后一块（`block[2]`）的断点覆盖前两块与整段 `environment + callerSystem`；
   * 2. 断点预算（单请求最多 4 个）：system 仅占 1 个，预算留给 tools（总断点数 2 ≤ 4）；
   * 3. `callerSystem`（如数十 KB 的 `AGENTS.md`）必须落在断点内，否则每步都重算其 prefill；
   * 4. `cache_control` 只是缓存提示，不参与 3012 准入判据。
   */
  const last = blocks[blocks.length - 1]
  if (last !== undefined) last.cache_control = ephemeral
  return blocks
}

/**
 * 构造官方形态的 `# Environment` 段。
 *
 * 官方每个会话都会告诉模型它的运行环境。不发的实测后果：
 * 问「Which model are you?」只能答出笼统的 "GLM" —— 因为它**没被告知**
 * 自己在 `zcode/glm-5.3-flash`、也不知道工作目录与平台。
 *
 * 这不只是自我认知问题：不知道 `Platform` / `Shell` 会以为该给 bash 命令
 * （而这里是 PowerShell），不知道工作目录会用相对路径瞎猜。
 */
export function buildEnvironmentSection(options: {
  cwd: string
  provider?: string
  model?: string
  platform?: string
  osVersion?: string
}): string {
  const cwd = options.cwd.trim().length > 0 ? options.cwd : '.'
  const provider = options.provider ?? 'zcode'
  const model = options.model ?? 'glm-5.3-flash'
  const platform = options.platform ?? process.platform
  return [
    '# Environment',
    'You have been invoked in the following environment:',
    ` - Primary working directory: ${cwd}`,
    ` - Is a git repository: ${isGitRepo(cwd) ? 'yes' : 'no'}`,
    ` - Platform: ${platform}`,
    ` - Shell: ${platform === 'win32' ? 'powershell' : 'bash'}`,
    ` - OS Version: ${options.osVersion ?? `${platform} ${process.arch}`}`,
    ` - You are powered by the model named ${provider}/${model}.`,
  ].join('\n')
}

/** 判断目录是否是 git 仓库 —— 只看 `.git` 是否存在（廉价、无副作用）。 */
function isGitRepo(cwd: string): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { existsSync } = require('node:fs') as typeof import('node:fs')
    const { join } = require('node:path') as typeof import('node:path')
    return existsSync(join(cwd, '.git'))
  } catch {
    return false
  }
}

/**
 * `<system-reminder>` 日期块（官方逐字形态，**照发但不是 3012 的判据**）。
 *
 * ⚠ 桥侧源码曾称这是「3012 的最后一个开关」。**2026-10-03 实测推翻了它**：
 * 去掉日期块、带完整身份块的请求**照样 HTTP 200**（见文件头注释）。
 * 它与身份块是**必要非充分**的关系 —— 仍照发是因为官方如此、且零成本，
 * 但**别把「缺了它就一定 3012」当成结论**，那会让排查在错误的方向上耗时间。
 */
const CONTEXT_PREFIX_INTRO =
  "As you answer the user's questions, you can use the following context:"

/** 结尾段（⚠ 前有 **6 个空格**缩进，官方逐字如此）。 */
const CONTEXT_PREFIX_OUTRO =
  '      IMPORTANT: this context may or may not be relevant to your tasks. '
  + 'You should not respond to this context unless it is highly relevant to your task.'

/** 本地时区的 ISO 日期（官方用本地日期，**不是** UTC）。 */
export function formatLocalIsoDate(date: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * 构造 `<system-reminder>` 上下文块。
 *
 * ⚠ 形态细节（逐字复刻，不要"优化"）：
 * - 整块是**一个** `{type:'text'}`，插到 `content` **数组**最前面 ——
 *   不是拼进文本字符串（后者会改变结构，仍被判为裸请求）
 * - `outro` 前有 **6 个空格**缩进
 * - 空行由 `join('\n')` 里的空串产生
 * - 日期用**本地时区**的 ISO 日期
 */
export function buildContextPrefixBlock(now: Date = new Date()): ZcodeTextBlock {
  const body = [
    CONTEXT_PREFIX_INTRO,
    `# currentDate\nToday's date is ${formatLocalIsoDate(now)}.`,
    '',
    CONTEXT_PREFIX_OUTRO,
  ].join('\n')
  return { type: 'text', text: `<system-reminder>${body}</system-reminder>` }
}

/** 判断一条消息的 content 是否已经是「已插过日期块」的形态。 */
function startsWithSystemReminder(content: unknown): boolean {
  if (typeof content === 'string') return content.startsWith('<system-reminder>')
  if (Array.isArray(content)) {
    const first = content[0] as { text?: unknown } | undefined
    return typeof first?.text === 'string' && first.text.startsWith('<system-reminder>')
  }
  return false
}

/**
 * 给**首轮 user 消息**的 content 数组最前面插入日期块。
 *
 * 规则（官方行为）：
 * - 只处理第一条消息，且它必须是 `role === 'user'`
 * - **幂等**：已以 `<system-reminder>` 开头则不重复插
 * - 纯文本 content 会被转成块数组（官方就是数组形态）
 */
export function withContextPrefix<T extends { role: string; content: unknown }>(
  messages: readonly T[],
  now: Date = new Date(),
): Array<Record<string, unknown>> {
  const out = messages.map((message) => ({ ...message }) as Record<string, unknown>)
  const first = out[0]
  if (first === undefined || first.role !== 'user') return out
  if (startsWithSystemReminder(first.content)) return out

  const prefix = buildContextPrefixBlock(now)
  const content = first.content
  if (Array.isArray(content)) {
    first.content = [prefix, ...content]
  } else if (typeof content === 'string') {
    first.content = [prefix, { type: 'text', text: content }]
  } else {
    first.content = [prefix]
  }
  return out
}
