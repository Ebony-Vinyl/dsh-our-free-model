import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const { chromium } = createRequire(import.meta.url)('D:/Cache/npm-global/node_modules/playwright')

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const output = path.join(root, '.verify', 'ui-perf')
const origin = 'http://127.0.0.1:18902'
const arguments_ = process.argv.slice(2)
let label = 'baseline'
if (arguments_.length) {
  if (arguments_.length !== 2 || arguments_[0] !== '--label' || !/^[a-z][a-z0-9-]{0,39}$/.test(arguments_[1])) {
    console.error('Usage: node scripts/ui-perf-audit.mjs [--label baseline|after|other-label]')
    process.exit(1)
  }
  label = arguments_[1]
}

const cases = [
  { id: 'desktop-light', viewport: { width: 1440, height: 900 }, theme: 'light' },
  { id: 'desktop-dark', viewport: { width: 1440, height: 900 }, theme: 'dark' },
  { id: 'mobile-light', viewport: { width: 390, height: 844 }, theme: 'light' },
  { id: 'mobile-dark', viewport: { width: 390, height: 844 }, theme: 'dark' },
]
const report = {
  label,
  createdAt: new Date().toISOString(),
  status: 'running',
  environment: { origin, browser: null, node: process.version, platform: process.platform },
  methodology: {
    fixture: 'Expected local preview with 1000 generated models. Record the actual catalog total and fail the fixture-size check below 1000.',
    navigation: 'Authenticated reload in a new page, HTTP cache disabled, one measured sample per viewport/theme. Bootstrap login is excluded.',
    isolation: 'Sequential pages in one persistent Chromium context; browser owns its private local profile. No cookie or credential export.',
    idle: '5000 ms on the overview after initial notices are dismissed and two animation frames have elapsed; includes normal application background work.',
    scrolling: '2000 ms rAF loop sets model-scroll.scrollTop over its full range. Frame intervals use rAF timestamps; no CPU/network throttling.',
    interactions: 'Trusted Playwright pointer/keyboard events. Browser capture listeners timestamp click or input, MutationObserver detects readiness, next rAF samples presentation. Automation dispatch time is excluded.',
    search: 'One fill with a fixed unmatched query; measure input event to model-result-count text mutation. Clear afterward.',
    dialog: 'Sidebar disclaimer click to visible open dialog with an enabled, unobscured button and focus inside. Then focus and press Enter to prove the button responds.',
    heap: 'performance.memory and CDP Runtime.getHeapUsage when available; no forced GC.',
    network: 'Only the exact local preview origin is allowed; all other browser HTTP/WebSocket destinations are blocked.',
    validation: 'Nonblank stage, root/body horizontal overflow <= 1px, and pageerror count. Console error messages are counted without exporting message text.',
    limits: [
      'One sample per case is a baseline, not a statistically stable benchmark or proof of improvement.',
      'rAF cadence measures main-thread scheduling, not compositor presentation or physical display frames.',
      'Mobile is a viewport configuration, not physical phone hardware.',
      'Chinese locale and normal motion are measured; English, reduced motion, DSH host, and desktop wrapper are outside this audit.',
      'Screenshots and numeric layout checks cannot prove every possible clipping or occlusion issue.',
    ],
  },
  cases: [],
  failures: [],
}

class AuditError extends Error {
  constructor(code) { super(code); this.code = code }
}
const round = value => Number.isFinite(value) ? Math.round(value * 100) / 100 : null
const sum = values => round(values.reduce((total, value) => total + value, 0))
const distribution = values => {
  const sorted = [...values].sort((a, b) => a - b)
  const percentile = p => sorted.length ? round(sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)]) : null
  return { count: values.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95), maxMs: sorted.length ? round(sorted.at(-1)) : null, over50Ms: values.filter(value => value > 50).length }
}

function instrumentation({ theme }) {
  try { localStorage.setItem('ofm-theme', theme); localStorage.setItem('ofm-lang', 'zh') } catch {}
  const samples = { longTasks: [], lcp: [], paints: [], interactions: {}, overviewReadyAt: null, support: PerformanceObserver.supportedEntryTypes }
  window.__ofmPerf = samples
  const overviewObserver = new MutationObserver(() => {
    if (!document.querySelector('[data-testid="overview-ready"]')) return
    samples.overviewReadyAt = performance.now()
    overviewObserver.disconnect()
  })
  overviewObserver.observe(document, { childList: true, subtree: true })
  const observe = (type, append) => {
    if (!samples.support.includes(type)) return
    new PerformanceObserver(list => { for (const entry of list.getEntries()) append(entry) }).observe({ type, buffered: true })
  }
  observe('longtask', entry => samples.longTasks.push({ startTime: entry.startTime, duration: entry.duration }))
  observe('largest-contentful-paint', entry => samples.lcp.push({ startTime: entry.startTime, renderTime: entry.renderTime, loadTime: entry.loadTime, size: entry.size }))
  observe('paint', entry => samples.paints.push({ name: entry.name, startTime: entry.startTime, duration: entry.duration }))
  const visible = element => {
    if (!element) return false
    const style = getComputedStyle(element), rect = element.getBoundingClientRect()
    return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0 && rect.width > 0 && rect.height > 0
  }
  const ready = action => {
    if (action.kind === 'models') return visible(document.querySelector('[data-testid="models-ready"]'))
    if (action.kind === 'search') {
      const result = document.querySelector('[data-testid="model-result-count"]')
      return result !== null && result.textContent !== action.before
    }
    const dialog = document.querySelector('dialog.ofm-disclaimer-dialog[open]')
    const button = dialog?.querySelector('button:not(:disabled)')
    if (!visible(dialog) || !visible(button) || !dialog.contains(document.activeElement)) return false
    const rect = button.getBoundingClientRect()
    return button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
  }
  window.__ofmArm = (kind, selector) => {
    const action = { kind, selector, before: document.querySelector('[data-testid="model-result-count"]')?.textContent, startedAt: null, readyAt: null, presentedAt: null, trusted: null }
    samples.interactions[kind] = action
    let frame = 0
    const finish = () => {
      if (action.startedAt === null || action.readyAt !== null || !ready(action)) return
      action.readyAt = performance.now()
      observer.disconnect()
      frame = requestAnimationFrame(() => { action.presentedAt = performance.now() })
    }
    const observer = new MutationObserver(finish)
    observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true })
    const type = kind === 'search' ? 'input' : 'click'
    const listener = event => {
      if (!(event.target instanceof Element) || !event.target.closest(selector)) return
      document.removeEventListener(type, listener, true)
      action.startedAt = performance.now()
      action.eventTimeStamp = event.timeStamp
      action.dispatchDelayMs = Math.max(0, action.startedAt - event.timeStamp)
      action.trusted = event.isTrusted
      finish()
      const poll = () => { finish(); if (action.readyAt === null) frame = requestAnimationFrame(poll) }
      if (action.readyAt === null) frame = requestAnimationFrame(poll)
    }
    document.addEventListener(type, listener, true)
    setTimeout(() => { observer.disconnect(); document.removeEventListener(type, listener, true); if (action.presentedAt === null) cancelAnimationFrame(frame) }, 15000)
  }
}

async function waitFrames(page, count = 2) {
  await page.evaluate(count_ => new Promise(resolve => {
    const step = () => { if (--count_ <= 0) resolve(); else requestAnimationFrame(step) }
    requestAnimationFrame(step)
  }), count)
}

async function dismissNotices(page) {
  const dismissed = []
  for (let pass = 0; pass < 6; pass++) {
    const dialog = page.locator('dialog[open]').last()
    if (!await dialog.count()) break
    const sponsor = dialog.locator('.ofm-sponsor-close')
    const disclaimer = dialog.locator('button.primary')
    if (await sponsor.count()) {
      await sponsor.click()
      dismissed.push('sponsor')
    } else if (await dialog.evaluate(node => node.classList.contains('ofm-disclaimer-dialog')) && await disclaimer.count()) {
      await disclaimer.click()
      dismissed.push('disclaimer')
    } else {
      throw new AuditError('UNRECOGNIZED_INITIAL_DIALOG')
    }
    await dialog.waitFor({ state: 'hidden', timeout: 10000 })
  }
  return dismissed
}

async function ensureSession(context) {
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  let stage = 'initial-navigation'
  const statuses = []
  page.on('response', response => {
    let pathname
    try { pathname = new URL(response.url()).pathname } catch { return }
    if (['/api/management/session', '/api/management/summary', '/api/management/stats'].includes(pathname)) statuses.push({ endpoint: pathname, status: response.status() })
  })
  try {
    const response = await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 15000 })
    if (!response?.ok()) throw new AuditError('PREVIEW_HTTP_UNAVAILABLE')
    stage = 'session-state'
    await page.waitForFunction(() => document.querySelector('[data-testid="overview-ready"], [data-testid="login-screen"]'))
    if (await page.locator('[data-testid="login-screen"]').count()) {
      let navigationUrl
      try { navigationUrl = (await fs.readFile(path.join(root, '.verify', 'ui-phase1-load-url.txt'), 'utf8')).trim() } catch { throw new AuditError('BOOTSTRAP_URL_FILE_UNAVAILABLE') }
      let valid = false
      try { const parsed = new URL(navigationUrl); valid = parsed.origin === origin && !parsed.username && !parsed.password && parsed.hash.startsWith('#login=') } catch {}
      if (!valid) throw new AuditError('BOOTSTRAP_URL_INVALID')
      stage = 'bootstrap-navigation'
      await page.goto('about:blank')
      await page.goto(navigationUrl, { waitUntil: 'domcontentloaded', timeout: 15000 })
      navigationUrl = undefined
      try { await page.locator('[data-testid="overview-ready"]').waitFor({ state: 'visible' }) } catch { throw new AuditError('BOOTSTRAP_LOGIN_FAILED_OR_EXPIRED') }
    }
    stage = 'initial-notices'
    await page.waitForTimeout(900)
    await dismissNotices(page)
  } catch (error) {
    report.initialization = { stage, statuses, browserErrorType: error.name, overviewVisible: await page.locator('[data-testid="overview-ready"]').isVisible().catch(() => false), loginVisible: await page.locator('[data-testid="login-screen"]').isVisible().catch(() => false), openDialogs: await page.locator('dialog[open]').count().catch(() => null) }
    if (error instanceof AuditError) throw error
    throw new AuditError('PREVIEW_UNAVAILABLE_OR_NOT_READY')
  } finally { await page.close() }
}

async function layoutSnapshot(page, stage) {
  return page.evaluate(stage_ => {
    const root_ = document.documentElement, body = document.body
    const marker = document.querySelector(`[data-testid="${stage_ === 'overview' ? 'overview-ready' : 'models-ready'}"]`)
    const rect = marker?.getBoundingClientRect()
    const visibleHeadings = marker ? [...marker.querySelectorAll('h1,h2')].filter(node => {
      const box = node.getBoundingClientRect(), style = getComputedStyle(node)
      return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && Number(style.opacity) > 0
    }).length : 0
    const overflowPx = Math.max(0, root_.scrollWidth - root_.clientWidth, body.scrollWidth - root_.clientWidth)
    const offenders = overflowPx > 1 ? [...document.querySelectorAll('body *')].filter(node => {
      const box = node.getBoundingClientRect(), style = getComputedStyle(node)
      return box.width > 0 && box.height > 0 && (box.right > root_.clientWidth + 1 || box.left < -1) && style.display !== 'none' && style.visibility !== 'hidden'
    }).slice(0, 12).map(node => ({ tag: node.tagName.toLowerCase(), className: typeof node.className === 'string' ? node.className.slice(0, 150) : '', left: Math.round(node.getBoundingClientRect().left), right: Math.round(node.getBoundingClientRect().right) })) : []
    return {
      stage: stage_, theme: root_.dataset.theme, locale: root_.lang,
      viewport: { width: innerWidth, height: innerHeight },
      domNodes: document.querySelectorAll('*').length,
      textCharacters: marker?.textContent?.trim().length ?? 0,
      visibleHeadings,
      nonblank: Boolean(rect && rect.width > 0 && rect.height > 0 && visibleHeadings > 0 && marker.textContent.trim().length > 40),
      horizontalOverflowPx: overflowPx, overflowElements: offenders,
      modelCount: document.querySelector('.model-table')?.getAttribute('aria-rowcount') ? Number(document.querySelector('.model-table').getAttribute('aria-rowcount')) - 1 : null,
      renderedModelRows: document.querySelectorAll('.model-table-row').length,
    }
  }, stage)
}

async function heapSnapshot(page, cdp) {
  const memory = await page.evaluate(() => performance.memory ? {
    usedJSHeapSize: performance.memory.usedJSHeapSize,
    totalJSHeapSize: performance.memory.totalJSHeapSize,
    jsHeapSizeLimit: performance.memory.jsHeapSizeLimit,
  } : null)
  let runtime = null
  try { runtime = await cdp.send('Runtime.getHeapUsage') } catch {}
  return { performanceMemory: memory, cdp: runtime }
}

async function interaction(page, kind, selector, action) {
  await page.evaluate(({ kind_, selector_ }) => window.__ofmArm(kind_, selector_), { kind_: kind, selector_: selector })
  await action()
  await page.waitForFunction(kind_ => window.__ofmPerf.interactions[kind_]?.presentedAt !== null, kind, { timeout: 15000 })
  return page.evaluate(kind_ => {
    const sample = window.__ofmPerf.interactions[kind_]
    return { ...sample, readyLatencyMs: sample.readyAt - sample.startedAt, presentationLatencyMs: sample.presentedAt - sample.startedAt }
  }, kind)
}

async function auditCase(context, configuration) {
  const sample = { ...configuration, status: 'running', stage: 'opening', screenshots: [], layouts: [], consoleErrors: [], pageErrors: [], blockedExternalRequests: 0 }
  report.cases.push(sample)
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  page.on('pageerror', error => sample.pageErrors.push({ name: error.name || 'Error' }))
  page.on('console', message => { if (message.type() === 'error') sample.consoleErrors.push({ type: 'error' }) })
  page.on('request', request => { try { if (new URL(request.url()).origin !== origin) sample.blockedExternalRequests++ } catch {} })
  const screenshot = async stage => {
    const filename = `${label}-${configuration.id}-${stage}.png`
    await page.screenshot({ path: path.join(output, filename), fullPage: false, animations: 'allow' })
    sample.screenshots.push(filename)
  }
  try {
    await page.setViewportSize(configuration.viewport)
    await page.emulateMedia({ colorScheme: configuration.theme, reducedMotion: 'no-preference' })
    await page.addInitScript(instrumentation, configuration)
    const cdp = await context.newCDPSession(page)
    await cdp.send('Network.enable')
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
    sample.stage = 'navigation'
    const response = await page.goto(origin, { waitUntil: 'load', timeout: 20000 })
    if (!response?.ok()) throw new AuditError('PREVIEW_HTTP_UNAVAILABLE')
    await page.locator('[data-testid="overview-ready"]').waitFor({ state: 'visible' })
    sample.overviewReadyMs = await page.evaluate(() => window.__ofmPerf.overviewReadyAt)
    await page.waitForTimeout(900)
    sample.dismissedNotices = await dismissNotices(page)
    await waitFrames(page)
    sample.stage = 'idle'
    sample.idle = await page.evaluate(() => new Promise(resolve => {
      const startTime = performance.now()
      setTimeout(() => {
        const endTime = performance.now()
        setTimeout(() => resolve({ startTime, endTime, durationMs: endTime - startTime, supported: window.__ofmPerf.support.includes('longtask'), samples: window.__ofmPerf.longTasks.filter(entry => entry.startTime >= startTime && entry.startTime < endTime) }), 0)
      }, 5000)
    }))
    sample.idle.count = sample.idle.samples.length
    sample.idle.totalDurationMs = sum(sample.idle.samples.map(entry => entry.duration))
    sample.navigation = await page.evaluate(() => {
      const entry = performance.getEntriesByType('navigation')[0]
      if (!entry) return null
      const fields = ['startTime', 'duration', 'fetchStart', 'domainLookupStart', 'domainLookupEnd', 'connectStart', 'connectEnd', 'secureConnectionStart', 'requestStart', 'responseStart', 'responseEnd', 'domInteractive', 'domContentLoadedEventStart', 'domContentLoadedEventEnd', 'domComplete', 'loadEventStart', 'loadEventEnd', 'transferSize', 'encodedBodySize', 'decodedBodySize', 'redirectCount']
      return Object.fromEntries(fields.map(key => [key, entry[key]]))
    })
    sample.paint = await page.evaluate(() => ({ supported: window.__ofmPerf.support, raw: window.__ofmPerf.paints, lcpSamples: window.__ofmPerf.lcp, fcpMs: window.__ofmPerf.paints.find(entry => entry.name === 'first-contentful-paint')?.startTime ?? null, lcpMs: window.__ofmPerf.lcp.at(-1)?.startTime ?? null }))
    sample.layouts.push(await layoutSnapshot(page, 'overview'))
    sample.heap = { overview: await heapSnapshot(page, cdp) }
    await screenshot('overview')

    sample.stage = 'models-navigation'
    const modelsSelector = '.console-nav-item'
    const modelsButton = page.locator(modelsSelector).filter({ hasText: /模型清单|Models/ }).first()
    await modelsButton.scrollIntoViewIfNeeded()
    sample.modelsInput = await interaction(page, 'models', modelsSelector, () => modelsButton.click())
    await page.locator('.model-scroll').waitFor({ state: 'visible' })
    await waitFrames(page)
    const initialCount = await page.locator('[data-testid="model-result-count"]').textContent()
    sample.initialResultCount = initialCount

    sample.stage = 'search'
    const searchSelector = '[data-testid="models-ready"] input[type="search"]'
    const search = page.locator(searchSelector)
    sample.searchInput = await interaction(page, 'search', searchSelector, () => search.fill('ofm-perf-unmatched-query-7f8c'))
    sample.searchInput.after = await page.locator('[data-testid="model-result-count"]').textContent()
    await search.fill('')
    await page.waitForFunction(before => document.querySelector('[data-testid="model-result-count"]')?.textContent === before, initialCount)
    const scroller = page.locator('.model-scroll')
    await scroller.scrollIntoViewIfNeeded()
    await scroller.focus()
    await waitFrames(page)

    sample.stage = 'scroll'
    sample.scroll = await page.evaluate(() => new Promise((resolve, reject) => {
      const element = document.querySelector('.model-scroll')
      const maximum = element.scrollHeight - element.clientHeight
      if (maximum <= 0) { reject(new Error('MODEL_LIST_NOT_SCROLLABLE')); return }
      element.scrollTop = 0
      const frameTimes = [], intervals = [], positions = []
      let start = null, previous = null
      const frame = now => {
        if (start === null) start = now
        if (previous !== null) intervals.push(now - previous)
        previous = now
        frameTimes.push(now)
        const elapsed = now - start
        element.scrollTop = Math.min(1, elapsed / 2000) * maximum
        positions.push(element.scrollTop)
        if (elapsed < 2000) requestAnimationFrame(frame)
        else resolve({ targetDurationMs: 2000, actualDurationMs: elapsed, maximumScrollTop: maximum, initialScrollTop: positions[0], finalScrollTop: element.scrollTop, frameTimes, intervalsMs: intervals, scrollTopSamples: positions })
      }
      requestAnimationFrame(frame)
    }))
    sample.scroll.summary = distribution(sample.scroll.intervalsMs)
    sample.layouts.push(await layoutSnapshot(page, 'models'))
    sample.heap.models = await heapSnapshot(page, cdp)
    await page.evaluate(() => { document.querySelector('.model-scroll').scrollTop = 0 })
    await waitFrames(page)
    await screenshot('models')

    sample.stage = 'disclaimer'
    const disclaimerButton = page.locator('.sidebar-disclaimer')
    if (!await disclaimerButton.isVisible()) throw new AuditError('DISCLAIMER_ENTRY_NOT_VISIBLE')
    await disclaimerButton.scrollIntoViewIfNeeded()
    sample.disclaimerInput = await interaction(page, 'dialog', '.sidebar-disclaimer', () => disclaimerButton.click())
    const dialog = page.locator('dialog.ofm-disclaimer-dialog[open]')
    const accept = dialog.locator('button').last()
    await accept.focus()
    sample.disclaimerInput.focusable = await accept.evaluate(node => document.activeElement === node)
    await screenshot('disclaimer')
    await accept.press('Enter')
    await dialog.waitFor({ state: 'hidden', timeout: 10000 })
    sample.disclaimerInput.activationSucceeded = true
    sample.longTasks = await page.evaluate(() => window.__ofmPerf.longTasks)
    sample.status = 'measured'
    sample.stage = 'complete'
  } catch (error) {
    sample.status = 'failed'
    sample.failure = { stage: sample.stage, errorType: error.name }
    sample.interactionDiagnostics = await page.evaluate(() => Object.fromEntries(Object.entries(window.__ofmPerf?.interactions ?? {}).map(([kind, value]) => [kind, { started: value.startedAt !== null, ready: value.readyAt !== null, presented: value.presentedAt !== null }]))).catch(() => ({}))
    const code = error instanceof AuditError ? error.code : 'BROWSER_STEP_FAILED'
    report.failures.push({ case: sample.id, stage: sample.stage, code })
    try { await screenshot('failure') } catch {}
  } finally {
    sample.checks = {
      measuredBothPages: sample.layouts.length === 2,
      nonblank: sample.layouts.length > 0 && sample.layouts.every(layout => layout.nonblank),
      noHorizontalOverflow: sample.layouts.length > 0 && sample.layouts.every(layout => layout.horizontalOverflowPx <= 1),
      requestedTheme: sample.layouts.length > 0 && sample.layouts.every(layout => layout.theme === configuration.theme),
      fixtureSize: (sample.layouts.find(layout => layout.stage === 'models')?.modelCount ?? 0) >= 1000,
      noPageErrors: sample.pageErrors.length === 0,
      searchChangedCount: Boolean(sample.searchInput && sample.searchInput.before !== sample.searchInput.after),
      trustedInputs: [sample.modelsInput, sample.searchInput, sample.disclaimerInput].every(item => item?.trusted === true),
      dialogInteractive: Boolean(sample.disclaimerInput?.focusable && sample.disclaimerInput?.activationSucceeded),
      scrolled: Boolean(sample.scroll && sample.scroll.finalScrollTop > sample.scroll.initialScrollTop),
    }
    if (sample.status === 'measured') {
      sample.status = Object.values(sample.checks).every(Boolean) ? 'passed' : 'failed'
      if (sample.status === 'failed') report.failures.push({ case: sample.id, stage: 'validation', code: 'PAGE_VALIDATION_FAILED', checks: Object.entries(sample.checks).filter(([, value]) => !value).map(([key]) => key) })
    }
    await page.close()
    console.log(`${sample.id}: ${sample.status}; FCP ${round(sample.paint?.fcpMs)} ms; LCP ${round(sample.paint?.lcpMs)} ms; scroll p95 ${sample.scroll?.summary.p95Ms ?? 'unavailable'} ms`)
  }
}

function markdown() {
  const lines = [
    `# OFM UI performance — ${label}`, '',
    `Created: ${report.createdAt}. Status: **${report.status}**. Chromium: ${report.environment.browser ?? 'unavailable'}.`, '',
    'Local fixture preview; one measured run per viewport/theme, Chinese locale and normal motion. Values are measured on this machine without throttling. Bootstrap authentication is outside navigation timing.', '',
    '| Case | FCP ms | LCP ms | Overview ready ms | DOM overview/models | Heap models MiB | Idle tasks / ms | Scroll p50 / p95 / max ms | >50ms | Models ready ms | Search count ms | Dialog interactive ms | Result |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | --- |',
  ]
  for (const item of report.cases) {
    const frames = item.scroll?.summary
    const heap = item.heap?.models?.cdp?.usedSize ?? item.heap?.models?.performanceMemory?.usedJSHeapSize
    lines.push(`| ${item.id} | ${round(item.paint?.fcpMs) ?? 'n/a'} | ${round(item.paint?.lcpMs) ?? 'n/a'} | ${round(item.overviewReadyMs) ?? 'n/a'} | ${item.layouts[0]?.domNodes ?? 'n/a'} / ${item.layouts[1]?.domNodes ?? 'n/a'} | ${round(heap / 1048576) ?? 'n/a'} | ${item.idle?.count ?? 'n/a'} / ${item.idle?.totalDurationMs ?? 'n/a'} | ${frames ? `${frames.p50Ms} / ${frames.p95Ms} / ${frames.maxMs}` : 'n/a'} | ${frames?.over50Ms ?? 'n/a'} | ${round(item.modelsInput?.readyLatencyMs) ?? 'n/a'} | ${round(item.searchInput?.readyLatencyMs) ?? 'n/a'} | ${round(item.disclaimerInput?.readyLatencyMs) ?? 'n/a'} | ${item.status} |`)
  }
  lines.push('', 'Interaction columns measure the captured trusted event to DOM readiness. JSON also contains dispatch delay, following-rAF presentation time, raw timestamps, all rAF samples, long tasks, navigation fields, heap snapshots, layout checks, and paint/LCP samples.', '')
  for (const item of report.cases) {
    lines.push(`## ${item.id}`, '', `Validation: ${JSON.stringify(item.checks ?? {})}. Page errors: ${item.pageErrors.length}; console errors: ${item.consoleErrors.length}; blocked non-preview requests: ${item.blockedExternalRequests}.`, '')
    if (item.initialResultCount) lines.push(`Catalog: ${item.initialResultCount}. Rendered model rows: ${item.layouts[1]?.renderedModelRows ?? 'n/a'}.`, '')
    for (const file of item.screenshots) lines.push(`- [${file}](${file})`)
    lines.push('')
  }
  lines.push('## Method and limits', '')
  for (const [key, value] of Object.entries(report.methodology)) {
    if (Array.isArray(value)) for (const limit of value) lines.push(`- ${limit}`)
    else lines.push(`- **${key}:** ${value}`)
  }
  lines.push('', 'Navigation, paint, and interaction times are milliseconds relative to each document’s performance time origin. No improvement claim or cross-version comparison is made.', '', '## Failures', '', report.failures.length ? '```json\n' + JSON.stringify(report.failures, null, 2) + '\n```' : 'None.', '', `Raw samples: [${label}.json](${label}.json).`, '')
  return lines.join('\n')
}

let context
try {
  await fs.mkdir(output, { recursive: true })
  context = await chromium.launchPersistentContext(path.join(output, 'browser-profile'), {
    headless: true,
    viewport: cases[0].viewport,
    locale: 'zh-CN',
    serviceWorkers: 'block',
    acceptDownloads: false,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run', '--no-default-browser-check', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  })
  report.environment.browser = context.browser()?.version() ?? 'Chromium'
  await context.route('**/*', route => {
    let allowed = false
    try { allowed = new URL(route.request().url()).origin === origin } catch {}
    return allowed ? route.continue() : route.abort('blockedbyclient')
  })
  await context.routeWebSocket('**/*', route => {
    let allowed = false
    try { const target = new URL(route.url()); allowed = target.protocol === 'ws:' && target.host === new URL(origin).host } catch {}
    if (allowed) route.connectToServer()
    else route.close()
  })
  for (const page of context.pages()) await page.close()
  await ensureSession(context)
  for (const configuration of cases) await auditCase(context, configuration)
  report.status = report.failures.length ? 'failed' : 'passed'
} catch (error) {
  report.status = 'failed'
  report.failures.push({ stage: 'initialization', code: error instanceof AuditError ? error.code : 'CHROMIUM_INITIALIZATION_FAILED' })
} finally {
  if (context) await context.close().catch(() => {})
  report.finishedAt = new Date().toISOString()
  report.summary = {
    measuredCases: report.cases.length,
    passedCases: report.cases.filter(item => item.status === 'passed').length,
    fcpMs: distribution(report.cases.map(item => item.paint?.fcpMs).filter(Number.isFinite)),
    modelsReadyMs: distribution(report.cases.map(item => item.modelsInput?.readyLatencyMs).filter(Number.isFinite)),
    searchReadyMs: distribution(report.cases.map(item => item.searchInput?.readyLatencyMs).filter(Number.isFinite)),
    disclaimerReadyMs: distribution(report.cases.map(item => item.disclaimerInput?.readyLatencyMs).filter(Number.isFinite)),
  }
  await fs.writeFile(path.join(output, `${label}.json`), JSON.stringify(report, null, 2) + '\n')
  await fs.writeFile(path.join(output, `${label}.md`), markdown())
  console.log(`Audit ${report.status}: ${report.summary.passedCases}/${report.summary.measuredCases}; report .verify/ui-perf/${label}.json`)
  for (const failure of report.failures) console.error(`${failure.case ?? 'audit'}: ${failure.stage}: ${failure.code}`)
  if (report.status !== 'passed') process.exitCode = 1
}
