/**
 * Claude Code, ported from Magpie's internal/agent/claude.go (revision
 * 3bf298e7, MIT).
 *
 * Claude Code reaches a gateway through settings.json's env block:
 * ANTHROPIC_BASE_URL is the gateway, ANTHROPIC_AUTH_TOKEN its key, and the
 * model it starts on is the top-level "model". Go routes it by writing the
 * gateway, the key and every tier's model: the main model goes into
 * ANTHROPIC_DEFAULT_SONNET_MODEL/…_OPUS_MODEL (and the small-ask
 * ANTHROPIC_SMALL_FAST_MODEL), while "model" holds the tier alias that
 * carries it ("sonnet", sonnet being the first tier mainWord looks at), so
 * a client that reads the file without the env — Claude Desktop's Code tab
 * on the user's own subscription — asks Anthropic for a tier it knows
 * instead of a provider-prefixed id it would refuse (claude_main_alias_test).
 *
 * A tier with no model of its own follows the main model; the fable tier is
 * left unset on a model that is no Fable (claude_fable_test), and the
 * haiku tier follows the main model too where this port has no catalog to
 * name a Haiku of the same provider with (Go writes claudeLight's). Go also
 * deletes env.ANTHROPIC_MODEL so a pick in /model holds for new sessions.
 *
 * Unlike Go, this port does not write the first-run mark into Claude Code's
 * global config (~/.claude.json, claudeGlobal): that file is Claude Code's
 * own state, rewritten as projects and sign-ins come and go, and a
 * disconnect that restored its bytes would put back everything Claude Code
 * wrote while connected. Go edits one key in place instead, which a
 * byte-snapshot adapter cannot do safely; a fresh machine therefore still
 * shows Claude Code's theme and sign-in choice once.
 *
 * Not written: the window, output, compaction, picker, review, search and
 * capability envs (claudeWindow, claudeOutput, claudeCaps …), and the
 * status line. They all need Magpie's catalog or settings, which this
 * runtime's ctx does not carry; Claude Code then falls back to its own
 * defaults for the model. The model is written as OFM names it: Go respells
 * a dotted Claude version with dashes (provider.ClaudeSpelled) only where
 * the dashed spelling maps back to a served id, and only where the model
 * belongs to Claude Code's own subscription does it write the bare id
 * (provider.ClaudeBare) — both need the served list, which this ctx has not,
 * and a respelled id OFM does not serve would fail every request.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const tierEnv = tier => `ANTHROPIC_DEFAULT_${tier.toUpperCase()}_MODEL`
const TIERS = ['opus', 'sonnet', 'haiku', 'fable']
// the label, description and capabilities Claude Code shows beside a tier's
// model: about the model it was written for, so they go with it (claudeAbout)
const ABOUT = ['_NAME', '_DESCRIPTION', '_SUPPORTED_CAPABILITIES']
const DELETE_ENV = [
  'ANTHROPIC_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  // fable is left unset on a model that is no Fable
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  ...TIERS.flatMap(tier => ABOUT.map(suffix => tierEnv(tier) + suffix)),
]

export function claudeDir(ctx) {
  const custom = absoluteEnv(ctx, 'CLAUDE_CONFIG_DIR')
  return custom !== '' ? custom : path.join(ctx.home, '.claude')
}

export function claudePath(ctx) {
  return path.join(claudeDir(ctx), 'settings.json')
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

function modelOf(ctx) {
  const model = ctx.model
  if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
  return model
}

/**
 * claudeSpelled: the model as Claude Code is given it. Go dashes a dotted
 * Claude version (provider.ClaudeSpelled) only while the dashed spelling
 * comes back to the same served id, and that list is not in ctx; the id OFM
 * serves is written as it is, never respelled into one the gateway may not
 * have.
 */
export function claudeSpelled(model) {
  return model
}

/** readDocument: a missing or empty file is an empty object, as Go writes it. */
function readDocument(file) {
  const current = readConfig(file, 'jsonc')
  if (current.exists && current.text.trim() === '') return { exists: true, text: '{}\n', value: {} }
  return current
}

function statTaken(target) {
  let current = path.resolve(target)
  for (;;) {
    try { return !fs.statSync(current).isDirectory() } catch {}
    const parent = path.dirname(current)
    if (parent === current) return false
    current = parent
  }
}

const LEFTOVER = new Set(['logs', 'log', 'debug', 'diagnostics', 'cache'])

function agentDir(dir, own) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch {
    try { return fs.statSync(dir).isDirectory() } catch { return false }
  }
  if (entries.length === 0) return true
  return entries.some(entry => {
    const name = entry.name
    if (name === 'skills' || name === '.DS_Store') return false
    if (entry.isDirectory() && LEFTOVER.has(name.toLowerCase())) return false
    return !(!entry.isDirectory() && own.includes(name))
  })
}

function onPath(ctx, names) {
  const dirs = String(ctx.env?.PATH ?? '').split(path.delimiter).filter(Boolean)
  const extensions = ctx.platform === 'win32'
    ? String(ctx.env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  for (const dir of dirs) {
    for (const name of names) {
      for (const extension of extensions) {
        try { if (fs.statSync(path.join(dir, name + extension)).isFile()) return true } catch {}
      }
    }
  }
  return false
}

/** settingsText: writeTiers for one model, its tiers following it. */
function settingsText(current, base, key, spelled) {
  let text = current.exists ? current.text : '{}\n'
  for (const name of DELETE_ENV) text = editConfig(text, 'jsonc', ['env', name], undefined, true)
  text = editConfig(text, 'jsonc', ['env', 'ANTHROPIC_BASE_URL'], base)
  text = editConfig(text, 'jsonc', ['env', 'ANTHROPIC_AUTH_TOKEN'], key)
  text = editConfig(text, 'jsonc', ['env', 'ANTHROPIC_SMALL_FAST_MODEL'], spelled)
  for (const tier of ['opus', 'sonnet', 'haiku']) {
    text = editConfig(text, 'jsonc', ['env', tierEnv(tier)], spelled)
  }
  // the alias of the tier that carries the model: sonnet, the first mainWord
  // looks at, and every tier follows the main model here
  text = editConfig(text, 'jsonc', ['model'], 'sonnet')
  return text
}

export const claude = {
  id: 'claude',
  name: 'Claude Code',
  format: 'jsonc',
  path: claudePath,
  detect(ctx) {
    const dir = claudeDir(ctx)
    if (statTaken(dir)) return false
    try { if (fs.existsSync(claudePath(ctx))) return true } catch {}
    if (agentDir(dir, ['.credentials.json'])) return true
    return onPath(ctx, ['claude'])
  },
  apply(ctx) {
    const { base, key } = gatewayOf(ctx)
    const spelled = claudeSpelled(modelOf(ctx))
    const file = claudePath(ctx)
    const current = readDocument(file)
    const before = snapshotFile(file)
    writeConfigText(file, settingsText(current, base, key, spelled))
    return [{ file, format: 'jsonc', before }]
  },
}

export default claude
