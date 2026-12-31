/**
 * Shelley (boldsoftware/shelley, "a coding agent for exe.dev"), ported from
 * Magpie's internal/agent/shelley.go (revision 3bf298e7, MIT).
 *
 * Shelley is a web app `shelley serve` runs. Its custom models and profiles
 * live in its own database (shelley.db wherever -db says), and magpie changes
 * them only through the API Shelley serves on the Unix socket it opens for its
 * CLI: $SHELLEY_SOCKET, else $XDG_CONFIG_HOME/shelley/shelley.sock
 * (~/.config/shelley). Magpie's models there are custom models of type openai
 * at the gateway's /v1, one per model picked, each with Shelley's own key; the
 * default profile's model and thinking level are set to one of them and put
 * back on disconnect.
 *
 * That state is app-owned and socket-reached, not a file: OFM's journal
 * restores files only and has no hook to call Shelley's API at disconnect, and
 * writing Shelley's database directly is not what Go does. A connect that
 * could not be taken back out would leave Shelley on models OFM reports as
 * disconnected, so apply() refuses with ADAPTER_UNSUPPORTED. Path (the socket)
 * and detection are still ported.
 */
import fs from 'node:fs'
import path from 'node:path'

const isFile = file => { try { return fs.statSync(file).isFile() } catch { return false } }
const isDir = dir => { try { return fs.statSync(dir).isDirectory() } catch { return false } }
// Go's statKind counts any entry, and a socket is not a regular file
const exists = file => { try { fs.statSync(file); return true } catch { return false } }

function absoluteEnv(ctx, name) {
  const value = ctx.env?.[name]
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed !== '' && path.isAbsolute(trimmed) ? path.resolve(trimmed) : ''
}

/** shelleyDir is where Shelley's socket is: $XDG_CONFIG_HOME/shelley, else
 * ~/.config/shelley (on a Mac too). */
export function shelleyDir(ctx) {
  const xdg = absoluteEnv(ctx, 'XDG_CONFIG_HOME')
  return xdg !== '' ? path.join(xdg, 'shelley') : path.join(ctx.home, '.config', 'shelley')
}

/** shelleySocket is the socket Shelley's CLI reads: $SHELLEY_SOCKET, else
 * shelley.sock in its config folder (shelley-2.sock … when a second server
 * took the first, which magpie tries in turn). */
export function shelleySocket(ctx) {
  return absoluteEnv(ctx, 'SHELLEY_SOCKET') || path.join(shelleyDir(ctx), 'shelley.sock')
}

function agentDir(dir) {
  let stat
  try { stat = fs.statSync(dir) } catch { return false }
  if (!stat.isDirectory()) return false
  let entries
  try { entries = fs.readdirSync(dir) } catch { return true }
  return entries.length === 0 || entries.some(name => name !== 'skills' && name !== '.DS_Store')
}

function onPath(ctx, name) {
  const extensions = ctx.platform === 'win32'
    ? String(ctx.env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  return String(ctx.env?.PATH ?? '').split(path.delimiter).filter(Boolean).some(root =>
    extensions.some(extension => isFile(path.join(root, name + extension))))
}

export const shelley = {
  id: 'shelley',
  name: 'Shelley',
  path(ctx) {
    return shelleySocket(ctx)
  },
  detect(ctx) {
    try {
      if (exists(shelleySocket(ctx))) return true
      if (agentDir(shelleyDir(ctx))) return true
      return onPath(ctx, 'shelley')
    } catch {
      return false
    }
  },
  apply() {
    throw Object.assign(new Error(
      'Shelley keeps its custom models and profiles in its own database, changed only through the API on its ' +
      'Unix socket ($SHELLEY_SOCKET, ~/.config/shelley/shelley.sock) — shelley.go; there is no config file, ' +
      'and this runtime has no socket/API undo at disconnect (the journal restores files only)',
    ), { code: 'ADAPTER_UNSUPPORTED' })
  },
}

export default shelley
