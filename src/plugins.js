/**
 * The plugin kernel: manifest, scans, built-in descriptors, the page bridge
 * and the bundled marketplace shelf — one module, on purpose.
 *
 * The release manifest must stay inside the legacy upgrader's 80-file budget,
 * so everything the kernel needs ships in this single file. The sections are
 * ordered: manifest, static scans, built-in data and descriptors, the bundled
 * registry snapshot, and the page bridge.
 *
 * @module src/plugins.js
 */

import fs from 'node:fs'
import { parseLegacyManifest } from '../packages/plugin-sdk/src/legacy.mjs'
import { classifyManifest, toLegacyViewV3 } from '../packages/plugin-sdk/src/index.mjs'

export {
  PLUGIN_API_VERSION, PLUGIN_KINDS, PAGE_ICONS, PLUGIN_CAPABILITIES,
  safePluginPath, satisfiesApiVersion,
} from '../packages/plugin-sdk/src/legacy.mjs'

/** API 3 is described by the shared SDK; execution stays pending until F02 advertises it. */
export function parsePluginManifest(raw, options = {}) {
  const format = classifyManifest(raw)
  if (format.kind === 'native') return toLegacyViewV3(raw, options)
  if (format.kind === 'unsupported') throw new Error('manifest schemaVersion must be 1, 2 or 3')
  return parseLegacyManifest(raw, options)
}

/** Backwards-compatible name for the v1 entry point. */
export const parseExtensionManifest = parsePluginManifest

export function manifestHasChannel(manifest) {
  return Array.isArray(manifest?.kinds) ? manifest.kinds.includes('channel') : manifest?.type === 'channel'
}

export function manifestHasEnhancement(manifest) {
  return Array.isArray(manifest?.kinds) ? manifest.kinds.includes('enhancement') : manifest?.type === 'enhancement'
}

export function manifestHasPage(manifest) {
  return Array.isArray(manifest?.pages) && manifest.pages.length > 0
}

const MAX_SOURCE_BYTES = 256 * 1024
const MAX_PAGE_BYTES = 2 * 1024 * 1024

/** APIs a code plugin must never name. */
const BANNED_SOURCE_PATTERNS = [
  /\brequire\s*\(/,
  /\bprocess\b/,
  /\bglobalThis\b/,
  /\bglobal\s*\./,
  /\bFunction\s*\(/,
  /\beval\s*\(/,
  /\bWebAssembly\b/,
  /\bimportScripts\b/,
  /\bchild_process\b/,
  /\bworker_threads\b/,
  /\bnode\s*:\s*(?:fs|path|os|net|tls|dns|http|https|child_process|worker_threads|module|vm|inspector)\b/,
  /\bimport\s*\(/,
]

/** APIs a page plugin must never name: the bridge is its only way out. */
const BANNED_PAGE_SCRIPT_PATTERNS = [
  /\brequire\s*\(/,
  /\bprocess\b/,
  /\bglobalThis\b/,
  /\bFunction\s*\(/,
  /\beval\s*\(/,
  /\bWebAssembly\b/,
  /\bimportScripts\b/,
  /\bimport\s*\(/,
  /\bfetch\s*\(/,
  /\bXMLHttpRequest\b/,
  /\bWebSocket\b/,
  /\bEventSource\b/,
  /\bsendBeacon\b/,
  /\blocalStorage\b/,
  /\bsessionStorage\b/,
  /\bdocument\s*\.\s*cookie\b/,
  /\bwindow\s*\.\s*open\b/,
  /\bparent\s*\.\s*document\b/,
  /\btop\s*\.\s*(?:location|document|window)\b/,
  /\bjavascript\s*:/i,
]

/**
 * Static scan of one code plugin's source, before it ever executes.
 */
export function scanExtensionSource(source, { manifest } = {}) {
  const violations = []
  const text = String(source ?? '')
  if (text.length > MAX_SOURCE_BYTES) violations.push(`source is ${text.length} bytes; the limit is ${MAX_SOURCE_BYTES}`)
  if (text.trim() === '') violations.push('source is empty')
  const withoutStringsAndComments = stripStringsAndComments(text)
  // Only the specifier needs the original text. Locate its quotes in code so
  // examples in comments and strings do not become dependencies.
  for (const match of withoutStringsAndComments.matchAll(/\bimport\b[^'";().]*(['"]) *\1/g)) {
    const end = match.index + match[0].length - 1
    const start = match.index + match[0].indexOf(match[1]) + 1
    const specifier = text.slice(start, end)
    if (specifier !== 'ofm:sdk') violations.push(`import of "${specifier}" — only "ofm:sdk" is available`)
  }
  for (const pattern of BANNED_SOURCE_PATTERNS) {
    if (pattern.test(withoutStringsAndComments)) violations.push(`source names a forbidden API: ${pattern}`)
  }
  const lines = text.split('\n')
  const longLines = lines.filter(line => line.length > 500).length
  if (longLines > 2) violations.push(`${longLines} lines exceed 500 characters — bundles and minified output are not reviewable`)
  if (manifest !== undefined && manifest !== null && typeof manifest === 'object') {
    // The manifest is already validated; keeping the parameter documents the
    // contract and leaves room for per-manifest rules without a signature change.
  }
  return { ok: violations.length === 0, violations }
}

/**
 * One page asset. HTML, JS and CSS get their own scans; images, fonts and JSON
 * are display/data only and pass as long as the path was declared.
 */
export function scanPageAsset({ path, text } = {}) {
  const source = String(text ?? '')
  const name = String(path ?? '').toLowerCase()
  if (source.length > MAX_PAGE_BYTES) return { ok: false, violations: [`${path} is ${source.length} bytes; the limit is ${MAX_PAGE_BYTES}`] }
  if (name.endsWith('.html')) return scanPageHtml(source)
  if (name.endsWith('.js') || name.endsWith('.mjs')) return scanPageScript(source)
  if (name.endsWith('.css')) return scanPageStyle(source)
  return { ok: true, violations: [] }
}

/**
 * Parse the attribute list of one opening tag. Attribute names end at
 * whitespace, `/`, `=` or `>`; quoted values may contain `>`; unquoted values
 * end at whitespace or `>`. A boolean attribute (no `=`) gets a null value.
 */
function htmlAttributes(source) {
  const attrs = []
  const text = String(source ?? '')
  let i = 0
  while (i < text.length) {
    while (i < text.length && /[\s/]/.test(text[i])) i += 1
    if (i >= text.length) break
    const start = i
    while (i < text.length && !/[\s/>=]/.test(text[i])) i += 1
    const name = text.slice(start, i).toLowerCase()
    if (name === '') { i += 1; continue }
    while (i < text.length && /\s/.test(text[i])) i += 1
    if (text[i] !== '=') { attrs.push([name, null]); continue }
    i += 1
    while (i < text.length && /\s/.test(text[i])) i += 1
    const quote = text[i]
    if (quote === '"' || quote === "'") {
      const end = text.indexOf(quote, i + 1)
      if (end === -1) { attrs.push([name, text.slice(i + 1)]); i = text.length }
      else { attrs.push([name, text.slice(i + 1, end)]); i = end + 1 }
    } else {
      const valueStart = i
      while (i < text.length && !/[\s>]/.test(text[i])) i += 1
      attrs.push([name, text.slice(valueStart, i)])
    }
  }
  return attrs
}

const HTML_OPEN_TAG = /<([a-z][a-z0-9:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi
const HTML_SCRIPT_PAIR = /<script\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/script\s*>/gi
const HTML_SCRIPT_OPEN = /<script\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi

export function scanPageHtml(source) {
  const violations = []
  const text = String(source ?? '')
  if (text.trim() === '') violations.push('page HTML is empty')
  const lower = text.toLowerCase()

  // Inline scripts are refused: every script is a declared file with a digest,
  // and the host injects the one bridge script itself.
  const pairedOpenings = new Set()
  for (const match of text.matchAll(HTML_SCRIPT_PAIR)) {
    pairedOpenings.add(match.index)
    const attrs = htmlAttributes(match[1])
    const src = attrs.find(([name, value]) => name === 'src' && value !== null)?.[1]
    if (src === undefined) violations.push('inline <script> is not allowed; put the code in a declared .js file')
    else if (src !== '' && !isRelativeAsset(src)) violations.push(`script src "${src}" must be a relative package path`)
  }
  for (const match of text.matchAll(HTML_SCRIPT_OPEN)) {
    if (pairedOpenings.has(match.index)) continue
    const attrs = htmlAttributes(match[1])
    if (!attrs.some(([name, value]) => name === 'src' && value !== null)) {
      violations.push('unterminated or inline <script> is not allowed')
    }
  }
  for (const tag of ['iframe', 'object', 'embed', 'form', 'base']) {
    if (new RegExp(`<\\s*${tag}\\b`, 'i').test(text)) violations.push(`<${tag}> is not allowed in a page plugin`)
  }
  if (/<meta[^>]+http-equiv\s*=\s*["']?refresh/i.test(text)) violations.push('meta refresh is not allowed')
  let inlineHandler = /\son[a-z]+\s*=/i.test(text)
  if (!inlineHandler) {
    for (const match of text.matchAll(HTML_OPEN_TAG)) {
      if (htmlAttributes(match[2]).some(([name, value]) => value !== null && /^on[a-z]/.test(name))) {
        inlineHandler = true
        break
      }
    }
  }
  if (inlineHandler) violations.push('inline event handlers are not allowed')
  const refs = [...text.matchAll(/\b(?:src|href|poster|data)\s*=\s*["']([^"']*)["']/gi)]
  for (const [, value] of refs) {
    if (value === '' || value.startsWith('#') || value.startsWith('data:') || value.startsWith('blob:')) continue
    if (!isRelativeAsset(value)) violations.push(`asset reference "${value}" must be a relative package path`)
  }
  if (/javascript\s*:/i.test(lower)) violations.push('javascript: URLs are not allowed')
  if (/@import\b/i.test(text)) violations.push('@import is not allowed in page HTML')
  return { ok: violations.length === 0, violations }
}

export function scanPageScript(source) {
  const violations = []
  const text = String(source ?? '')
  if (text.trim() === '') violations.push('page script is empty')
  const visible = stripStringsAndComments(text)
  for (const pattern of BANNED_PAGE_SCRIPT_PATTERNS) {
    if (pattern.test(visible)) violations.push(`page script names a forbidden API: ${pattern}`)
  }
  const longLines = text.split('\n').filter(line => line.length > 500).length
  if (longLines > 2) violations.push(`${longLines} lines exceed 500 characters — bundles and minified output are not reviewable`)
  return { ok: violations.length === 0, violations }
}

export function scanPageStyle(source) {
  const violations = []
  const text = String(source ?? '')
  if (text.trim() === '') violations.push('page style is empty')
  if (/@import\b/i.test(text)) violations.push('@import is not allowed in page CSS')
  if (/\bexpression\s*\(/i.test(text)) violations.push('CSS expression() is not allowed')
  for (const match of text.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/gi)) {
    const value = match[1].trim()
    if (value === '' || value.startsWith('data:') || value.startsWith('#')) continue
    if (!isRelativeAsset(value)) violations.push(`CSS url("${value}") must be a relative package path or data: URL`)
  }
  return { ok: violations.length === 0, violations }
}

function isRelativeAsset(value) {
  const text = String(value ?? '').trim()
  if (text === '') return true
  if (text.startsWith('//') || text.startsWith('/') || text.includes('\\')) return false
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return false
  if (text.split('/').some(part => part === '..')) return false
  return true
}

/** Keywords after which `/` opens a regular-expression literal, not a division. */
const REGEX_PREFIX_KEYWORDS = new Set([
  'await', 'case', 'delete', 'do', 'else', 'in', 'instanceof', 'new', 'of',
  'return', 'throw', 'typeof', 'void', 'yield',
])

/** Punctuation after which `/` opens a regular-expression literal. `}` and a
 *  closing `)`/`]` are excluded: division legally follows a value there. */
const REGEX_PREFIX_PUNCTUATION = '(,=:[!&|?;+-*%~^<>{'

/** Would a `/` directly after this code context start a regex literal? */
function startsRegexAfter(significant, previousSignificant, word) {
  if (significant === '') return true
  // `a++ / b` is a division: the doubled operator is postfix, not binary.
  if (significant === '+' || significant === '-') return previousSignificant !== significant
  if (REGEX_PREFIX_PUNCTUATION.includes(significant)) return true
  if (/[A-Za-z0-9_$]/.test(significant)) return REGEX_PREFIX_KEYWORDS.has(word)
  return false
}

/**
 * The index of the `/` closing the regular-expression literal opened at `start`,
 * or -1 when this slash does not open one. Escapes and character classes are
 * respected; a regex literal cannot span a raw line break.
 */
function regexEnd(source, start) {
  let index = start + 1
  let inClass = false
  while (index < source.length) {
    const char = source[index]
    if (char === '\\') { index += 2; continue }
    if (char === '\n' || char === '\r') return -1
    if (inClass) { if (char === ']') inClass = false }
    else if (char === '[') inClass = true
    else if (char === '/') return index
    index += 1
  }
  return -1
}

/** Keep the original offsets and quotes while blanking comments and string bodies. */
export function stripStringsAndComments(source) {
  let out = ''
  let index = 0
  let templateText = false
  // Last non-whitespace code character, the identifier it ends (for keyword
  // checks such as `return /re/`), and the character before it (postfix `++`).
  let significant = ''
  let previousSignificant = ''
  let word = ''
  // A template can nest inside an expression. Keep each expression's brace
  // depth separately so the walk stays iterative and preserves offsets.
  const expressions = []
  while (index < source.length) {
    const char = source[index]
    const next = source[index + 1]
    if (templateText) {
      if (char === '$' && next === '{') {
        templateText = false
        expressions.push(1)
        out += '  '
        index += 2
        significant = '('
        previousSignificant = ''
        word = ''
      } else if (char === '\\') {
        out += '  '
        index += 2
      } else {
        if (char === '`') {
          templateText = false
          significant = '`'
          previousSignificant = ''
          word = ''
        }
        out += ' '
        index += 1
      }
      continue
    }
    if (char === '/' && next === '/') {
      const start = index
      while (index < source.length && !/[\r\n\u2028\u2029]/.test(source[index])) index += 1
      out += ' '.repeat(index - start)
      continue
    }
    if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2)
      const after = end === -1 ? source.length : end + 2
      out += ' '.repeat(after - index)
      index = after
      continue
    }
    // A regex literal is not code. Leaving it visible both flags ordinary
    // regexes that spell an API name and lets a quote inside one (`/'/`) pair
    // with a later quote and hide the code between them.
    if (char === '/' && startsRegexAfter(significant, previousSignificant, word)) {
      const end = regexEnd(source, index)
      if (end !== -1) {
        out += ' '.repeat(end + 1 - index)
        index = end + 1
        significant = ')'
        previousSignificant = ''
        word = ''
        continue
      }
    }
    if (char === '"' || char === "'") {
      const end = stringEnd(source, index, char)
      if (end !== -1) {
        out += char + ' '.repeat(end - index - 1) + char
        index = end + 1
        significant = char
        previousSignificant = ''
        word = ''
        continue
      }
    }
    if (char === '`') {
      templateText = true
      significant = '`'
      previousSignificant = ''
      word = ''
      out += ' '
      index += 1
      continue
    }
    if (expressions.length > 0) {
      const current = expressions.length - 1
      if (char === '{') expressions[current] += 1
      if (char === '}') expressions[current] -= 1
      if (expressions[current] === 0) {
        expressions.pop()
        templateText = true
        significant = '`'
        previousSignificant = ''
        word = ''
        out += ' '
        index += 1
        continue
      }
    }
    if (!/\s/.test(char)) {
      previousSignificant = significant
      significant = char
      word = /[A-Za-z0-9_$]/.test(char) ? word + char : ''
    }
    out += char
    index += 1
  }
  // An incomplete template cannot establish which characters are literal.
  return templateText || expressions.length > 0 ? source : out
}

/**
 * The index of the quote closing the string opened at `start`, or -1 when this
 * quote does not open one. A single- or double-quoted literal cannot span a raw
 * newline, so a lone quote is a character inside something else — a regular
 * expression such as `/['"]/` when the scanner could not classify it as one.
 */
function stringEnd(source, start, quote) {
  let index = start + 1
  while (index < source.length) {
    const char = source[index]
    if (char === '\\') { index += 2; continue }
    if (char === quote) return index
    if (char === '\n') return -1
    index += 1
  }
  return -1
}

export const CHANNEL_PACK_CHANNELS = [
  { id: 'lobsterai', providerId: 'llm-lobsterai', name: 'LobsterAI' },
  { id: 'qoder', providerId: 'llm-qoder', name: 'Qoder' },
  { id: 'qodercn', providerId: 'llm-qodercn', name: 'Qoder CN' },
  { id: 'trae', providerId: 'llm-trae', name: 'TRAE' },
  { id: 'cline', providerId: 'llm-cline', name: 'Cline' },
  { id: 'loomy', providerId: 'llm-loomy', name: 'Loomy' },
  { id: 'raccoon', providerId: 'llm-raccoon', name: 'Raccoon' },
  { id: 'minimax', providerId: 'llm-minimax', name: 'MiniMax' },
  { id: 'minimaxintl', providerId: 'llm-minimaxintl', name: 'MiniMax International' },
  { id: 'zcode', providerId: 'llm-zcode', name: 'ZCode' },
  { id: 'gemini', providerId: 'llm-gemini', name: 'Gemini' },
]

export const CHANNEL_PACK_DISABLED = [
  { id: 'opencode', providerId: 'opencode', name: 'OpenCode', reason: 'disabled in this build' },
]

export const WORKBENCH_CLIENTS = [
  { id: 'codex', name: 'Codex CLI', kind: 'cli', command: 'codex' },
  { id: 'claude', name: 'Claude Code', kind: 'cli', command: 'claude' },
  { id: 'gemini', name: 'Gemini CLI', kind: 'cli', command: 'gemini' },
  { id: 'codex-desktop', name: 'Codex Desktop', kind: 'desktop', command: 'Codex' },
]

export const LIBRARY_FORMATS = {
  codex: { context: 'AGENTS.md', skills: 'skills', codex: true },
  'codex-desktop': { context: 'AGENTS.md', skills: 'skills', codex: true },
  claude: { context: 'CLAUDE.md', skills: 'skills', agents: 'agents', config: '.claude.json' },
  gemini: { context: '.gemini/GEMINI.md', skills: '.gemini/skills', agents: '.gemini/agents', config: '.gemini/settings.json' },
}



/** A compact projection of the aggregate provider registry: the plugin center
 *  does not need every model row, only the provider identity and size. */
let cached = null

export function providerContributions() {
  if (cached !== null) return cached
  try {
    const rows = JSON.parse(fs.readFileSync(new URL('./providers/registry.json', import.meta.url), 'utf8'))
    cached = (Array.isArray(rows) ? rows : []).map(row => ({
      id: String(row.id ?? ''),
      name: typeof row.name === 'string' ? row.name : String(row.id ?? ''),
      baseUrl: typeof row.baseUrl === 'string' ? row.baseUrl : '',
      format: typeof row.format === 'string' ? row.format : '',
      category: typeof row.category === 'string' ? row.category : '',
      modelCount: Array.isArray(row.models) ? row.models.length : 0,
    })).filter(row => row.id !== '')
  } catch {
    cached = []
  }
  return cached
}



export function builtinDescriptors() {
  const providers = providerContributions()
  return [
    {
      manifest: {
        id: 'core-channel-pack',
        name: '内置账号渠道',
        description: '随应用发布的十个账号渠道：登录、账号池、每日额度与本地网关。',
        icon: 'network',
        provides: ['channels'],
      },
      contributions: {
        channels: CHANNEL_PACK_CHANNELS,
        disabled: CHANNEL_PACK_DISABLED,
      },
    },
    {
      manifest: {
        id: 'core-aggregate-providers',
        name: '聚合渠道目录',
        description: '用户自带 API Key 的提供商目录与连线格式。',
        icon: 'boxes',
        provides: ['providers'],
      },
      contributions: { providers },
    },
    {
      manifest: {
        id: 'core-workbench-clients',
        name: '客户端启动器',
        description: '识别本机的 CLI 与桌面客户端，并为每次启动写入独立配置。',
        icon: 'terminal',
        provides: ['clients'],
      },
      contributions: { clients: WORKBENCH_CLIENTS },
    },
    {
      manifest: {
        id: 'core-library-formats',
        name: '资源库格式',
        description: '把资源库条目物化为各客户端的上下文、技能与 MCP 配置。',
        icon: 'book',
        provides: ['formats'],
      },
      contributions: {
        formats: Object.entries(LIBRARY_FORMATS).map(([id, format]) => ({ id, ...format })),
      },
    },
    {
      manifest: {
        id: 'core-model-workspace',
        name: '模型工作台（magpie）',
        description: '内置的本地模型工作台页面与模型目录同步（引擎为 magpie）。',
        icon: 'panels',
        provides: ['ui'],
      },
      contributions: {},
    },
  ]
}


/** The marketplace snapshot shipped with the build; see readBundledRegistry. */
export const REGISTRY_FALLBACK = {
  "schemaVersion": 1,
  "generatedAt": "2026-11-07T16:13:59.442Z",
  "plugins": [
    {
      "schemaVersion": 1,
      "id": "ai-studio",
      "version": "1.0.0",
      "type": "channel",
      "name": "Google AI Studio",
      "main": {
        "url": "https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/ai-studio/main.mjs",
        "size": 998,
        "sha256": "cbd7f2aa01474c6d0699951ea82586bcbb4e7a853c5422697c7cd743008d5299"
      },
      "description": "通过本机 OFM 社区桥使用 Google AI Studio 的本人账号。浏览器、PoW 和非标准流转换由独立启动的上游插件执行；本扩展不启动程序或读取浏览器凭据。",
      "author": "OFM Extensions maintainers",
      "license": "MIT",
      "homepage": "https://github.com/BUKOWSKIREAL/magpie-gemini-web",
      "repository": "https://github.com/Ebony-Vinyl/ofm-extensions",
      "icon": "",
      "minHost": "2.8.1",
      "permissions": {
        "network": [
          "http://127.0.0.1:19281"
        ],
        "secrets": [
          "bridgeToken"
        ],
        "storage": false
      },
      "config": [],
      "summary": "通过本机 OFM 社区桥使用 Google AI Studio 的本人账号。浏览器、PoW 和非标准流转换由独立启动的上游插件执行；本扩展不启动程序或读取浏览器凭据。",
      "tags": [
        "channel",
        "community"
      ],
      "publishedAt": "2026-11-07T00:00:00.000Z",
      "changelog": [
        "1.0.0 — 社区扩展适配"
      ]
    },
    {
      "schemaVersion": 1,
      "id": "amd-cloud",
      "version": "1.0.0",
      "type": "channel",
      "name": "AMD Radeon Cloud",
      "main": {
        "url": "https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/amd-cloud/main.mjs",
        "size": 3105,
        "sha256": "a7aae72e6bf9a721bfc1e317e54569a0f2006f9f363ecb400c29e581bdea3fe4"
      },
      "description": "使用自己的 AMD Radeon Cloud API Key，动态读取可聊天模型，通过标准 Chat Completions 请求生成。额度与账号审核遵循 AMD 服务规则。",
      "author": "OFM Extensions maintainers",
      "license": "MIT",
      "homepage": "https://github.com/aqiu817/magpie-amd-cloud",
      "repository": "https://github.com/Ebony-Vinyl/ofm-extensions",
      "icon": "",
      "minHost": "2.8.1",
      "permissions": {
        "network": [
          "https://developer.amd.com.cn"
        ],
        "secrets": [
          "apiKey"
        ],
        "storage": false
      },
      "config": [],
      "summary": "AMD Radeon Cloud 模型渠道：自己的 API Key、实时模型目录，过滤音频、OCR 和路由决策条目。",
      "tags": [
        "amd",
        "api-key",
        "channel",
        "chat"
      ],
      "publishedAt": "2026-11-07T00:00:00.000Z",
      "changelog": [
        "1.0.0 — AMD 模型发现与 Chat Completions 渠道"
      ]
    },
    {
      "schemaVersion": 1,
      "id": "anthropic-compatible",
      "version": "1.0.0",
      "type": "channel",
      "name": "Anthropic-Compatible",
      "main": {
        "url": "https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/anthropic-compatible/main.mjs",
        "size": 2309,
        "sha256": "138a77b64a4b5b64cfb38b3acbe1004cdab7b855ac66176791d51313ef35c3ad"
      },
      "description": "Point the harness at any Anthropic-compatible /v1/messages server — Anthropic itself, a gateway, or a loopback proxy. Speaks the messages wire.",
      "author": "OFM Extensions maintainers",
      "license": "MIT",
      "homepage": "https://github.com/Ebony-Vinyl/ofm-extensions",
      "repository": "https://github.com/Ebony-Vinyl/ofm-extensions",
      "icon": "",
      "minHost": "2.8.1",
      "permissions": {
        "network": [
          "https://api.anthropic.com",
          "http://127.0.0.1:8080",
          "http://127.0.0.1:8000",
          "http://localhost:8080"
        ],
        "secrets": [
          "apiKey"
        ],
        "storage": false
      },
      "cover": {
        "url": "https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/anthropic-compatible/cover.svg",
        "size": 838,
        "sha256": "7f3943f8aab12d08798c95db2d5a5b49c81e8d79340dc8e66e6e99167542227a"
      },
      "models": [
        {
          "id": "claude-sonnet-4-5",
          "name": "Claude Sonnet 4.5",
          "contextWindow": 200000,
          "maxOutput": 64000,
          "vision": true,
          "reasoning": true,
          "wire": "messages"
        },
        {
          "id": "claude-opus-4-1",
          "name": "Claude Opus 4.1",
          "contextWindow": 200000,
          "maxOutput": 32000,
          "vision": true,
          "reasoning": true,
          "wire": "messages"
        },
        {
          "id": "claude-haiku-4-5",
          "name": "Claude Haiku 4.5",
          "contextWindow": 200000,
          "maxOutput": 64000,
          "vision": true,
          "reasoning": false,
          "wire": "messages"
        }
      ],
      "config": [
        {
          "key": "baseUrl",
          "type": "text",
          "label": "Base URL",
          "description": "The server root — /v1/messages is appended, e.g. https://api.anthropic.com. Its origin must be one this package's permissions declare.",
          "default": "https://api.anthropic.com"
        }
      ],
      "summary": "Turns any Anthropic-compatible /v1/messages server into an OFM channel: base URL plus API key, speaking the messages wire.",
      "tags": [
        "anthropic",
        "claude",
        "messages",
        "self-hosted"
      ],
      "publishedAt": "2026-11-07T00:00:00.000Z",
      "changelog": [
        "1.0.0 — initial release: Anthropic-compatible /v1/messages channel with a canonical Claude model shelf"
      ]
    },
    {
      "schemaVersion": 1,
      "id": "context-compression",
      "version": "1.0.0",
      "type": "enhancement",
      "name": "上下文压缩",
      "main": {
        "url": "https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/context-compression/main.mjs",
        "size": 692,
        "sha256": "537d004fe3ef8ac15527bff83d47d0da05071fa88b65e0f7c09608bde79dbe5b"
      },
      "description": "通过本机社区桥调用 compress-core 压缩管线；默认保护系统提示和最近一轮，关闭原文采集、LLM 压缩及无检索存储的折叠策略。",
      "author": "OFM Extensions maintainers",
      "license": "MIT",
      "homepage": "https://github.com/manjughosa/magpie-compress-core",
      "repository": "https://github.com/Ebony-Vinyl/ofm-extensions",
      "icon": "",
      "minHost": "2.8.1",
      "permissions": {
        "network": [
          "http://127.0.0.1:19281"
        ],
        "secrets": [
          "bridgeToken"
        ],
        "storage": false
      },
      "hooks": [
        "onRequest"
      ],
      "config": [],
      "summary": "通过本机社区桥调用 compress-core 压缩管线；默认保护系统提示和最近一轮，关闭原文采集、LLM 压缩及无检索存储的折叠策略。",
      "tags": [
        "community",
        "enhancement"
      ],
      "publishedAt": "2026-11-07T00:00:00.000Z",
      "changelog": [
        "1.0.0 — 社区扩展适配"
      ]
    },
    {
      "schemaVersion": 1,
      "id": "context-folding",
      "version": "1.0.0",
      "type": "enhancement",
      "name": "可恢复上下文折叠",
      "main": {
        "url": "https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/context-folding/main.mjs",
        "size": 978,
        "sha256": "b584ecf54683189c5a4b592b01b32c8dfd562382ef479340661da37b142c818b"
      },
      "description": "仅折叠助手显式标记且已归档回读的长片段，延迟一个不同请求周期生效；通过社区桥 CLI 按项目和会话恢复原文。",
      "author": "OFM Extensions maintainers",
      "license": "MIT",
      "homepage": "https://github.com/LIghtJUNction/magpie-context-folding",
      "repository": "https://github.com/Ebony-Vinyl/ofm-extensions",
      "icon": "",
      "minHost": "2.8.1",
      "permissions": {
        "network": [
          "http://127.0.0.1:19281"
        ],
        "secrets": [
          "bridgeToken"
        ],
        "storage": false
      },
      "hooks": [
        "onRequest"
      ],
      "config": [
        {
          "key": "project",
          "type": "text",
          "label": "项目代号",
          "description": "社区桥 projects 中明确授权的项目代号；不允许由请求指定任意文件路径。",
          "default": ""
        }
      ],
      "summary": "仅折叠助手显式标记且已归档回读的长片段，延迟一个不同请求周期生效；通过社区桥 CLI 按项目和会话恢复原文。",
      "tags": [
        "community",
        "enhancement"
      ],
      "publishedAt": "2026-11-07T00:00:00.000Z",
      "changelog": [
        "1.0.0 — 社区扩展适配"
      ]
    },
    {
      "schemaVersion": 1,
      "id": "deepai-code",
      "version": "1.0.0",
      "type": "channel",
      "name": "DeepAI Code",
      "main": {
        "url": "https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/deepai-code/main.mjs",
        "size": 2920,
        "sha256": "bb6bfb744d8cdfaf8825c26a76f482d3c14e3d6a3bb9e5c348f0ceabc6788be3"
      },
      "description": "直连 DeepAI Code，使用本人的 API Key 与实际设备指纹，动态区分 Chat/Responses 模型；遵循平台免费及付费额度。",
      "author": "OFM Extensions maintainers",
      "license": "MIT",
      "homepage": "https://github.com/aqiu817/magpie-deepaicode",
      "repository": "https://github.com/Ebony-Vinyl/ofm-extensions",
      "icon": "",
      "minHost": "2.8.1",
      "permissions": {
        "network": [
          "https://api.deepai.org"
        ],
        "secrets": [
          "apiKey",
          "machineFingerprint"
        ],
        "storage": false
      },
      "config": [],
      "summary": "直连 DeepAI Code，使用本人的 API Key 与实际设备指纹，动态区分 Chat/Responses 模型；遵循平台免费及付费额度。",
      "tags": [
        "channel",
        "community"
      ],
      "publishedAt": "2026-11-07T00:00:00.000Z",
      "changelog": [
        "1.0.0 — 社区扩展适配"
      ]
    },
    {
      "schemaVersion": 1,
      "id": "deepseek-web",
      "version": "1.0.0",
      "type": "channel",
      "name": "DeepSeek Web",
      "main": {
        "url": "https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/deepseek-web/main.mjs",
        "size": 1001,
        "sha256": "1dede47fc2933386e6a0088210900b527cf0853eedc22a80264a5dd29235f724"
      },
      "description": "通过本机 OFM 社区桥使用 DeepSeek Web 的本人账号。浏览器、PoW 和非标准流转换由独立启动的上游插件执行；本扩展不启动程序或读取浏览器凭据。",
      "author": "OFM Extensions maintainers",
      "license": "MIT",
      "homepage": "https://github.com/volcanicll/magpie-deepseek-web-auth",
      "repository": "https://github.com/Ebony-Vinyl/ofm-extensions",
      "icon": "",
      "minHost": "2.8.1",
      "permissions": {
        "network": [
          "http://127.0.0.1:19281"
        ],
        "secrets": [
          "bridgeToken"
        ],
        "storage": false
      },
      "config": [],
      "summary": "通过本机 OFM 社区桥使用 DeepSeek Web 的本人账号。浏览器、PoW 和非标准流转换由独立启动的上游插件执行；本扩展不启动程序或读取浏览器凭据。",
      "tags": [
        "channel",
        "community"
      ],
      "publishedAt": "2026-11-07T00:00:00.000Z",
      "changelog": [
        "1.0.0 — 社区扩展适配"
      ]
    },
    {
      "schemaVersion": 1,
      "id": "gemini-web",
      "version": "1.0.0",
      "type": "channel",
      "name": "Gemini Web",
      "main": {
        "url": "https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/gemini-web/main.mjs",
        "size": 999,
        "sha256": "72c48c974d16a816ac24c117d07aeb8f2d2c13f0d4c01aa49aa6276196078989"
      },
      "description": "通过本机 OFM 社区桥使用 Gemini Web 的本人账号。浏览器、PoW 和非标准流转换由独立启动的上游插件执行；本扩展不启动程序或读取浏览器凭据。",
      "author": "OFM Extensions maintainers",
      "license": "MIT",
      "homepage": "https://github.com/BUKOWSKIREAL/magpie-gemini-web",
      "repository": "https://github.com/Ebony-Vinyl/ofm-extensions",
      "icon": "",
      "minHost": "2.8.1",
      "permissions": {
        "network": [
          "http://127.0.0.1:19281"
        ],
        "secrets": [
          "bridgeToken"
        ],
        "storage": false
      },
      "config": [],
      "summary": "通过本机 OFM 社区桥使用 Gemini Web 的本人账号。浏览器、PoW 和非标准流转换由独立启动的上游插件执行；本扩展不启动程序或读取浏览器凭据。",
      "tags": [
        "channel",
        "community"
      ],
      "publishedAt": "2026-11-07T00:00:00.000Z",
      "changelog": [
        "1.0.0 — 社区扩展适配"
      ]
    },
    {
      "schemaVersion": 1,
      "id": "history-recall",
      "version": "1.0.0",
      "type": "enhancement",
      "name": "本机历史召回",
      "main": {
        "url": "https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/history-recall/main.mjs",
        "size": 981,
        "sha256": "e9965efa2e311283710023a35158c28eaa4bef0476b5bb38ba0e1d88a10a4454"
      },
      "description": "通过本机社区桥调用 deja-vu，按已授权项目检索本机会话；仅把召回内容作为不可信参考附到本轮用户消息。",
      "author": "OFM Extensions maintainers",
      "license": "MIT",
      "homepage": "https://github.com/vshulcz/deja-vu",
      "repository": "https://github.com/Ebony-Vinyl/ofm-extensions",
      "icon": "",
      "minHost": "2.8.1",
      "permissions": {
        "network": [
          "http://127.0.0.1:19281"
        ],
        "secrets": [
          "bridgeToken"
        ],
        "storage": false
      },
      "hooks": [
        "onRequest"
      ],
      "config": [
        {
          "key": "project",
          "type": "text",
          "label": "项目代号",
          "description": "社区桥 projects 中明确授权的项目代号；不允许由请求指定任意文件路径。",
          "default": ""
        }
      ],
      "summary": "通过本机社区桥调用 deja-vu，按已授权项目检索本机会话；仅把召回内容作为不可信参考附到本轮用户消息。",
      "tags": [
        "community",
        "enhancement"
      ],
      "publishedAt": "2026-11-07T00:00:00.000Z",
      "changelog": [
        "1.0.0 — 社区扩展适配"
      ]
    },
    {
      "schemaVersion": 1,
      "id": "kilo-free",
      "version": "1.0.0",
      "type": "channel",
      "name": "Kilo Free",
      "main": {
        "url": "https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/kilo-free/main.mjs",
        "size": 4390,
        "sha256": "954d775191d3407092eeb842e0023c4a8da7295e0efca95c232a06447bdbad13"
      },
      "description": "The Kilo gateway's free tier as a keyless channel. Takes the built-in Kilo lane over; no API key required.",
      "author": "OFM Extensions maintainers",
      "license": "MIT",
      "homepage": "https://github.com/Ebony-Vinyl/ofm-extensions",
      "repository": "https://github.com/Ebony-Vinyl/ofm-extensions",
      "icon": "",
      "minHost": "2.8.1",
      "permissions": {
        "network": [
          "https://ai-gateway.kilo.ai",
          "https://api.kilo.ai"
        ],
        "secrets": [],
        "storage": false
      },
      "replaces": "kilo",
      "cover": {
        "url": "https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/kilo-free/cover.svg",
        "size": 838,
        "sha256": "917288a7a7edf17fab751fe57bb3aee63178dd498c5506e68fdc97b8f5c62181"
      },
      "models": [
        {
          "id": "kilo-auto/free",
          "name": "Kilo Auto",
          "contextWindow": 256000,
          "maxOutput": 32768,
          "vision": false,
          "reasoning": false,
          "wire": "chat"
        },
        {
          "id": "nvidia/nemotron-3.5-super-vl:free",
          "name": "Nemotron 3.5 Super VL",
          "contextWindow": 262144,
          "maxOutput": 32768,
          "vision": true,
          "reasoning": false,
          "wire": "chat"
        },
        {
          "id": "reflection/beam-free",
          "name": "Beam",
          "contextWindow": 131072,
          "maxOutput": 16384,
          "vision": false,
          "reasoning": true,
          "wire": "chat"
        },
        {
          "id": "stealth/glyph-cluster",
          "name": "Glyph Cluster",
          "contextWindow": 200000,
          "maxOutput": 32768,
          "vision": false,
          "reasoning": true,
          "wire": "chat"
        },
        {
          "id": "stealth/crouton-alpha",
          "name": "Crouton Alpha",
          "contextWindow": 200000,
          "maxOutput": 32768,
          "vision": false,
          "reasoning": false,
          "wire": "chat"
        },
        {
          "id": "dots-studio/dots-3-note-preview:free",
          "name": "Dots 3 Note Preview",
          "contextWindow": 131072,
          "maxOutput": 16384,
          "vision": false,
          "reasoning": false,
          "wire": "chat"
        },
        {
          "id": "nvidia/nemotron-3.5-lightning:free",
          "name": "Nemotron 3.5 Lightning",
          "contextWindow": 262144,
          "maxOutput": 16384,
          "vision": false,
          "reasoning": false,
          "wire": "chat"
        },
        {
          "id": "cohere/north-mini-code:free",
          "name": "North Mini Code",
          "contextWindow": 256000,
          "maxOutput": 32768,
          "vision": false,
          "reasoning": false,
          "wire": "chat"
        },
        {
          "id": "nvidia/nemotron-3-ultra-550b-a55b:free",
          "name": "Nemotron 3 Ultra 550B",
          "contextWindow": 262144,
          "maxOutput": 32768,
          "vision": false,
          "reasoning": true,
          "wire": "chat"
        },
        {
          "id": "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
          "name": "Nemotron 3 Nano Omni 30B",
          "contextWindow": 262144,
          "maxOutput": 32768,
          "vision": true,
          "reasoning": true,
          "wire": "chat"
        },
        {
          "id": "openrouter/free",
          "name": "OpenRouter Free",
          "contextWindow": 131072,
          "maxOutput": 16384,
          "vision": false,
          "reasoning": false,
          "wire": "chat"
        }
      ],
      "config": [],
      "summary": "The Kilo gateway's free model tier as a keyless channel — takes the built-in Kilo lane over with no API key required.",
      "tags": [
        "free",
        "gateway",
        "kilo",
        "no-key"
      ],
      "publishedAt": "2026-11-07T00:00:00.000Z",
      "changelog": [
        "1.0.0 — initial release: keyless Kilo gateway free tier, takes over the built-in kilo lane"
      ]
    },
    {
      "schemaVersion": 1,
      "id": "model-filter",
      "version": "1.0.0",
      "type": "enhancement",
      "name": "Model Filter",
      "main": {
        "url": "https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/model-filter/main.mjs",
        "size": 1577,
        "sha256": "530ae8873b73252599e7e7e76082917aa239f5f1af644d921d7d38820e264479"
      },
      "description": "Hides catalog models whose id or name contains one of your comma-separated substrings. Reserved for the lane's model listing; request bodies pass through.",
      "author": "OFM Extensions maintainers",
      "license": "MIT",
      "homepage": "https://github.com/Ebony-Vinyl/ofm-extensions",
      "repository": "https://github.com/Ebony-Vinyl/ofm-extensions",
      "icon": "",
      "minHost": "2.8.1",
      "permissions": {
        "network": [],
        "secrets": [],
        "storage": false
      },
      "cover": {
        "url": "https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/model-filter/cover.svg",
        "size": 838,
        "sha256": "eda4a836f67fb8ce4e38e01fba4965df14455328c491b3002a7184555ad2b118"
      },
      "hooks": [
        "onRequest",
        "onModels"
      ],
      "config": [
        {
          "key": "hide",
          "type": "text",
          "label": "Hide models matching",
          "description": "Comma-separated substrings, matched case-insensitively against each model's id and name. Empty shows everything.",
          "default": ""
        }
      ],
      "summary": "Filters catalog rows whose id or name contains one of your comma-separated substrings; outgoing bodies pass through untouched.",
      "tags": [
        "catalog",
        "filter",
        "models"
      ],
      "publishedAt": "2026-11-07T00:00:00.000Z",
      "changelog": [
        "1.0.0 — initial release: catalog filtering by comma-separated substrings"
      ]
    },
    {
      "schemaVersion": 1,
      "id": "muse-web",
      "version": "1.0.0",
      "type": "channel",
      "name": "Muse Web",
      "main": {
        "url": "https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/muse-web/main.mjs",
        "size": 997,
        "sha256": "96c5b87cd79794dfe8b3bc274af39bb9b144eb87064471a0a8af448ee1a97309"
      },
      "description": "通过本机 OFM 社区桥使用 Muse Web 的本人账号。浏览器、PoW 和非标准流转换由独立启动的上游插件执行；本扩展不启动程序或读取浏览器凭据。",
      "author": "OFM Extensions maintainers",
      "license": "MIT",
      "homepage": "https://github.com/JohnWangggg/magpie-muse-web",
      "repository": "https://github.com/Ebony-Vinyl/ofm-extensions",
      "icon": "",
      "minHost": "2.8.1",
      "permissions": {
        "network": [
          "http://127.0.0.1:19281"
        ],
        "secrets": [
          "bridgeToken"
        ],
        "storage": false
      },
      "config": [],
      "summary": "通过本机 OFM 社区桥使用 Muse Web 的本人账号。浏览器、PoW 和非标准流转换由独立启动的上游插件执行；本扩展不启动程序或读取浏览器凭据。",
      "tags": [
        "channel",
        "community"
      ],
      "publishedAt": "2026-11-07T00:00:00.000Z",
      "changelog": [
        "1.0.0 — 社区扩展适配"
      ]
    },
    {
      "schemaVersion": 1,
      "id": "openai-compatible",
      "version": "1.0.0",
      "type": "channel",
      "name": "OpenAI-Compatible",
      "main": {
        "url": "https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/openai-compatible/main.mjs",
        "size": 2374,
        "sha256": "b194b9ef5c44903db5d4aa1a5739101673ad882bc3a12cfc4b10aac70da7d233"
      },
      "description": "Point the harness at any OpenAI-compatible /chat/completions server — OpenAI itself, Ollama, LM Studio, llama.cpp, vLLM, or a loopback proxy.",
      "author": "OFM Extensions maintainers",
      "license": "MIT",
      "homepage": "https://github.com/Ebony-Vinyl/ofm-extensions",
      "repository": "https://github.com/Ebony-Vinyl/ofm-extensions",
      "icon": "",
      "minHost": "2.8.1",
      "permissions": {
        "network": [
          "https://api.openai.com",
          "http://127.0.0.1:11434",
          "http://127.0.0.1:1234",
          "http://127.0.0.1:8080",
          "http://127.0.0.1:8000",
          "http://[::1]:11434"
        ],
        "secrets": [
          "apiKey"
        ],
        "storage": false
      },
      "cover": {
        "url": "https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/openai-compatible/cover.svg",
        "size": 838,
        "sha256": "3aefa41e87f9f946956ac3a0173f3d76f4171bb499f1ff23a4391d2603c9c6d2"
      },
      "models": [
        {
          "id": "gpt-4o",
          "name": "GPT-4o",
          "contextWindow": 128000,
          "maxOutput": 16384,
          "vision": true,
          "reasoning": false,
          "wire": "chat"
        },
        {
          "id": "gpt-4o-mini",
          "name": "GPT-4o mini",
          "contextWindow": 128000,
          "maxOutput": 16384,
          "vision": true,
          "reasoning": false,
          "wire": "chat"
        },
        {
          "id": "gpt-4.1",
          "name": "GPT-4.1",
          "contextWindow": 128000,
          "maxOutput": 32768,
          "vision": true,
          "reasoning": false,
          "wire": "chat"
        },
        {
          "id": "deepseek-chat",
          "name": "DeepSeek Chat",
          "contextWindow": 131072,
          "maxOutput": 8192,
          "vision": false,
          "reasoning": false,
          "wire": "chat"
        }
      ],
      "config": [
        {
          "key": "baseUrl",
          "type": "text",
          "label": "Base URL",
          "description": "The server root, e.g. https://api.openai.com/v1 or http://127.0.0.1:11434/v1. Its origin must be one this package's permissions declare.",
          "default": "https://api.openai.com/v1"
        }
      ],
      "summary": "Turns any OpenAI-compatible server into an OFM channel: set the base URL, optionally store an API key, and chat over the chat wire.",
      "tags": [
        "chat",
        "compatible",
        "openai",
        "self-hosted"
      ],
      "publishedAt": "2026-11-07T00:00:00.000Z",
      "changelog": [
        "1.0.0 — initial release: OpenAI-compatible /chat/completions channel with a canonical model shelf"
      ]
    },
    {
      "schemaVersion": 1,
      "id": "output-cleaner",
      "version": "1.0.0",
      "type": "enhancement",
      "name": "工具输出清理",
      "main": {
        "url": "https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/output-cleaner/main.mjs",
        "size": 1367,
        "sha256": "e2d537de6dc5f5a8ea33212b2d0ae63d894aa51ac08cf798852d99a171fc8521"
      },
      "description": "仅清理工具结果中的 ANSI 控制序列和连续重复进度行，保留命令、报错、普通对话与工具调用结构。",
      "author": "OFM Extensions maintainers",
      "license": "MIT",
      "homepage": "https://github.com/manjughosa/magpie-compress-core",
      "repository": "https://github.com/Ebony-Vinyl/ofm-extensions",
      "icon": "",
      "minHost": "2.8.1",
      "permissions": {
        "network": [],
        "secrets": [],
        "storage": false
      },
      "hooks": [
        "onRequest"
      ],
      "config": [],
      "summary": "仅清理工具结果中的 ANSI 控制序列和连续重复进度行，保留命令、报错、普通对话与工具调用结构。",
      "tags": [
        "community",
        "enhancement"
      ],
      "publishedAt": "2026-11-07T00:00:00.000Z",
      "changelog": [
        "1.0.0 — 社区扩展适配"
      ]
    },
    {
      "schemaVersion": 1,
      "id": "param-override",
      "version": "1.0.0",
      "type": "enhancement",
      "name": "Param Override",
      "main": {
        "url": "https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/param-override/main.mjs",
        "size": 1544,
        "sha256": "3ee28eda4fbc30d517d9b97ebd4c86fc4c8c809f83b2b80170cec07a5c97c86d"
      },
      "description": "Caps max_tokens (and max_completion_tokens) on every outgoing body and can drop temperature — for gateways that reject large or hot requests.",
      "author": "OFM Extensions maintainers",
      "license": "MIT",
      "homepage": "https://github.com/Ebony-Vinyl/ofm-extensions",
      "repository": "https://github.com/Ebony-Vinyl/ofm-extensions",
      "icon": "",
      "minHost": "2.8.1",
      "permissions": {
        "network": [],
        "secrets": [],
        "storage": false
      },
      "cover": {
        "url": "https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/param-override/cover.svg",
        "size": 838,
        "sha256": "441c4cc182acfa8fbbc4b5870a62dff6cd7cbd70e2a8ed753a9e8ae88f05f9ec"
      },
      "hooks": [
        "onRequest"
      ],
      "config": [
        {
          "key": "maxTokens",
          "type": "number",
          "label": "max_tokens cap",
          "description": "Outgoing max_tokens / max_completion_tokens above this cap are lowered to it. Values the gateway already accepts are left alone.",
          "default": 8192
        },
        {
          "key": "dropTemperature",
          "type": "toggle",
          "label": "Drop temperature",
          "description": "Remove the temperature field from every outgoing body. For servers that reject sampling options.",
          "default": false
        }
      ],
      "summary": "Caps outgoing max_tokens and optionally strips temperature from every body — fail-open when disabled.",
      "tags": [
        "body",
        "parameters",
        "rewrite"
      ],
      "publishedAt": "2026-11-07T00:00:00.000Z",
      "changelog": [
        "1.0.0 — initial release: max_tokens cap with optional temperature drop"
      ]
    },
    {
      "schemaVersion": 1,
      "id": "system-prompt",
      "version": "1.0.0",
      "type": "enhancement",
      "name": "System Prompt",
      "main": {
        "url": "https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/system-prompt/main.mjs",
        "size": 2589,
        "sha256": "c11337c14c8077fcf23e4bf83af1d94774a88b3f6a95424709404d93d3fb79e8"
      },
      "description": "Prepends one system prompt to every outgoing turn — merged into the chat system message, the Claude system string, or the responses instructions field, per wire.",
      "author": "OFM Extensions maintainers",
      "license": "MIT",
      "homepage": "https://github.com/Ebony-Vinyl/ofm-extensions",
      "repository": "https://github.com/Ebony-Vinyl/ofm-extensions",
      "icon": "",
      "minHost": "2.8.1",
      "permissions": {
        "network": [],
        "secrets": [],
        "storage": false
      },
      "cover": {
        "url": "https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/system-prompt/cover.svg",
        "size": 838,
        "sha256": "65ab2c703a0c5ab203464a7e77261af6cbef4412086425fd9bf11f54773b22e1"
      },
      "hooks": [
        "onRequest"
      ],
      "config": [
        {
          "key": "prompt",
          "type": "text",
          "label": "System prompt",
          "description": "Prepended to every outgoing turn. Empty disables the enhancement. Merged with any system prompt the lane itself sets.",
          "default": ""
        }
      ],
      "summary": "Prepends one configurable system prompt to every outgoing turn, across the chat, messages and responses wires.",
      "tags": [
        "prompt",
        "rewrite",
        "system"
      ],
      "publishedAt": "2026-11-07T00:00:00.000Z",
      "changelog": [
        "1.0.0 — initial release: one system prompt prepended across the chat, messages and responses wires"
      ]
    },
    {
      "schemaVersion": 1,
      "id": "web-search",
      "version": "1.0.0",
      "type": "enhancement",
      "name": "多源网页搜索",
      "main": {
        "url": "https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/web-search/main.mjs",
        "size": 1140,
        "sha256": "d98112b8ff46b2e9340e21a898c7ed13042baa6b0fa94635dc87be4a44ed657e"
      },
      "description": "通过本机社区桥运行 magpie-websearch 的搜索通道，仅在本轮用户消息以 [search] 开头时附加结果，普通对话不会发送到搜索服务。",
      "author": "OFM Extensions maintainers",
      "license": "MIT",
      "homepage": "https://github.com/guotree/magpie-websearch",
      "repository": "https://github.com/Ebony-Vinyl/ofm-extensions",
      "icon": "",
      "minHost": "2.8.1",
      "permissions": {
        "network": [
          "http://127.0.0.1:19281"
        ],
        "secrets": [
          "bridgeToken"
        ],
        "storage": false
      },
      "hooks": [
        "onRequest"
      ],
      "config": [],
      "summary": "通过本机社区桥运行 magpie-websearch 的搜索通道，仅在本轮用户消息以 [search] 开头时附加结果，普通对话不会发送到搜索服务。",
      "tags": [
        "community",
        "enhancement"
      ],
      "publishedAt": "2026-11-07T00:00:00.000Z",
      "changelog": [
        "1.0.0 — 社区扩展适配"
      ]
    }
  ]
}

export function pageBridgeSource() {
  return `(() => {
  const pending = new Map()
  let sequence = 0
  const themeHandlers = new Set()
  const reply = (event) => {
    const data = event && event.data
    if (!data || typeof data !== 'object' || data.__ofm !== 1) return
    if (data.type === 'rpc-reply') {
      const entry = pending.get(data.id)
      if (entry === undefined) return
      clearTimeout(entry.timer)
      pending.delete(data.id)
      if (data.ok) entry.resolve(data.result)
      else entry.reject(new Error(String(data.error || 'host call failed')))
      return
    }
    if (data.type === 'theme') {
      const tokens = data.tokens && typeof data.tokens === 'object' ? data.tokens : {}
      for (const key of Object.keys(tokens)) {
        if (/^--[\\w-]+$/.test(key) && typeof tokens[key] === 'string') {
          document.documentElement.style.setProperty(key, tokens[key])
        }
      }
      document.documentElement.dataset.theme = data.theme === 'dark' ? 'dark' : 'light'
      for (const handler of themeHandlers) {
        try { handler(data) } catch {}
      }
    }
  }
  window.addEventListener('message', reply)
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error('host call timed out'))
    }, 20000)
    pending.set(id, { resolve, reject, timer })
    parent.postMessage({ __ofm: 1, type: 'rpc', id, method, params }, '*')
  })
  const storage = {
    get: key => call('storage.get', { key: String(key) }),
    set: (key, value) => call('storage.set', { key: String(key), value }),
    delete: key => call('storage.delete', { key: String(key) }),
  }
  window.ofm = {
    plugin: { info: () => call('plugin.info', {}) },
    config: { get: () => call('config.get', {}) },
    storage,
    http: {
      fetch: (url, init) => call('http.fetch', {
        url: String(url),
        method: init && init.method ? String(init.method) : 'GET',
        headers: init && init.headers ? init.headers : {},
        body: init ? init.body : undefined,
      }),
    },
    notify: message => parent.postMessage({ __ofm: 1, type: 'notify', message: String(message).slice(0, 200) }, '*'),
    resize: height => parent.postMessage({ __ofm: 1, type: 'resize', height: Number(height) || 0 }, '*'),
    onTheme: handler => {
      if (typeof handler !== 'function') return () => {}
      themeHandlers.add(handler)
      return () => themeHandlers.delete(handler)
    },
    ready: Promise.resolve(),
  }
  parent.postMessage({ __ofm: 1, type: 'ready' }, '*')
})()
`
}


