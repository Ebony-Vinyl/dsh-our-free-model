/**
 * The gateway dashboard must feedback its own state, not poll blindly.
 *
 * The page used to call `setInterval(load, 30000)` and, on failure, write
 * "加载失败：<message>" and keep going forever. Three UX consequences:
 *
 *   - a slow gateway looked like a dead page (nothing changed while loading);
 *   - a gateway that was genuinely down got hammered every 30s indefinitely and
 *     the message never said whether it would recover;
 *   - a 401/403 re-armed the gate panel and then kept polling against it.
 *
 * It also printed "生成于 Invalid Date" whenever the server omitted
 * `generatedAt`. These checks pin the fixed behaviour: a visible loading state,
 * bounded retries with backoff, a stop that tells the user what to do, and an
 * honest timestamp fallback.
 *
 * Run: node scripts/dashboard-ux-test.mjs
 */
import fs from 'node:fs'
import vm from 'node:vm'

let failures = 0
const check = (name, ok, detail = '') => {
  failures += ok ? 0 : 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === '' ? '' : ` — ${detail}`}`)
}

const html = fs.readFileSync(new URL('../worker/dashboard.html', import.meta.url), 'utf8')
const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? ''
check('the dashboard still ships one inline script', script.length > 1000, `${script.length} chars`)

// ── a DOM stub just rich enough for load() to run ────────────────────────────
function makeContext({ response, failTimes = 0, delayed = false }) {
  const text = new Map()
  const timers = []
  let calls = 0
  const element = name => ({
    textContent: '',
    innerHTML: '',
    style: {},
    value: '',
    get id() { return name },
  })
  const nodes = new Map()
  const document = {
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, element(id))
      return nodes.get(id)
    },
    querySelector(selector) {
      if (!nodes.has(selector)) nodes.set(selector, element(selector))
      return nodes.get(selector)
    },
  }
  const localStorage = { getItem: () => null, setItem: () => {} }
  const context = {
    document,
    localStorage,
    location: { search: '' },
    URLSearchParams,
    Number, Math, Date, Object, Array, JSON, String, console,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length },
    clearTimeout: () => {},
    setInterval: () => { throw new Error('the dashboard must not use setInterval any more') },
    fetch: async () => {
      calls += 1
      if (delayed) await new Promise(resolve => setTimeoutReal(resolve, 10))
      if (calls <= failTimes) throw new Error('connect ECONNREFUSED 127.0.0.1:8787')
      return {
        status: response.status,
        ok: response.status < 400,
        json: async () => response.body,
      }
    },
  }
  context.globalThis = context
  return { context, nodes, timers, text, calls: () => calls }
}
const setTimeoutReal = (fn, ms) => setTimeout(fn, ms)

/** Run the page script and hand back its globals so tests can drive it. */
function loadPage(options) {
  const harness = makeContext(options)
  vm.createContext(harness.context)
  vm.runInContext(script, harness.context, { filename: 'dashboard.html' })
  return harness
}

const goodPayload = {
  generatedAt: Date.now(),
  totals: { ips: 1, req: 2, in: 3, out: 4 },
  hourly: [], // eslint-disable-line
  ips: [],
  models: {},
  days: [],
  day: '2026-11-27',
  auth: {},
}
// Minimal render inputs: the render helpers index into these collections.
goodPayload.hourly = []
const payload = {
  ...goodPayload,
  days: [['2026-11-27', { req: 2 }]],
  ips: [{ hash: 'abcdef0123456789', req: 2, today: 2, freq1h: 1, in: 3, out: 4, rej: 0, conc: 0, concMax: 1, models: {}, last: Date.now() }],
}

console.log('\n=== 1. a visible loading state, then a polling schedule ===')
{
  const page = loadPage({ response: { status: 200, body: payload } })
  const pending = page.context.load()
  check('the page says it is loading before the response arrives', page.nodes.get('gen').textContent === '加载中…', page.nodes.get('gen').textContent)
  await pending
  check('and reports the generation time afterwards', /^生成于 /.test(page.nodes.get('gen').textContent), page.nodes.get('gen').textContent)
  check('the next poll is scheduled rather than fixed-interval', page.timers.length >= 1, `${page.timers.length} timer(s)`)
  check('the scheduled delay is the polling interval', page.timers.at(-1)?.ms === 30000, String(page.timers.at(-1)?.ms))
}

console.log('\n=== 2. a bad timestamp no longer prints "Invalid Date" ===')
{
  const page = loadPage({ response: { status: 200, body: { ...payload, generatedAt: undefined } } })
  await page.context.load()
  check('the fallback is explicit', page.nodes.get('gen').textContent === '生成于 未知（服务器未给出生成时间）', page.nodes.get('gen').textContent)
  const page2 = loadPage({ response: { status: 200, body: { ...payload, generatedAt: 'not-a-date' } } })
  await page2.context.load()
  check('a malformed value falls back too', page2.nodes.get('gen').textContent === '生成于 未知（服务器未给出生成时间）', page2.nodes.get('gen').textContent)
}

console.log('\n=== 3. failures back off, then stop and say what to do ===')
{
  const page = loadPage({ response: { status: 200, body: payload }, failTimes: 99 })
  const delays = []
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await page.context.load()
    const next = page.timers.at(-1)
    if (next !== undefined) delays.push(next.ms)
  }
  check('each retry waits longer than the last', delays.length >= 2 && delays[1] > delays[0], JSON.stringify(delays))
  check('the delay is capped, not unbounded', delays.every(ms => ms <= 30000 * 8), JSON.stringify(delays))
  const message = page.nodes.get('err').textContent
  check('the final message names the next action', /已停止自动刷新/.test(message) && /点击「刷新」/.test(message), message)
  check('and it is no longer claiming it will retry', !/将自动重试/.test(message), message)
}

console.log('\n=== 4. an auth failure stops polling instead of looping ===')
{
  const page = loadPage({ response: { status: 401, body: {} } })
  await page.context.load()
  check('the gate is shown again', page.nodes.get('gate').style.display === 'flex', String(page.nodes.get('gate').style.display))
  check('with an actionable reason', page.nodes.get('gateErr').textContent === '令牌无效，请重新输入', page.nodes.get('gateErr').textContent)
  check('and nothing was scheduled', page.timers.length === 0, `${page.timers.length} timer(s)`)
}

console.log('\n=== 5. nothing depends on a fixed-interval poll any more ===')
{
  check('setInterval is gone from the page', !/setInterval\s*\(/.test(script), 'still present')
  check('the manual refresh resets the backoff', /function retryNow\(\)[\s\S]{0,120}consecutiveFailures = 0/.test(script), 'retryNow does not reset')
  check('the refresh button calls the resetting entry point', /onclick="retryNow\(\)"/.test(html), 'button still calls load()')
}

console.log(`\n${failures === 0 ? 'ok' : 'FAIL'} ${failures === 0 ? 'all dashboard UX checks passed' : `${failures} check(s) failed`}`)
process.exit(failures === 0 ? 0 : 1)
