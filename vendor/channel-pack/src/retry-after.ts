/**
 * `retry-after` 响应头解析（秒数或 HTTP 日期）→ 毫秒。
 *
 * ## 为什么必须只有一份实现
 *
 * 同一份判据此前在本仓库有**两处私有实现**（`opencode-adapter.ts` 的
 * `parseRetryAfterHeader`、`opencode-product.ts` 的 `parseRetryAfterMs`），
 * 内容几乎逐字相同。现在 Cline 也要用它（服务端在 429 上会给出真实等待时长），
 * 若再抄一份就是第三份 —— 而它有两个**必须一致**的细节，抄漏任一个都会静默出错：
 *
 * ## 细节 1：`0` 是合法值（「立即解除」）
 *
 * 调用方必须用 `=== undefined` 判空。任何 falsy 判据（`if (!ms)`、`ms ?? 默认值`
 * 之外的花样）都会把 `0` 变成「未知」，再退避一小时 —— 那会让刚被限流的账号
 * 白白锁一小时。
 *
 * ## 细节 2：纯数字必须走「秒」分支，不能落到 `Date.parse`
 *
 * `Date.parse('900')` 会解析成 **1970 年**的某个时刻，于是 `at - now` 是个巨大负数，
 * 被 `Math.max(0, …)` 抹成 `0`（=「立即解除」）—— 额度刚用尽的账号会被马上重选，
 * 形成**无限空转**（`opencode-product.ts` 的注释里记着这个坑）。
 */

/**
 * 解析 `retry-after` 头值。
 *
 * @param raw 头部原文（`null` / 空串 / `undefined` 都表示「服务端没给」）。
 * @param nowMs 当前时刻（注入以便单测）。
 * @returns 等待毫秒数；`0` 表示「立即解除」；`undefined` 表示**服务端没有声明**
 *   （调用方必须与 `0` 区别对待）。
 */
export function parseRetryAfterMs(
  raw: string | null | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  if (raw === undefined || raw === null) return undefined
  const text = raw.trim()
  if (text === '') return undefined
  // Retry-After 的秒数形式只接受非负整数。`Number()` 会把 `0x2`、`1e2`、
  // `1.5` 甚至 `-5` 都吃成数字；前两者会变成意外的等待时长，后两者再落到
  // `Date.parse` 时还可能被当成年份。凡是「看起来像数字」的非法形态，都在
  // 这里直接判为未声明，交给调用方使用保守兜底。秒数还要通过安全整数校验：
  // 极大数字会溢出为 `Infinity` 或超出安全整数范围，不能变成永久冷却；这与
  // 主仓 `src/accounts/core/upstream-signals.js` 的语义保持一致。
  if (/^[+-]?\d/.test(text)) {
    if (!/^\d+$/.test(text)) return undefined
    const milliseconds = Number(text) * 1000
    return Number.isSafeInteger(milliseconds) ? milliseconds : undefined
  }
  const at = parseHttpDateMs(text, nowMs)
  return at === undefined ? undefined : Math.max(0, at - nowMs)
}

const HTTP_DATE_WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

/** Parse the three RFC 9110 HTTP-date forms in GMT; reject dates Date.parse would roll. */
function parseHttpDateMs(value: string, nowMs: number): number | undefined {
  const short = /^[A-Za-z]+, (\d{2}-[A-Za-z]{3}-)(\d{2})( \d{2}:\d{2}:\d{2} GMT)$/.exec(value)
  let at: number
  if (short) {
    const cutoff = new Date(nowMs)
    cutoff.setUTCFullYear(cutoff.getUTCFullYear() + 50)
    const endYear = cutoff.getUTCFullYear()
    const year = endYear - ((endYear - Number(short[2])) % 100)
    const read = (candidate: number) => Date.parse(short[1] + candidate + short[3])
    at = read(year)
    if (at > cutoff.getTime()) at = read(year - 100)
  } else {
    at = Date.parse(value.endsWith(' GMT') ? value : value + ' GMT')
  }
  if (!Number.isFinite(at)) return undefined
  const date = new Date(at)
  const canonical = date.toUTCString()
  const [weekday, day, month, year, time] = canonical.split(/[ ,]+/)
  const rfc850 = `${HTTP_DATE_WEEKDAYS[date.getUTCDay()]}, ${day}-${month}-${year.slice(-2)} ${time} GMT`
  const asctime = `${weekday} ${month} ${String(Number(day)).padStart(2, ' ')} ${time} ${year}`
  return /^[0-9]{4}$/.test(year) && [canonical, rfc850, asctime].includes(value) ? at : undefined
}

/**
 * 从 `fetch` 风格的响应头取（`headers.get('retry-after')`）。
 *
 * ⚠️ 参数类型刻意**不写 `Headers`**：本仓库同时被 DOM 与 undici 两套 `Headers`
 * 类型覆盖，写字面量类型会让其中一套编译不过。结构化的 `{ get() }` 两边都满足。
 */
export function retryAfterMsFromResponse(
  headers: { get(name: string): string | null } | null | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  if (headers === null || headers === undefined) return undefined
  return parseRetryAfterMs(headers.get('retry-after'), nowMs)
}

/**
 * 从普通记录形态取（大小写两种键都认）。
 *
 * `undici` 的 `Headers` 之外，有些调用方（单测替身、代理层）拿到的是
 * `Record<string, string>`，且键名大小写不保证。
 */
export function retryAfterMsFromRecord(
  headers: Readonly<Record<string, string>> | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  if (headers === undefined) return undefined
  return parseRetryAfterMs(headers['retry-after'] ?? headers['Retry-After'], nowMs)
}
