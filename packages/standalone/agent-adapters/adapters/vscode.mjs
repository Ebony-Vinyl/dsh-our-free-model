/**
 * VS Code, VS Code Insiders and VSCodium, ported from Magpie's
 * internal/agent/vscode.go (revision 3bf298e7, MIT).
 *
 * VS Code's built-in Chat takes other vendors' models through its Custom
 * Endpoint provider: a group in chatLanguageModels.json beside settings.json
 * ({"vendor": "customendpoint", "name": "magpie", "apiType":
 * "chat-completions", "models": [...]}), each model at the gateway's
 * /v1/chat/completions with tool calling on, its token in
 * requestHeaders.Authorization — VS Code reads a group's apiKey from its
 * secret storage alone, so the header stands in for one. The model a new chat
 * starts on is the chat.defaultModel setting, the model id itself.
 *
 * VSCodium has no Chat of its own: its users install GitHub Copilot Chat,
 * whose last Marketplace release declares an OpenAI Compatible provider
 * (customoai) instead of the Custom Endpoint one. The group is the same file
 * and shape, with maxInputTokens beside maxOutputTokens and the token in
 * requestHeaders["x-api-key"], since that provider drops an Authorization.
 * Which of the two is written is the one the installed extension's
 * package.json declares (chatOf).
 *
 * A window on one of VS Code's own profiles reads that profile's settings.json
 * and chatLanguageModels.json, so the group and the default model go into the
 * default's files and each profile's (globalStorage/storage.json's
 * userDataProfiles), never into one whose useDefaultFlags sends it back to the
 * default's.
 *
 * chatLanguageModels.json is a JSONC array at the root, which this repo's
 * editConfig cannot address, so the array's element spans are scanned here and
 * spliced in place: comments, the user's other groups and their formatting
 * stay byte for byte. A file that is not a JSONC array is refused before any
 * write.
 *
 * A portable build keeps both files in its data folder; that is found the way
 * VS Code's configurePortable does (the launcher on PATH, the Scoop shim it
 * stands for, the app folder's product.json: no target, a data folder beside
 * it). Magpie also searches its own install folders for the launcher
 * (proc.FindTool) and Spotlight for a Mac bundle; this port reads only PATH and
 * the two Applications folders, so a portable build whose launcher is on no
 * PATH falls back to the installed path. Magpie's per-agent token
 * (gateway.TokenFor: "magpie-vscode-insiders" and the like) has no OFM
 * equivalent — the runtime hands one gateway key — so every model sends that
 * key.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, restoreFile, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const DEFAULT_KEY = 'chat.defaultModel'
const CHAT_ID = 'github.copilot-chat'
const ENDPOINT = 'customendpoint'
const OAI = 'customoai'
const VENDORS = [ENDPOINT, OAI]
const WINDOW = 128000
const MAX_CONFIG = 2 * 1024 * 1024

const KINDS = {
  vscode: {
    id: 'vscode', name: 'VS Code', folder: 'Code', bin: 'code',
    aliases: ['vs-code', 'copilot-chat', 'vscode-chat'],
    exts: '', extFolder: '.vscode',
    bundle: 'Visual Studio Code.app',
  },
  'vscode-insiders': {
    id: 'vscode-insiders', name: 'VS Code Insiders', folder: 'Code - Insiders', bin: 'code-insiders',
    aliases: ['vs-code-insiders', 'code-insiders'],
    exts: '', extFolder: '.vscode-insiders',
    bundle: 'Visual Studio Code - Insiders.app',
  },
  vscodium: {
    id: 'vscodium', name: 'VSCodium', folder: 'VSCodium', bin: 'codium',
    aliases: ['codium', 'vscodium-chat'],
    exts: '.vscode-oss', extFolder: '.vscode-oss',
    bundle: 'VSCodium.app',
  },
}

function absoluteEnv(ctx, name) {
  const value = ctx.env?.[name]
  return typeof value === 'string' && value !== '' && path.isAbsolute(value) ? value : ''
}

function gatewayOf(ctx) {
  const baseUrl = ctx.gateway?.baseUrl
  const key = ctx.gateway?.key
  if (typeof baseUrl !== 'string' || baseUrl === '' || /[\0\r\n]/.test(baseUrl)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  if (typeof key !== 'string' || key === '' || /[\0\r\n]/.test(key)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  return { base: baseUrl.replace(/\/+$/, ''), key }
}

function modelId(ctx) {
  const model = ctx.model
  if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
  if (['__proto__', 'prototype', 'constructor'].includes(model)) fail('ADAPTER_MODEL_INVALID')
  return model
}

function isFile(target) {
  try { return fs.statSync(target).isFile() } catch { return false }
}

function isDir(target) {
  try { return fs.statSync(target).isDirectory() } catch { return false }
}

function statKind(target) {
  try { return fs.statSync(target).isDirectory() ? 'dir' : 'file' } catch { return null }
}

// Taken is a file where the folder (or a parent of it) should be: another
// tool's, and the agent cannot make its folder there.
export function taken(target) {
  for (let at = path.resolve(target); ;) {
    const kind = statKind(at)
    if (kind !== null) return kind !== 'dir'
    const up = path.dirname(at)
    if (up === at) return false
    at = up
  }
}

function onPathPath(ctx, name) {
  const dirs = String(ctx.env?.PATH ?? '').split(path.delimiter).filter(Boolean)
  const extensions = ctx.platform === 'win32'
    ? String(ctx.env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  for (const dir of dirs) {
    for (const extension of extensions) {
      for (const suffix of new Set([extension, extension.toLowerCase(), extension.toUpperCase()])) {
        const candidate = path.join(dir, name + suffix)
        try { if (fs.statSync(candidate).isFile()) return candidate } catch {}
      }
    }
  }
  return ''
}

function configBase(ctx) {
  if (ctx.platform === 'darwin') return path.join(ctx.home, 'Library', 'Application Support')
  if (ctx.platform === 'win32') return absoluteEnv(ctx, 'APPDATA') || path.join(ctx.home, 'AppData', 'Roaming')
  return absoluteEnv(ctx, 'XDG_CONFIG_HOME') || path.join(ctx.home, '.config')
}

export function vscodeDirs(kindId, ctx) {
  const kind = KINDS[kindId] ?? KINDS.vscode
  const data = vscodePortableData(kind, ctx)
  if (data !== '') {
    return { user: path.join(data, 'user-data', 'User'), extensions: path.join(data, 'extensions') }
  }
  return {
    user: path.join(configBase(ctx), kind.folder, 'User'),
    extensions: path.join(ctx.home, kind.exts || kind.extFolder, 'extensions'),
  }
}

// scoopShim is the launcher a Scoop shim stands for: the path = line of the
// .shim beside it.
function scoopShim(bin) {
  let text
  try { text = fs.readFileSync(bin.slice(0, bin.length - path.extname(bin).length) + '.shim', 'utf8') } catch { return '' }
  for (const line of text.split('\n')) {
    const fields = line.trim().split(/\s+/)
    if (fields.length >= 3 && fields[0] === 'path' && fields[1] === '=') return fields.slice(2).join(' ').replace(/^"|"$/g, '')
  }
  return ''
}

// vscodeAppRoot is the app folder (resources/app, where product.json is) of
// the build whose launcher is bin, and the build's own folder.
function vscodeAppRoot(kind, bin, platform) {
  const dir = path.dirname(bin)
  if (path.basename(dir).toLowerCase() !== 'bin') return null
  if (platform !== 'darwin') {
    const install = path.dirname(dir)
    let appRoot = path.join(install, 'resources', 'app')
    if (!isFile(path.join(appRoot, 'product.json'))) {
      const matches = []
      try {
        for (const entry of fs.readdirSync(install, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          const candidate = path.join(install, entry.name, 'resources', 'app', 'product.json')
          if (isFile(candidate)) matches.push(candidate)
        }
      } catch {}
      matches.sort()
      if (matches.length > 0) appRoot = path.dirname(matches[matches.length - 1])
    }
    return { appRoot, appPath: install }
  }
  const appRoot = path.dirname(dir)
  const bundle = path.dirname(path.dirname(path.dirname(appRoot)))
  if (path.basename(bin) !== kind.bin || !bundle.endsWith('.app') ||
      appRoot !== path.join(bundle, 'Contents', 'Resources', 'app')) return null
  return { appRoot, appPath: bundle }
}

// vscodePortableAt is the data folder of a portable build, as VS Code's own
// configurePortable decides it: product.json without a target, and its data
// folder there.
function vscodePortableAt(kind, appRoot, appPath, platform) {
  let product = null
  try { product = JSON.parse(fs.readFileSync(path.join(appRoot, 'product.json'), 'utf8')) } catch {}
  const read = product !== null && typeof product === 'object' && !Array.isArray(product)
  if (read && typeof product.applicationName === 'string' && product.applicationName !== '' && product.applicationName !== kind.bin) {
    return { data: '', ours: false }
  }
  if (read && Object.hasOwn(product, 'target')) return { data: '', ours: true }
  if (platform === 'darwin') {
    if (!read || typeof product.applicationName !== 'string' || product.applicationName === '') return { data: '', ours: true }
    const name = typeof product.portable === 'string' && product.portable !== ''
      ? product.portable
      : `${product.applicationName}-portable-data`
    const data = path.join(path.dirname(appPath), name)
    return { data: isDir(data) ? data : '', ours: true }
  }
  const data = path.join(appPath, 'data')
  return { data: isDir(data) ? data : '', ours: true }
}

// macBundles are a Mac's bundles of a build, in its app folders. Spotlight's
// are not asked: the two Applications folders are read.
function macBundles(kind, ctx) {
  const names = [kind.bundle]
  const roots = ['/Applications', path.join(ctx.home, 'Applications')]
  const out = []
  for (const root of roots) {
    for (const name of names) out.push(path.join(root, name))
    let subs = []
    try {
      subs = fs.readdirSync(root, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && !entry.name.endsWith('.app'))
        .map(entry => path.join(root, entry.name))
    } catch {}
    for (const sub of subs) for (const name of names) out.push(path.join(sub, name))
  }
  return out
}

function vscodePortableData(kind, ctx) {
  const found = onPathPath(ctx, kind.bin)
  if (found !== '') {
    let bin = scoopShim(found) || found
    try { bin = fs.realpathSync(bin) } catch {}
    const root = vscodeAppRoot(kind, bin, ctx.platform)
    if (root !== null) {
      const result = vscodePortableAt(kind, root.appRoot, root.appPath, ctx.platform)
      if (result.ours) return result.data
    }
  }
  if (ctx.platform !== 'darwin') return ''
  let data = ''
  for (const bundle of macBundles(kind, ctx)) {
    if (!isDir(bundle)) continue
    const result = vscodePortableAt(kind, path.join(bundle, 'Contents', 'Resources', 'app'), bundle, ctx.platform)
    if (result.data === '' || (data !== '' && result.data !== data)) return ''
    data = result.data
  }
  return data
}

// vscodeCodeBinary: a launcher counts as the build whose command it is only
// when its product.json names that build; a fork's code (Cursor's, Qoder
// IDE's) is ruled out.
function vscodeCodeBinary(bin, app) {
  let resolved = bin
  try { resolved = fs.realpathSync(bin) } catch { return true }
  const dir = path.dirname(resolved)
  if (path.basename(dir).toLowerCase() !== 'bin') return true
  for (const candidate of [path.join(dir, '..', 'product.json'), path.join(dir, '..', 'resources', 'app', 'product.json')]) {
    let product
    try { product = JSON.parse(fs.readFileSync(candidate, 'utf8')) } catch { continue }
    if (product === null || typeof product !== 'object') continue
    const name = typeof product.applicationName === 'string' ? product.applicationName.trim() : ''
    if (name !== '') return name.toLowerCase() === app.toLowerCase()
    const short = typeof product.nameShort === 'string' ? product.nameShort.trim() : ''
    if (short !== '') return vscodeNameShort(short)
  }
  return true
}

function vscodeNameShort(short) {
  const value = short.toLowerCase()
  return value === 'code' || value.startsWith('code - ') || value.startsWith('visual studio code') || value === 'vscodium'
}

// ---- chatLanguageModels.json: a JSONC array at the root ---------------------

function skipTrivia(text, i) {
  for (;;) {
    if (i >= text.length) return i
    const ch = text[i]
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\uFEFF') { i++; continue }
    if (ch === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i)
      i = end < 0 ? text.length : end
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      if (end < 0) fail('ADAPTER_CONFIG_MALFORMED')
      i = end + 2
      continue
    }
    return i
  }
}

function scanString(text, i) {
  i++
  while (i < text.length) {
    if (text[i] === '\\') { i += 2; continue }
    if (text[i] === '"') return i + 1
    i++
  }
  fail('ADAPTER_CONFIG_MALFORMED')
}

function scanValueEnd(text, i) {
  const ch = text[i]
  if (ch === '"') return scanString(text, i)
  if (ch === '{' || ch === '[') {
    let depth = 0
    while (i < text.length) {
      const at = text[i]
      if (at === '"') { i = scanString(text, i); continue }
      if (at === '/' && text[i + 1] === '/') {
        const end = text.indexOf('\n', i)
        i = end < 0 ? text.length : end
        continue
      }
      if (at === '/' && text[i + 1] === '*') {
        const end = text.indexOf('*/', i + 2)
        if (end < 0) fail('ADAPTER_CONFIG_MALFORMED')
        i = end + 2
        continue
      }
      if (at === '{' || at === '[') depth++
      else if (at === '}' || at === ']') {
        depth--
        if (depth === 0) return i + 1
      }
      i++
    }
    fail('ADAPTER_CONFIG_MALFORMED')
  }
  const token = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i))
  if (!token) fail('ADAPTER_CONFIG_MALFORMED')
  return i + token[0].length
}

function stripJsonc(text) {
  let out = ''
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '"') { const end = scanString(text, i); out += text.slice(i, end); i = end; continue }
    if (ch === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i)
      i = end < 0 ? text.length : end
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      if (end < 0) fail('ADAPTER_CONFIG_MALFORMED')
      i = end + 2
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (j < text.length && /\s/.test(text[j])) j++
      if (text[j] === ']' || text[j] === '}') { i++; continue }
    }
    out += ch
    i++
  }
  return out
}

function lineIndent(text, at) {
  const start = text.lastIndexOf('\n', at - 1) + 1
  const indent = text.slice(start, at)
  return /^[ \t]*$/.test(indent) ? indent : ''
}

function parseArrayItems(text) {
  const open = skipTrivia(text, 0)
  if (text[open] !== '[') fail('ADAPTER_CONFIG_MALFORMED')
  const items = []
  let i = open + 1
  for (;;) {
    i = skipTrivia(text, i)
    if (i >= text.length) fail('ADAPTER_CONFIG_MALFORMED')
    if (text[i] === ']') break
    const start = i
    const end = scanValueEnd(text, i)
    let value
    try { value = JSON.parse(stripJsonc(text.slice(start, end))) } catch { fail('ADAPTER_CONFIG_MALFORMED') }
    items.push({ start, end, value })
    i = skipTrivia(text, end)
    if (text[i] === ',') { i++; continue }
    if (text[i] === ']') break
    fail('ADAPTER_CONFIG_MALFORMED')
  }
  const close = i
  if (skipTrivia(text, close + 1) !== text.length) fail('ADAPTER_CONFIG_MALFORMED')
  return { open, close, items, closeIndent: lineIndent(text, close) }
}

function renderItem(value, indent, nl) {
  const unit = indent.includes('\t') ? '\t' : '  '
  const lines = JSON.stringify(value, null, unit).split('\n')
  return lines.map((line, index) => (index === 0 ? line : indent + line)).join(nl)
}

function appendItem(text, value) {
  const array = parseArrayItems(text)
  const nl = text.includes('\r\n') ? '\r\n' : '\n'
  const indent = array.items.length > 0 ? lineIndent(text, array.items[array.items.length - 1].start) : `${array.closeIndent}  `
  const rendered = renderItem(value, indent, nl)
  if (array.items.length === 0) {
    const inner = text.slice(array.open + 1, array.close)
    if (!/^\s*$/.test(inner)) fail('ADAPTER_CONFIG_MALFORMED')
    return `${text.slice(0, array.open + 1)}${nl}${indent}${rendered}${nl}${array.closeIndent}${text.slice(array.close)}`
  }
  const last = array.items[array.items.length - 1]
  let at = last.end
  while (at < text.length && /\s/.test(text[at])) at++
  if (text[at] === ',') return `${text.slice(0, at + 1)}${nl}${indent}${rendered}${text.slice(at + 1)}`
  if (at === array.close) {
    // only whitespace between the last item and the bracket: one newline
    return `${text.slice(0, last.end)},${nl}${indent}${rendered}${nl}${array.closeIndent}${text.slice(array.close)}`
  }
  return `${text.slice(0, last.end)},${nl}${indent}${rendered}${text.slice(last.end)}`
}

function replaceItem(text, index, value) {
  const array = parseArrayItems(text)
  const item = array.items[index]
  const nl = text.includes('\r\n') ? '\r\n' : '\n'
  return text.slice(0, item.start) + renderItem(value, lineIndent(text, item.start), nl) + text.slice(item.end)
}

function removeItemAt(text, index) {
  const array = parseArrayItems(text)
  const item = array.items[index]
  let at = item.end
  while (at < text.length && /\s/.test(text[at])) at++
  if (text[at] === ',') return text.slice(0, item.start) + text.slice(at + 1)
  if (index > 0) {
    let comma = array.items[index - 1].end
    while (comma < item.start && text[comma] !== ',') comma++
    if (text[comma] === ',') return text.slice(0, comma) + text.slice(item.end)
  }
  return text.slice(0, item.start) + text.slice(item.end)
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function groupIndex(text, vendor) {
  const array = parseArrayItems(text)
  return array.items.findIndex(item => item.value !== null && typeof item.value === 'object' &&
    !Array.isArray(item.value) && item.value.vendor === vendor && item.value.name === PROVIDER)
}

function readGroups(file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, text: '[]\n' }
    throw error
  }
  if (text.length > MAX_CONFIG) fail('ADAPTER_CONFIG_TOO_LARGE')
  // A file holding no array at all is refused rather than written over; an
  // empty one is an empty array, as edit's read makes it.
  if (text.trim() === '') return { exists: true, text: '[]\n' }
  try { parseArrayItems(text) } catch { fail('ADAPTER_CONFIG_MALFORMED') }
  return { exists: true, text }
}

// ---- profiles and the chat --------------------------------------------------

export function vscodeProfiles(userDir) {
  const settings = []
  const models = []
  let storage
  try { storage = JSON.parse(fs.readFileSync(path.join(userDir, 'globalStorage', 'storage.json'), 'utf8')) } catch { return { settings, models } }
  const profiles = storage?.userDataProfiles
  if (!Array.isArray(profiles)) return { settings, models }
  for (const profile of profiles) {
    if (profile === null || typeof profile !== 'object') continue
    const loc = profile.location
    let at = ''
    if (loc !== null && typeof loc === 'object' && !Array.isArray(loc)) {
      at = typeof loc.fsPath === 'string' ? loc.fsPath : ''
      if (at === '') {
        at = typeof loc.path === 'string' ? loc.path : ''
        if (at.length > 2 && at[0] === '/' && at[2] === ':') at = at.slice(1)
        at = at.split('/').join(path.sep)
      }
    } else if (typeof loc === 'string' && loc !== '') {
      at = path.join(userDir, 'profiles', loc)
    }
    if (at === '' || !isDir(at)) continue
    const flags = profile.useDefaultFlags
    if (flags?.settings !== true) settings.push(path.join(at, 'settings.json'))
    if (flags?.languageModels !== true) models.push(path.join(at, 'chatLanguageModels.json'))
  }
  return { settings, models }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function newerVersion(a, b) {
  const left = String(a).split('.')
  const right = String(b).split('.')
  for (let i = 0; i < left.length || i < right.length; i++) {
    const x = Number.parseInt(left[i] ?? '0', 10) || 0
    const y = Number.parseInt(right[i] ?? '0', 10) || 0
    if (x !== y) return x > y
  }
  return false
}

function chatInstalled(dir) {
  const listing = readJson(path.join(dir, 'extensions.json'))
  if (Array.isArray(listing)) {
    for (const entry of listing) {
      if (entry === null || typeof entry !== 'object') continue
      const id = entry.identifier?.id
      if (typeof id !== 'string' || id.toLowerCase() !== CHAT_ID) continue
      const version = typeof entry.version === 'string' ? entry.version : ''
      const rel = entry.relativeLocation
      if (typeof rel === 'string' && rel !== '') return { at: path.join(dir, rel), version, found: true }
      const absolute = entry.location?.fsPath
      if (typeof absolute === 'string' && absolute !== '') return { at: absolute, version, found: true }
    }
  }
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (error) {
    return { at: '', version: '', found: error.code !== 'ENOENT' && error.code !== 'ENOTDIR' }
  }
  const obsolete = readJson(path.join(dir, '.obsolete'))
  const removed = obsolete !== null && typeof obsolete === 'object' ? obsolete : {}
  let at = ''
  let version = ''
  for (const entry of entries) {
    const lower = entry.name.toLowerCase()
    if (!entry.isDirectory() || !lower.startsWith(`${CHAT_ID}-`)) continue
    if (removed[entry.name] === true) continue
    let found = lower.slice(CHAT_ID.length + 1)
    const dash = found.indexOf('-')
    if (dash > 0) found = found.slice(0, dash)
    if (at === '' || newerVersion(found, version)) {
      at = path.join(dir, entry.name)
      version = found
    }
  }
  return { at, version, found: at !== '' }
}

// chatOf is the Copilot Chat a build runs, as far as the group's provider
// goes: a build with one built in has the Custom Endpoint provider; one
// without has the extension its extensions folder holds, and its package.json
// says which provider it registers.
function chatOf(kind, extensionsDir) {
  if (kind.exts === '') return { vendor: ENDPOINT }
  const installed = chatInstalled(extensionsDir)
  if (!installed.found) return { vendor: ENDPOINT, none: true }
  if (installed.at === '') return { vendor: ENDPOINT, version: installed.version }
  const pkg = readJson(path.join(installed.at, 'package.json'))
  if (pkg === null || typeof pkg !== 'object') return { vendor: ENDPOINT, version: installed.version }
  const providers = pkg.contributes?.languageModelChatProviders
  const declared = Array.isArray(providers)
    ? providers.filter(item => item !== null && typeof item === 'object').map(item => item.vendor)
    : []
  if (declared.includes(ENDPOINT)) return { vendor: ENDPOINT, version: installed.version }
  if (declared.includes(OAI)) return { vendor: OAI, version: installed.version }
  return { vendor: ENDPOINT, version: installed.version, unsupported: true }
}

function groupJSON(vendor, model, key, base) {
  const entry = {
    id: model,
    name: model,
    url: `${base}/v1/chat/completions`,
    toolCalling: true,
    vision: false,
    contextWindow: WINDOW,
    maxOutputTokens: Math.min(8192, Math.floor(WINDOW / 4)),
    requestHeaders: { Authorization: `Bearer ${key}` },
  }
  if (vendor === OAI) {
    // its window is maxInputTokens plus maxOutputTokens, and an Authorization
    // of the model's own is dropped
    delete entry.contextWindow
    entry.maxInputTokens = WINDOW - entry.maxOutputTokens
    entry.requestHeaders = { 'x-api-key': key }
  }
  return vendor === OAI
    ? { name: PROVIDER, vendor: OAI, models: [entry] }
    : { name: PROVIDER, vendor: ENDPOINT, apiType: 'chat-completions', models: [entry] }
}

// groupKept is magpie's group laid over the one in the file, with every key of
// the file's magpie doesn't write kept (VS Code itself keeps a model's
// reasoningEffort under settings), and the model list magpie's own.
function groupKept(current, group) {
  if (current === null || typeof current !== 'object' || Array.isArray(current)) return group
  const out = { ...group }
  for (const [key, value] of Object.entries(current)) {
    if (key === 'models') continue
    if (!Object.hasOwn(out, key)) { out[key] = value; continue }
    if (value !== null && typeof value === 'object' && !Array.isArray(value) &&
        out[key] !== null && typeof out[key] === 'object' && !Array.isArray(out[key])) {
      out[key] = { ...value, ...out[key] }
    }
  }
  return out
}

function groupText(current, vendor, group) {
  let text = current.text
  for (const other of VENDORS) {
    if (other === vendor) continue
    const index = groupIndex(text, other)
    if (index >= 0) text = removeItemAt(text, index)
  }
  const index = groupIndex(text, vendor)
  if (index >= 0) {
    const array = parseArrayItems(text)
    const want = groupKept(array.items[index].value, group)
    return canonical(want) === canonical(array.items[index].value) ? text : replaceItem(text, index, want)
  }
  return appendItem(text, group)
}

function settingsText(current, model) {
  const text = current.exists ? current.text : '{}\n'
  return editConfig(text, 'jsonc', [DEFAULT_KEY], model)
}

function build(kind) {
  return {
    id: kind.id,
    name: kind.name,
    aliases: kind.aliases,
    format: 'json',
    path(ctx) {
      return path.join(vscodeDirs(kind.id, ctx).user, 'settings.json')
    },
    detect(ctx) {
      const dirs = vscodeDirs(kind.id, ctx)
      if (taken(dirs.user)) return false
      if (isDir(dirs.user)) return true
      const bin = onPathPath(ctx, kind.bin)
      return bin !== '' && vscodeCodeBinary(bin, kind.bin)
    },
    apply(ctx) {
      const dirs = vscodeDirs(kind.id, ctx)
      const { base, key } = gatewayOf(ctx)
      const model = modelId(ctx)
      const vendor = chatOf(kind, dirs.extensions).vendor
      const profiles = vscodeProfiles(dirs.user)
      const settingsFiles = [path.join(dirs.user, 'settings.json'), ...profiles.settings]
      const groupFiles = [path.join(dirs.user, 'chatLanguageModels.json'), ...profiles.models]
      // Read every file before the first write: a malformed one refuses the
      // connect with all of VS Code's files untouched.
      const settings = settingsFiles.map(file => ({ file, current: readConfig(file, 'jsonc') }))
      const groups = groupFiles.map(file => ({ file, current: readGroups(file) }))
      const snapshots = [...settingsFiles, ...groupFiles].map(snapshotFile)
      const group = groupJSON(vendor, model, key, base)
      try {
        // The group goes first, as Go writes it: VS Code watching both files
        // never sees a defaultModel naming a model no group lists.
        for (const entry of groups) writeConfigText(entry.file, groupText(entry.current, vendor, group))
        for (const entry of settings) writeConfigText(entry.file, settingsText(entry.current, model))
      } catch (error) {
        for (const before of [...snapshots].reverse()) restoreFile(before)
        throw error
      }
      return [...groups, ...settings].map(entry => ({
        file: entry.file,
        format: 'jsonc',
        before: snapshots.find(before => before.path === entry.file),
      }))
    },
  }
}

export const vscode = build(KINDS.vscode)
export const vscodeInsiders = build(KINDS['vscode-insiders'])
export const vscodium = build(KINDS.vscodium)

export default vscode
