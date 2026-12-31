/**
 * fx (Vercel Labs), ported from Magpie's internal/agent/fx.go (revision
 * 3bf298e7, MIT).
 *
 * fx keeps ~/.fx/settings.json: `provider` names the provider in use,
 * `models.<provider>` its model (fx's AI Gateway keeps its pick in the
 * top-level `model`), and providers of one's own under `providers`. Magpie
 * adds the provider "magpie" — openai-chat-completions at the gateway's /v1,
 * auth type "none", fx's tool_choice_mode "send" — with its catalog as
 * model_metadata, picks it through provider "magpie" and models.magpie, and
 * keeps a reviewer_model or a tool_choice_mode the user set on it.
 *
 * fx's other auth form carries a key only through an environment variable
 * ({type: "bearer", env: "NAME"}), which this adapter cannot set, so the
 * port writes the keyless form Go writes and refuses a gateway that is not on
 * this machine's loopback: loopback takes any token, a gateway elsewhere
 * would need a key fx cannot be given here. The journal's whole-file
 * snapshot restores the exact bytes on disconnect.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const PROVIDER = 'magpie'

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

const LEFTOVER = new Set(['logs', 'log', 'debug', 'diagnostics', 'cache'])

function agentDir(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    try { return fs.statSync(dir).isDirectory() } catch { return false }
  }
  if (entries.length === 0) return true
  return entries.some(entry => entry.name !== 'skills' && entry.name !== '.DS_Store' && !(entry.isDirectory() && LEFTOVER.has(entry.name.toLowerCase())))
}

function loopback(baseUrl) {
  try {
    const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase()
    return host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1' || /^127\./.test(host)
  } catch { return false }
}

export function fxDir(ctx) {
  return path.join(ctx.home, '.fx')
}

export function fxPath(ctx) {
  return path.join(fxDir(ctx), 'settings.json')
}

function gatewayOf(ctx) {
  const baseUrl = ctx.gateway?.baseUrl
  const key = ctx.gateway?.key
  if (typeof baseUrl !== 'string' || baseUrl === '' || /[\0\r\n]/.test(baseUrl)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  if (typeof key !== 'string' || key === '' || /[\0\r\n]/.test(key)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  return baseUrl.replace(/\/+$/, '')
}

function modelId(ctx) {
  const model = ctx.model
  if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
  return model
}

export const fx = {
  id: 'fx',
  name: 'fx',
  format: 'json',
  path: fxPath,
  // fx.go detects ~/.fx as a folder only: `fx` is also the JSON viewer's
  // command, so a binary of that name on PATH is no sign of the agent.
  detect(ctx) {
    return agentDir(fxDir(ctx))
  },
  apply(ctx) {
    const base = gatewayOf(ctx)
    if (!loopback(base)) {
      const error = new Error('fx: fx.go writes auth {type:"none"} (Magpie\'s gateway is keyless); fx takes a key only through auth {type:"bearer", env}, which this adapter cannot set, so a gateway that is not on loopback is refused')
      error.code = 'ADAPTER_UNSUPPORTED'
      throw error
    }
    const file = fxPath(ctx)
    const model = modelId(ctx)
    const current = readConfig(file, 'json')
    const before = snapshotFile(file)
    let text = current.text || '{}\n'
    const existing = current.value?.providers?.[PROVIDER]
    const provider = isObject(existing) ? { ...existing } : {}
    provider.protocol = 'openai-chat-completions'
    provider.base_url = `${base}/v1`
    provider.auth = { type: 'none' }
    if (provider.tool_choice_mode !== 'omit' && provider.tool_choice_mode !== 'send') provider.tool_choice_mode = 'send'
    provider.model_metadata = { [model]: { supports_tool_use: true } }
    text = editConfig(text, 'json', ['providers', PROVIDER], provider)
    text = editConfig(text, 'json', ['models', PROVIDER], model)
    text = editConfig(text, 'json', ['provider'], PROVIDER)
    writeConfigText(file, text)
    return [{ file, format: 'json', before }]
  },
}

export default fx
