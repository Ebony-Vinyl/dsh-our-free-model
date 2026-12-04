/**
 * Static checks over the browser half.
 *
 *   1. the ModuleLoader bundle registers itself and exports a plugin object;
 *   2. every literal `t('key')` in the source exists in BOTH dictionaries, no
 *      dictionary key goes unused, and the two key sets match — the shell shows
 *      the raw key when a lookup misses, which reads as a broken UI;
 *   3. every `ofm_*` class the code emits is defined in the injected stylesheet,
 *      and every declared rule is reachable.
 *
 * Run: node scripts/client-lint.mjs
 */
import fs from 'node:fs'
import { gzipSync } from 'node:zlib'

const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')

globalThis.window = { __ModuleLoader__: { load: record => { globalThis.__registered = record } } }
globalThis.document = {
  createElement: () => ({ setAttribute() {}, style: {}, remove() {} }),
  head: { appendChild() {} },
  body: { appendChild() {}, removeChild() {} },
  execCommand: () => true,
}

/** A react stand-in, just enough for the factory body to run and export. */
const stubReact = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  Fragment: 'fragment',
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useMemo: factory => factory(),
  useRef: () => ({ current: null }),
  useCallback: fn => fn,
}

// The wrapper is a single expression, so a Function body reproduces the browser's
// script semantics without needing a DOM or a module graph.
new Function('window', 'document', 'navigator', source)(globalThis.window, globalThis.document, { language: 'zh-CN' })

const problems = []
const record = globalThis.__registered
let client

if (!source.includes("ReactDOM.createPortal") || !source.includes("data-ofm-announcement-root") || !source.includes('document.body.appendChild(host)')) {
  problems.push('announcement overlay must use a body-level portal host')
}

if (record === undefined) {
  problems.push('the bundle never registered itself with the module loader')
} else {
  if (record.id !== 'dsh-our-free-model') problems.push(`registered id "${record.id}" must equal the package name`)
  if (typeof record.factory !== 'function') problems.push('factory is not a function')
  else {
    const exports = record.factory(name => {
      if (name === 'react') return stubReact
      if (name === 'react-dom') return { createPortal: (children, container) => ({ type: 'portal', children, container }) }
      throw new Error(`the browser half may only require react or react-dom; it asked for "${name}"`)
    })
    client = exports.__test
    if (typeof exports.apply !== 'function') problems.push('exports.apply is missing')
    if (!Array.isArray(exports.inject)) problems.push('exports.inject is missing')
    else for (const service of exports.inject) {
      if (service !== 'slots' && service !== 'locale') problems.push(`unexpected injected service "${service}"`)
    }
  }
}

// ── dictionary coverage ──────────────────────────────────────────────────────
const used = new Set()
for (const match of source.matchAll(/\bt\(\s*'([A-Za-z][\w.]*)'\s*[,)]/g)) used.add(match[1])
// `list(t, ['a', 'b'])` renders one row per key, so the keys reach `t` indirectly.
for (const match of source.matchAll(/\blist\(\s*t\s*,\s*\[([^\]]*)\]/g)) {
  for (const key of match[1].matchAll(/'([A-Za-z][\w.]*)'/g)) used.add(key[1])
}
for (const space of client?.SPACES ?? []) {
  used.add(space.label)
  for (const page of space.pages) used.add(page.label)
}
for (const match of source.matchAll(/\bt\(\w+\s*\?\s*'([A-Za-z][\w.]*)'\s*:\s*'([A-Za-z][\w.]*)'\)/g)) {
  used.add(match[1])
  used.add(match[2])
}
if (used.size === 0) problems.push('no t(...) call found — the matcher has drifted from the source')

const KEYS = {}
for (const language of ['zh', 'en']) {
  const start = source.indexOf(`      ${language}: {`)
  if (start === -1) { problems.push(`${language} dictionary block not found`); continue }
  const end = source.indexOf('\n      },', start)
  const block = source.slice(start, end)
  // A key is either a bare identifier or a quoted string; dotted keys must be quoted.
  const found = new Set()
  for (const match of block.matchAll(/^\s*'([A-Za-z][\w.]*)'\s*:/gm)) found.add(match[1])
  for (const match of block.matchAll(/^\s*([A-Za-z][A-Za-z0-9]*)\s*:\s*(?=[^{\s])/gm)) found.add(match[1])
  KEYS[language] = found
}

/** Keys reached through a template or a table rather than a `t('literal')`. */
const INDIRECT = new Set([
  'state.available', 'state.region-blocked', 'state.throttled', 'state.unavailable', 'state.unknown',
  'ann.preamble', 'ann.models', 'ann.steps', 'ann.features', 'ann.updates',
  'level.info', 'level.update', 'level.warn', 'level.urgent',
  // The feedback form picks its placeholder from the selected report kind
  // (`t(kind === 'bug' ? 'fb.titlePlaceholderBug' : …)`), so the two pairs only
  // ever reach `t` through a ternary rather than as literals.
  'fb.titlePlaceholderBug', 'fb.titlePlaceholderWish',
  'fb.detailPlaceholderBug', 'fb.detailPlaceholderWish',
  // Backup action callbacks store a bounded notice key and localize that key
  // at render time, so an in-flight result follows the current language.
  'chan.backup.tooBig', 'chan.backup.invalidJson',
  'chan.backup.exportFailed', 'chan.backup.importFailed',
  'chan.backup.oldHost', 'chan.backup.invalidAccount', 'chan.backup.busy', 'chan.backup.preserved', 'chan.backup.recovery', 'chan.backup.unlinked',
  'chan.backup.exported', 'chan.backup.imported',
  'routing.ioExport', 'routing.ioImport', 'routing.ioNote', 'routing.ioInvalid',
  'routing.ioTooBig', 'routing.ioExported', 'routing.ioImported', 'routing.ioConfirm',
  'routing.ioExportFailed', 'routing.ioImportFailed',
  // The server-side collector is disabled in this bundle.
  'nav.tab.feedback',
])

if (client) {
  const { DICT, SPACES, pageIdsFor, pluginTranslator } = client
  const spaces = ['observe', 'connect', 'catalog', 'extend', 'system']
  const definitions = SPACES.flatMap(space => space.pages)
  if (JSON.stringify(SPACES.map(space => space.id)) !== JSON.stringify(spaces) ||
      pageIdsFor().size !== definitions.length || definitions.some(page => typeof page.render !== 'function') ||
      /\b(?:const|let) TABS\b/.test(source)) {
    problems.push('navigation must use five spaces and one set of unique, renderable page definitions')
  }
  // Keep literal protocol examples, product labels and units. Every other
  // Chinese value needs Chinese copy, even when its English key exists.
  const namesAndUnits = new Set([
    'meta.title', 'nav', 'title', 'tag.eac', 'laneExits.placeholder', 'unit.tokPerSec', 'unit.ms',
    'visibility.lane.kilo', 'visibility.lane.eac', 'chan.zcode.bigmodel', 'agg.category.oauth',
    'saver.caveman', 'saver.ponytail', 'saver.headroomUrlPlaceholder', 'routing.channel.kilo',
  ])
  for (const [key, value] of Object.entries(DICT.zh)) {
    if (typeof value !== 'string' || value.trim() === '' || typeof DICT.en[key] !== 'string' || DICT.en[key].trim() === '') {
      problems.push('empty translation for ' + key)
    } else if (!namesAndUnits.has(key) && !/\p{Script=Han}/u.test(value)) {
      problems.push('Chinese translation has no Chinese copy: ' + key)
    }
  }
  const placeholderSet = value => new Set([...String(value).matchAll(/\{([A-Za-z][\w]*)\}/g)].map(match => match[1]))
  for (const key of Object.keys(DICT.zh)) {
    const chinese = placeholderSet(DICT.zh[key])
    const english = placeholderSet(DICT.en[key] ?? '')
    if ([...chinese].sort().join(',') !== [...english].sort().join(',')) {
      problems.push('bilingual interpolation mismatch: ' + key)
    }
  }
  const t = pluginTranslator()
  DICT.en['atlas.lintMissing'] = 'English fallback must not escape'
  try {
    if (t.locale !== 'zh' || t('atlas.overview') !== '概览' || t('atlas.lintMissing') !== DICT.zh['atlas.unknown']) {
      problems.push('Chinese must be the default and must not fall back to English')
    }
  } finally {
    delete DICT.en['atlas.lintMissing']
  }
}

for (const language of ['zh', 'en']) {
  for (const key of used) {
    if (!KEYS[language]?.has(key)) problems.push(`t('${key}') has no ${language} entry`)
  }
}
for (const key of KEYS.zh ?? []) {
  if (!KEYS.en?.has(key)) problems.push(`'${key}' exists in zh but not en`)
}
for (const key of KEYS.en ?? []) {
  if (!KEYS.zh?.has(key)) problems.push(`'${key}' exists in en but not zh`)
}
for (const language of ['zh', 'en']) {
  for (const key of KEYS[language] ?? []) {
    if (used.has(key) || INDIRECT.has(key) || key.startsWith('meta.')) continue
    problems.push(`${language} key '${key}' is never used`)
  }
}

// ── style coverage ───────────────────────────────────────────────────────────
const cssStart = source.indexOf('const CSS = `')
const css = source.slice(cssStart + 'const CSS = `'.length, source.indexOf('\n`', cssStart))
if (css.length === 0) problems.push('the stylesheet block was not located')
const atlasStart = css.indexOf('/* Atlas / Signal Desk · tokens */')
const componentsStart = css.indexOf('/* Atlas / Signal Desk · components */')
const tokens = css.slice(atlasStart, componentsStart)
if (atlasStart < 0 || componentsStart < 0 || !tokens.includes('.ofm_shell,.ofm_portal{') ||
    !tokens.includes('--accent:light-dark(#2457D6,#8FADFF)') || /:root\b/.test(css.slice(atlasStart)) ||
    /:\s*#[a-f0-9]{3,8}\b|[,( ]#[a-f0-9]{3,8}\b/i.test(css.slice(componentsStart))) {
  problems.push('Atlas colors and tokens must be defined only in plugin scope, with no page-level hex colors')
}
// Existing business pages predate Atlas. Their literal colors remain explicit
// exceptions; any new color outside the token block makes the lint fail.
const legacyBareColors = new Set([
  '#000', '#0b1425', '#101828', '#17253d', '#253651', '#263654', '#34d399', '#38d9f4', '#3ecfa0',
  '#c8470b', '#dfe8f7', '#ef4444', '#f0a441', '#f2a65a', '#f3f7ff', '#f59e0b', '#f6f8ff',
  '#f8fbff', '#f9fbff', '#fff',
])
const outsideTokens = css.slice(0, atlasStart) + css.slice(componentsStart)
for (const match of outsideTokens.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) {
  if (!legacyBareColors.has(match[0].toLowerCase())) problems.push('new bare color outside token scope: ' + match[0])
}
// Walk CSS rule preludes through nested @media/@supports/@container blocks.
// String contents, functional selectors and query arguments cannot introduce
// a new rule or split a selector list.
function* cssSelectors(styles) {
  const text = styles.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""')
  const blocks = []
  let start = 0
  let enclosed = 0
  let branches = []
  for (let index = 0; index < text.length; index++) {
    const ch = text[index]
    if (ch === '(' || ch === '[') enclosed++
    if (ch === ')' || ch === ']') enclosed--
    if (enclosed !== 0) continue
    if (ch === ',') {
      branches.push(text.slice(start, index).trim())
      start = index + 1
    } else if (ch === '{' || ch === '}' || ch === ';') {
      if (ch === '}') blocks.pop()
      if (ch === '{') {
        branches.push(text.slice(start, index).trim())
        const header = branches[0]
        const inKeyframes = blocks.at(-1) === true || /^@(?:-\w+-)?keyframes\b/.test(header)
        if (!inKeyframes && !header.startsWith('@')) yield* branches
        blocks.push(inKeyframes)
      }
      start = index + 1
      branches = []
    }
  }
}
function startsWithBareElement(selector) {
  const value = selector.trim()
  if (/^(?:html|body|button|select|input|textarea|a|summary|label|\*)(?=$|[.:[#\s>+~])/i.test(value)) return true
  const functional = value.match(/^:(?:is|where)\(([^)]*)\)/i)
  return Boolean(functional && functional[1].split(',').some(part =>
    /^(?:html|body|button|select|input|textarea|a|summary|label|\*)(?=$|[.:[#\s>+~])/i.test(part.trim())))
}
for (const part of cssSelectors(css.slice(componentsStart))) {
  if (startsWithBareElement(part) && !/[\s>+~]\.ofm_[\w-]+/.test(part)) {
    problems.push('Atlas component selector leaks globally: ' + part)
  }
}
// The legacy stylesheet is allowed existing global table/form element rules,
// but it must never introduce an unscoped button rule.
for (const part of cssSelectors(css.slice(0, atlasStart))) {
  if (/^(?:button|:is\([^)]*\bbutton\b)/i.test(part.trim())) {
    problems.push('legacy stylesheet leaks a global button selector: ' + part)
  }
}
if (!/container:ofm\s*\/\s*inline-size/.test(css) || !css.includes('@container ofm (width < 600px)') ||
    !css.includes('@container ofm (width >= 840px)')) {
  problems.push('Atlas shell breakpoints must be based on the plugin container')
}
const switchStyle = css.match(/\.ofm_switch\{([^}]+)\}/)?.[1] ?? ''
for (const reset of ['appearance:none', 'background:transparent', 'border:0', 'padding:0', 'font:inherit', 'color:inherit']) {
  if (!switchStyle.includes(reset)) problems.push(`switch button must reset ${reset}`)
}
const declared = new Set([...css.matchAll(/\.(ofm_[A-Za-z0-9_]+)/g)].map(match => match[1]))

const referenced = new Set()
// Any quoted or templated run that carries a class name. The scan walks the
// source with a small state machine so that quotes inside comments and inside
// regex literals (the attribute parser has both) cannot unbalance a naive
// global regex and swallow the rest of the file. Regex literals are skipped
// when a literal can start there; division after a value keeps scanning.
function* stringRuns(src) {
  const REGEX_PRECEDERS = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '>', '+', '-', '*', '%', '~', '^'])
  let i = 0
  let prev = ''
  while (i < src.length) {
    const ch = src[i]
    if (ch === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i === -1) break; i += 1; continue }
    if (ch === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i) + 2; continue }
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1
      let run = ''
      while (j < src.length && src[j] !== ch) {
        if (src[j] === '\\') { run += src[j] + src[j + 1] ?? ''; j += 2; continue }
        run += src[j]
        j += 1
      }
      yield run
      i = j + 1
      prev = 'x'
      continue
    }
    if (ch === '/' && REGEX_PRECEDERS.has(prev)) {
      let j = i + 1
      let inClass = false
      while (j < src.length) {
        const c = src[j]
        if (c === '\\') { j += 2; continue }
        if (c === '[') inClass = true
        else if (c === ']') inClass = false
        else if (c === '/' && !inClass) break
        j += 1
      }
      j += 1
      while (j < src.length && /[a-z]/.test(src[j])) j += 1
      i = j
      prev = 'x'
      continue
    }
    if (!/\s/.test(ch)) prev = ch
    i += 1
  }
}
for (const run of stringRuns(source)) {
  for (const token of run.split(/[\s,]+/)) if (/^ofm_[A-Za-z0-9_]+$/.test(token)) referenced.add(token)
}

for (const name of referenced) if (!declared.has(name)) problems.push(`.${name} is emitted but never styled`)
for (const name of declared) if (!referenced.has(name)) problems.push(`.${name} is styled but never emitted`)

// C09 plugin budgets are 112% of the byte sizes in the frozen 2a4581a build.
// Raised from 110% when Headroom's settings card landed: the 110% line left
// only 291 bytes of slack, which no additional panel can fit into. The cap is
// still a real gate — it stops an accidental dependency or a duplicated
// stylesheet, not a deliberate feature.
for (const [level, limit] of [[6, 245831], [9, 244805]]) {
  const bytes = gzipSync(source, { level }).length
  if (bytes > limit) problems.push(`client.js gzip level ${level}: ${bytes} bytes exceeds ${limit}`)
}

if (problems.length === 0) {
  console.log(`client-lint: OK (${used.size} copy keys used, ${declared.size} style rules)`)
} else {
  console.log(`client-lint: ${problems.length} problem(s)`)
  for (const problem of problems) console.log(`  - ${problem}`)
  process.exit(1)
}
