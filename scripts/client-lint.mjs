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
import vm from 'node:vm'
import ts from 'typescript'
import { checkClientBuild, clientLocation } from './build-client.mjs'

const client = checkClientBuild()
const source = client.bytes.toString('utf8')
const location = offset => clientLocation(client, Buffer.byteLength(source.slice(0, offset)))
try {
  new vm.Script(source, { filename: 'client.js' })
} catch (error) {
  const line = Number(error.stack?.match(/^client\.js:(\d+)/)?.[1])
  const offset = line > 0 ? source.split('\n').slice(0, line - 1).join('\n').length + (line > 1 ? 1 : 0) : 0
  throw new SyntaxError(`${location(offset)}: ${error.message}`, { cause: error })
}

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
    if (typeof exports.apply !== 'function') problems.push('exports.apply is missing')
    if (!Array.isArray(exports.inject)) problems.push('exports.inject is missing')
    else for (const service of exports.inject) {
      if (service !== 'slots' && service !== 'locale') problems.push(`unexpected injected service "${service}"`)
    }
  }
}

// ── dictionary coverage ──────────────────────────────────────────────────────
const used = new Set()
for (const match of source.matchAll(/\bt\(\s*'([A-Za-z][\w.-]*)'\s*[,)]/g)) used.add(match[1])
// `list(t, ['a', 'b'])` renders one row per key, so the keys reach `t` indirectly.
for (const match of source.matchAll(/\blist\(\s*t\s*,\s*\[([^\]]*)\]/g)) {
  for (const key of match[1].matchAll(/'([A-Za-z][\w.-]*)'/g)) used.add(key[1])
}
if (used.size === 0) problems.push('no t(...) call found — the matcher has drifted from the source')

const KEYS = {}
const copy = client.parts.find(part => part.name === 'client/src/10-copy.js')
const copySource = ts.createSourceFile(copy.name, copy.bytes.toString('utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
const dictionary = copySource.statements.flatMap(statement => ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [])
  .find(declaration => ts.isIdentifier(declaration.name) && declaration.name.text === 'DICT')?.initializer
for (const language of ['zh', 'en', 'ru']) {
  const block = dictionary && ts.isObjectLiteralExpression(dictionary)
    ? dictionary.properties.find(property => ts.isPropertyAssignment(property) && property.name.text === language)?.initializer : undefined
  if (!block || !ts.isObjectLiteralExpression(block)) { problems.push(`${language} dictionary block not found`); continue }
  const found = new Map()
  for (const property of block.properties) {
    const position = copySource.getLineAndCharacterOfPosition(property.getStart(copySource))
    const keyLocation = `${copy.name}:${position.line + 1}:${position.character + 1}`
    if (!ts.isPropertyAssignment(property) || !(ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name) || ts.isNumericLiteral(property.name))) {
      problems.push(`${keyLocation}: ${language} dictionary keys must be static properties`)
      continue
    }
    const key = property.name.text
    if (found.has(key)) problems.push(`${keyLocation}: ${language} duplicate key '${key}' (first defined at ${found.get(key)})`)
    else found.set(key, keyLocation)
  }
  KEYS[language] = new Set(found.keys())
}

/** Keys reached through a template or a table rather than a `t('literal')`. */
const INDIRECT = new Set([
  'state.available', 'state.region-blocked', 'state.throttled', 'state.unavailable', 'state.unknown',
  'ann.preamble', 'ann.models', 'ann.steps', 'ann.features', 'ann.updates',
  'level.info', 'level.update', 'level.warn', 'level.urgent',
  // Update transports are picked from a fixed enum in the upgrade panel.
  'upgrade.source.auto', 'upgrade.source.official', 'upgrade.source.github',
  'upgrade.source.mirror', 'upgrade.source.npm',
  // The feedback form picks its placeholder from the selected report kind
  // (`t(kind === 'bug' ? 'fb.titlePlaceholderBug' : …)`), so the two pairs only
  // ever reach `t` through a ternary rather than as literals.
  'fb.titlePlaceholderBug', 'fb.titlePlaceholderWish',
  'fb.detailPlaceholderBug', 'fb.detailPlaceholderWish',
  // Backup action callbacks store a bounded notice key and localize that key
  // at render time, so an in-flight result follows the current language.
  'chan.backup.tooBig', 'chan.backup.invalidJson',
  'chan.backup.exportFailed', 'chan.backup.importFailed',
  'chan.backup.exported', 'chan.backup.imported',
  'routing.ioExport', 'routing.ioImport', 'routing.ioNote', 'routing.ioInvalid',
  'routing.ioTooBig', 'routing.ioExported', 'routing.ioImported', 'routing.ioConfirm',
  'routing.ioExportFailed', 'routing.ioImportFailed',
  // The provider directory translates the result of discoveryAccessStatus.
  'mdl.discovery.checking', 'mdl.discovery.verified', 'mdl.discovery.loginRequired',
  'mdl.discovery.needStar', 'mdl.discovery.noLane', 'mdl.discovery.unreachable', 'mdl.discovery.unverified',
  // Market connectivity and sort options are interpolated from fixed enums.
  'plugins.market.cachedTitle', 'plugins.market.connectedTitle',
  'plugins.market.unconfiguredTitle', 'plugins.market.unknownTitle',
  'plugins.sort.likes', 'plugins.sort.downloads', 'plugins.sort.weekDownloads', 'plugins.sort.weekUses',
  // The leaderboard's periods and nickname rules are table-driven. Notices,
  // failures and login phases are fixed enums of src/leaderboard-session.js.
  'lb.period.today', 'lb.period.yesterday', 'lb.period.week', 'lb.period.month', 'lb.period.all',
  'lb.account.nicknameShort', 'lb.account.nicknameLong', 'lb.account.nicknameFormat', 'lb.account.nicknameReserved',
  'lb.notice.signedIn', 'lb.notice.expired', 'lb.notice.loggedOut', 'lb.notice.logoutUnconfirmed', 'lb.notice.deleted', 'lb.notice.sessionChanged',
  'lb.notice.contributeOn', 'lb.notice.contributeOff', 'lb.notice.publicOn', 'lb.notice.publicOff', 'lb.notice.nicknameSaved',
  'lb.error.timeout', 'lb.error.unavailable', 'lb.error.rateLimited', 'lb.error.conflict', 'lb.error.forbidden',
  'lb.error.unauthorized', 'lb.error.notFound', 'lb.error.invalid', 'lb.error.host', 'lb.error.unknown',
  'lb.auth.expired', 'lb.auth.expiredHint', 'lb.auth.denied', 'lb.auth.deniedHint', 'lb.auth.failed', 'lb.auth.lost', 'lb.auth.lostHint',
])

for (const language of ['zh', 'en', 'ru']) {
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
for (const key of KEYS.zh ?? []) {
  if (!KEYS.ru?.has(key)) problems.push(`'${key}' exists in zh but not ru`)
}
for (const key of KEYS.ru ?? []) {
  if (!KEYS.zh?.has(key)) problems.push(`'${key}' exists in ru but not zh`)
}
for (const language of ['zh', 'en', 'ru']) {
  for (const key of KEYS[language] ?? []) {
    if (used.has(key) || INDIRECT.has(key) || key.startsWith('meta.')) continue
    problems.push(`${language} key '${key}' is never used`)
  }
}

// ── style coverage ───────────────────────────────────────────────────────────
const cssStart = source.indexOf('const CSS = `')
const css = source.slice(cssStart + 'const CSS = `'.length, source.indexOf('\n`', cssStart))
if (css.length === 0) problems.push('the stylesheet block was not located')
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

if (problems.length === 0) {
  console.log(`client-lint: OK (${used.size} copy keys used, ${declared.size} style rules, ${client.parts.length} source fragments)`)
} else {
  console.log(`client-lint: ${problems.length} problem(s)`)
  for (const problem of problems) {
    const token = problem.match(/t\('([^']+)'\)/)?.[1] ?? problem.match(/'([^']+)'/)?.[1] ?? problem.match(/\.(ofm_\w+)/)?.[1]
    const offset = token && !problem.startsWith('client/') ? source.indexOf(token) : -1
    console.log(`  - ${problem}${offset < 0 ? '' : ` (${location(offset)})`}`)
  }
  process.exit(1)
}
