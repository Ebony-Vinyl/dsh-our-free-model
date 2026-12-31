/**
 * Claude Science, read from Magpie's internal/agent/claudescience.go
 * (revision 3bf298e7, MIT).
 *
 * Claude Science is a daemon (claude-science) that serves its UI on
 * localhost, with a window that attaches to it. The daemon asks Anthropic's
 * Messages API at ANTHROPIC_BASE_URL from its environment, and the app has
 * no setting for that address: Magpie connects it by starting the daemon
 * itself — `stop`, then `serve --detached --no-browser` on the port it was
 * on, with ANTHROPIC_BASE_URL set to the gateway — and by nothing else. No
 * variable is set for the user, no file of the app's is written; the only
 * file Magpie touches is its own note (claude-science.json in Magpie's data
 * folder) of the daemon it started, which is what its row reads as
 * connected. Disconnect stops that daemon and starts it again without the
 * variable. A keeper then restarts it in place of one the app started, and
 * after a reboot, while the note stands.
 *
 * None of that is expressible as a config edit: there is no file to write,
 * the connection lives in a process environment, and it is undone by
 * restarting a daemon, not by restoring bytes. apply() therefore refuses
 * with ADAPTER_UNSUPPORTED. Detection is ported as findScience has it — the
 * Mac app's bundled binary, Windows' per-user Programs folder, the
 * ~/.local/bin installers link it into, else PATH.
 *
 * Missing capability, for docs/research/ports/wave2-a.md: a daemon
 * supervisor (`claude-science status`/`stop`/`serve --detached` with the
 * variable) plus the keeper's restart rules (idle only, never a
 * launchd/systemd-kept daemon, at most three retakes an hour), and Magpie's
 * own note. A file adapter has no hook for either end of a connect.
 */
import fs from 'node:fs'
import path from 'node:path'

const NAMES = ['Claude Science.app']

export function claudeScienceDir(ctx) {
  return path.join(ctx.home, '.claude-science')
}

/** findScience: where claude-science is installed for this home, "" for none. */
export function findScience(ctx) {
  const exe = ctx.platform === 'win32' ? 'claude-science.exe' : 'claude-science'
  const candidates = []
  if (ctx.platform === 'darwin') {
    for (const folder of [path.join('/Applications'), path.join(ctx.home, 'Applications')]) {
      for (const name of NAMES) {
        candidates.push(path.join(folder, name, 'Contents', 'Resources', 'bin', 'claude-science'))
      }
    }
  }
  if (ctx.platform === 'win32') {
    const local = absoluteEnv(ctx, 'LOCALAPPDATA')
    if (local !== '') candidates.push(path.join(local, 'Programs', 'ClaudeScience', 'claude-science.exe'))
    candidates.push(path.join(ctx.home, 'AppData', 'Local', 'Programs', 'ClaudeScience', 'claude-science.exe'))
  }
  candidates.push(path.join(ctx.home, '.local', 'bin', exe))
  for (const candidate of candidates) {
    try { if (fs.statSync(candidate).isFile()) return candidate } catch {}
  }
  const dirs = String(ctx.env?.PATH ?? '').split(path.delimiter).filter(Boolean)
  const extensions = ctx.platform === 'win32'
    ? String(ctx.env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  for (const dir of dirs) {
    for (const extension of extensions) {
      const candidate = path.join(dir, 'claude-science' + extension)
      try { if (fs.statSync(candidate).isFile()) return candidate } catch {}
    }
  }
  return ''
}

function absoluteEnv(ctx, name) {
  const value = ctx.env?.[name]
  return typeof value === 'string' && value !== '' && path.isAbsolute(value) ? value : ''
}

export const claudeScience = {
  id: 'claude-science',
  name: 'Claude Science',
  path() {
    const error = new Error('Claude Science has no config file: its daemon reads ANTHROPIC_BASE_URL from the environment it is started with')
    error.code = 'ADAPTER_PATH_UNAVAILABLE'
    throw error
  },
  detect(ctx) {
    return findScience(ctx) !== ''
  },
  apply() {
    const error = new Error('Claude Science is connected by starting its daemon (claude-science stop; serve --detached) with ANTHROPIC_BASE_URL set, and disconnected by restarting it without the variable; no file of its carries the address, so a file-only connect cannot apply it')
    error.code = 'ADAPTER_UNSUPPORTED'
    throw error
  },
}

export default claudeScience
