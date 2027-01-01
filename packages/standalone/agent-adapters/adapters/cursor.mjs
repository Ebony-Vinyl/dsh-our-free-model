/**
 * Cursor CLI, from Magpie's internal/agent/agents.go, func cursor (revision
 * 3bf298e7, MIT).
 *
 * Go's cursor row writes only the model a session starts on, into
 * ~/.cursor/cli-config.json: model.modelId, model.displayModelId,
 * model.displayName and hasChangedDefaultModel. The file has no base URL and
 * no key field — Cursor CLI reaches Cursor's own backend and takes no
 * provider of the user's — so nothing in this source tree can point it at the
 * gateway, and Go wires no provider for it either (its row has no endpoint,
 * no Sync and no Check, only the model field and an "auto" option).
 *
 * Writing the model alone would name a model Cursor cannot reach through OFM
 * and leave the CLI on Cursor's backend, so a connect refuses with
 * ADAPTER_UNSUPPORTED rather than writing half a wiring. Detection and the
 * path stay usable, as the row still is in the client's list.
 *
 * Detection is Go's: cli-config.json, or the cursor-agent command on PATH.
 * ~/.cursor alone says nothing of the CLI — the Cursor editor makes that
 * folder (argv.json, extensions, mcp.json, projects) with no cursor-agent
 * anywhere (dirShared).
 */
import fs from 'node:fs'
import path from 'node:path'

function isFile(file) {
  try { return fs.statSync(file).isFile() } catch { return false }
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

const unsupported = () => {
  const error = new Error('cursor: internal/agent/agents.go func cursor writes only model.modelId/displayModelId/displayName and hasChangedDefaultModel into ~/.cursor/cli-config.json; the file has no base URL or API key field, so Cursor CLI cannot be pointed at a provider of the user\'s')
  error.code = 'ADAPTER_UNSUPPORTED'
  throw error
}

export function cursorPath(ctx) {
  return path.join(ctx.home, '.cursor', 'cli-config.json')
}

export const cursor = {
  id: 'cursor',
  name: 'Cursor CLI',
  format: 'json',
  path: cursorPath,
  detect(ctx) {
    if (statTaken(path.join(ctx.home, '.cursor'))) return false
    if (isFile(cursorPath(ctx))) return true
    return onPath(ctx, ['cursor-agent'])
  },
  apply() { unsupported() },
}

export default cursor
