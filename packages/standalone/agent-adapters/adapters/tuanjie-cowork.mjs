/**
 * Tuanjie Cowork (codely.tuanjie.cn), ported from Magpie's
 * internal/agent/tuanjiecowork.go (revision 3bf298e7, MIT).
 *
 * Cowork's own models are its Settings' Custom Models, kept in
 * ~/.codely/settings.json as `customModelProviders` and `customModels`. A
 * provider there is opened with its baseUrl and apiKey as OPENAI_BASE_URL and
 * OPENAI_API_KEY for a session, so magpie adds a provider and a model of its
 * own, both id "magpie": the gateway's /v1 with the gateway key on chat
 * completions. The user's providers and models, and every other key of the
 * file, stay as written; a name or extra roles given magpie's entries in
 * Cowork are kept, as Go keeps them.
 *
 * Which model a chat is on is Cowork's own pick in its model menu, by model
 * id, so the id stays "magpie": a model changed here later is the one
 * Cowork's pick then sends. Nothing is written over an entry the user made
 * under the id magpie (Go refuses it too), and a settings.json that isn't an
 * object is left alone. The journal snapshot restores the file, and deletes
 * one the connect made.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig, parseConfig } from '../../../local-hub/agents/formats.mjs'
import { snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDERS = 'customModelProviders'
const MODELS = 'customModels'
const PROVIDER = 'magpie'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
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
  if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_REQUIRED')
  return model
}

export function coworkDir(ctx) {
  return path.join(ctx.home, '.codely')
}

export function coworkPath(ctx) {
  return path.join(coworkDir(ctx), 'settings.json')
}

// sameGateway is Go's: the same address, its host spelt 127.0.0.1 or
// localhost.
function sameGateway(base, v1) {
  const norm = url => String(url).trim().replace(/\/+$/, '').replace('://localhost:', '://127.0.0.1:')
  return typeof base === 'string' && base !== '' && norm(base) === norm(v1)
}

function listOf(value, key) {
  const list = value?.[key]
  if (list === undefined || list === null) return []
  if (!Array.isArray(list)) fail('ADAPTER_CONFIG_SCHEMA')
  return list
}

function find(list, key, want) {
  for (const item of list) if (isObject(item) && item[key] === want) return item
  return null
}

// rest is a list as written, magpie's entries left out.
function rest(list, owner) {
  const out = []
  for (const item of list) {
    if (isObject(item) && item[owner] === PROVIDER) continue
    out.push(item)
  }
  return out
}

function merged(existing, want) {
  const out = isObject(existing) ? { ...existing } : {}
  for (const [key, value] of Object.entries(want)) out[key] = value
  return out
}

// readCowork is settings.json read through: a file that isn't there or holds
// nothing is an empty one (Cowork writes one whole on its next save), and one
// that doesn't parse is refused.
function readCowork(file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, text: '', value: null }
    throw error
  }
  if (text.trim() === '') return { exists: true, text, value: null }
  try {
    return { exists: true, text, value: parseConfig(text, 'json') }
  } catch {
    fail('ADAPTER_CONFIG_MALFORMED')
  }
}

function detectsCoworkApp(ctx) {
  if (ctx.platform !== 'darwin') return false
  for (const root of ['/Applications', path.join(ctx.home, 'Applications')]) {
    try {
      if (fs.statSync(path.join(root, 'Tuanjie Cowork.app')).isDirectory()) return true
    } catch {}
  }
  return false
}

export const tuanjieCowork = {
  id: 'tuanjie-cowork', name: 'Tuanjie Cowork', format: 'json',
  path: coworkPath,
  // its folder once it has run, else its app (Go's HasApp; the Windows
  // build's per-user folder isn't under %LOCALAPPDATA%\Programs, so Windows
  // is found by ~/.codely alone)
  detect(ctx) {
    try { if (fs.statSync(coworkDir(ctx)).isDirectory()) return true } catch {}
    return detectsCoworkApp(ctx)
  },
  apply(ctx) {
    const file = coworkPath(ctx)
    const { base, key } = gatewayOf(ctx)
    const model = modelId(ctx)
    const v1 = `${base}/v1`
    const current = readCowork(file)
    const value = current.value ?? {}
    if (!isObject(value)) fail('ADAPTER_CONFIG_SCHEMA')
    const providers = listOf(value, PROVIDERS)
    const models = listOf(value, MODELS)
    const prov = find(providers, 'id', PROVIDER)
    const theirs = find(models, 'id', PROVIDER)
    // an id magpie of the user's own is theirs, not magpie's to write over
    if (prov !== null && !(prov.apiKey === key || sameGateway(prov.baseUrl, v1))) fail('ADAPTER_CONFIG_CONFLICT')
    if (theirs !== null && theirs.providerId !== PROVIDER) fail('ADAPTER_CONFIG_CONFLICT')
    const before = snapshotFile(file)
    const provider = { id: PROVIDER, baseUrl: v1, apiKey: key, authType: 'openai' }
    if (!isObject(prov) || typeof prov.name !== 'string' || prov.name === '') provider.name = PROVIDER
    const entry = {
      id: PROVIDER, providerId: PROVIDER, model, displayName: model,
      wireApi: 'chat', supportsMultimodal: false,
    }
    if (!isObject(theirs) || !Array.isArray(theirs.roles) || theirs.roles.length === 0) entry.roles = ['model']
    const nextProviders = [...rest(providers, 'id'), merged(prov, provider)]
    const nextModels = [...rest(models, 'providerId'), merged(theirs, entry)]
    let text = current.text === '' ? '{}\n' : current.text
    text = editConfig(text, 'json', [PROVIDERS], nextProviders)
    text = editConfig(text, 'json', [MODELS], nextModels)
    writeConfigText(file, text)
    return [{ file, format: 'json', before }]
  },
}

export default tuanjieCowork
