/**
 * Antigravity CLI (agy), read from Magpie's internal/agent/agy.go (revision
 * 3bf298e7, MIT).
 *
 * agy keeps its settings in ~/.gemini/antigravity-cli/settings.json, but it
 * takes the gateway only from its environment: GOOGLE_GEMINI_BASE_URL and
 * GEMINI_API_KEY, which it reads at start-up and has no file of its own for
 * (agy.go's header: "no .env file"). Magpie therefore does not touch
 * settings.json on connect at all. It writes two other things:
 *
 *   - ~/.gemini/antigravity-cli/magpie-settings.json, magpie's own settings
 *     file, handed to agy as `--settings` for a session: the provider
 *     ("gemini"), the picked model ("magpie/<model>") and every custom model
 *     the user has plus magpie's (modelProvider gemini alone would make every
 *     agy run ask for an API key and lose remote control, so settings.json
 *     stays the user's);
 *   - a shell function `agy`, between magpie's markers in every shell
 *     profile, which runs `magpie agy run` to start agy with those variables,
 *     `--settings` and `--model`.
 *
 * A file adapter cannot supply the second half: no config file of agy's
 * carries the base URL or key, and the values a `--settings` file names are
 * resolved only when agy is started with the variables and the flag. Writing
 * magpie-settings.json alone would leave a plain `agy` on Google's backend
 * (or asking for a key), so apply() refuses with ADAPTER_UNSUPPORTED rather
 * than claiming a connection that does not exist. Detection and the config
 * path are ported as agy.go has them; the missing piece is documented in
 * docs/research/ports/wave2-a.md (Magpie's update.ShellFunction / `magpie
 * agy run`, which OFM has no launcher for yet).
 */
import fs from 'node:fs'
import path from 'node:path'

export const agyOverride = 'magpie-settings.json'

export function agyDir(ctx) {
  return path.join(ctx.home, '.gemini', 'antigravity-cli')
}

export function agyPath(ctx) {
  return path.join(agyDir(ctx), 'settings.json')
}

export function agySettingsPath(ctx) {
  return path.join(agyDir(ctx), agyOverride)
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

function agentDir(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch {
    try { return fs.statSync(dir).isDirectory() } catch { return false }
  }
  if (entries.length === 0) return true
  return entries.some(entry => {
    const name = entry.name
    if (name === 'skills' || name === '.DS_Store') return false
    return !(entry.isDirectory() && LEFTOVER.has(name.toLowerCase()))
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

export const agy = {
  id: 'agy',
  name: 'Antigravity CLI',
  format: 'json',
  path: agyPath,
  detect(ctx) {
    const dir = agyDir(ctx)
    if (statTaken(dir)) return false
    try { if (fs.existsSync(agyPath(ctx))) return true } catch {}
    if (agentDir(dir)) return true
    return onPath(ctx, ['agy'])
  },
  apply() {
    const error = new Error('agy takes the gateway only from its environment (GOOGLE_GEMINI_BASE_URL, GEMINI_API_KEY) and the --settings/--model flags it is started with; its settings.json has no field for either, and Magpie starts it through the shell function `agy` (`magpie agy run`) that a file adapter cannot install. Writing magpie-settings.json alone would leave a plain agy on Google\'s backend or asking for a key')
    error.code = 'ADAPTER_UNSUPPORTED'
    throw error
  },
}

export default agy
