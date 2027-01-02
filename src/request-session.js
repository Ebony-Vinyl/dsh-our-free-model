/**
 * 转发端口上「这一轮属于哪个对话」的读取与净化。
 *
 * 转发端口是网络入口，它不知道调用者是哪个 CLI，只能按约定从请求头读出会话键。
 * 这条信息对下游车道是有用的状态：免费车道按会话计额度，聚合车道要发 `x-session-id`
 * 免得同一个 Key 上的并发对话在上游合流，需要会话头的服务商（Command Code 的
 * `CommandCode-Session-Id`）不接受没有会话的请求。所以在这里读一次，交给各条车道，
 * 由各车道决定发不发出去——不认这个头的上游不会看到它。
 *
 * 头部名称按各客户端实际发送的写法列全：OpenCode / Kilo Code / ZCode / oh-my-pi /
 * Crush 用 `x-session-id`，Codex 与 Pi 用 `session-id`，Pi 在 /v1/responses 上还会用
 * `x-session-affinity`，Claude Code 用 `x-claude-code-session-id`，pi-ai 的旧形态用
 * `session_id`。`x-client-request-id` 不在此列：它是单次请求的关联 id，按它分会话
 * 等于每个请求都换一个会话，反而破坏了上游的对话连续性。
 *
 * @module src/request-session.js
 */

const SESSION_HEADER_NAMES = [
  'session_id', 'session-id', 'x-session-id', 'x-session-affinity', 'x-opencode-session',
  'x-claude-code-session-id', 'x-client-session-id', 'agent-session-id',
  'x-deepseek-harness-session-id',
]

// 会话键最终会出现在发给上游的请求头里，所以只接受可打印 ASCII 且不含逗号的值：
// 控制字符能拆开一个头字段，而 Node 用逗号合并重复的同名字段，含逗号的值会让
// 「两个会话」看起来像一个。上限取 200，与本机已有的会话头净化口径一致。
const MAX_SESSION_LENGTH = 200
const UNSAFE_SESSION = /[^\x20-\x7e]|,/

/**
 * 值能不能原样当一个请求头的值用。
 *
 * @param {unknown} value
 * @returns {string|undefined} 净化后的会话键；不合规时为 undefined
 */
export function headerSafeSessionId(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' || trimmed.length > MAX_SESSION_LENGTH || UNSAFE_SESSION.test(trimmed)
    ? undefined
    : trimmed
}

/**
 * 从入站请求头里读会话键。
 *
 * @param {unknown} headers Node 的 `request.headers`
 * @returns {string|undefined}
 */
export function sessionIdFromHeaders(headers) {
  if (headers === null || typeof headers !== 'object') return undefined
  for (const name of SESSION_HEADER_NAMES) {
    const value = headers[name]
    // 同名头重复时 Node 把它们并成一个逗号串，headerSafeSessionId 会拒掉它：
    // 两个会话拼起来不是一个会话。
    const session = headerSafeSessionId(Array.isArray(value) ? value[0] : value)
    if (session !== undefined) return session
  }
  return undefined
}
