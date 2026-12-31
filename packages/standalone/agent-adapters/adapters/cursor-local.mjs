/**
 * Cursor Private Inference, from Magpie's internal/agent/cursorlocal.go,
 * cursorlocal_env_*.go and cursorlocal_installs_windows.go (revision
 * 3bf298e7, MIT).
 *
 * Cursor Private Inference is a build of Cursor whose agent runs on this
 * machine and asks a model endpoint of the user's rather than Cursor's
 * backend. It is installed as Cursor is (same app name, same ~/.cursor) and
 * tells itself apart only by its product.json ("nameShort": "Cursor Private
 * Inference"). Its endpoint comes from a model's own settings, else its Open
 * configuration dialog (kept in the state.vscdb SQLite database regular
 * Cursor shares), else from CURSOR_LOCAL_AGENT_BASE_URL and
 * CURSOR_LOCAL_AGENT_API_KEY.
 *
 * Go writes none of Cursor's files, on purpose: the Open configuration's base
 * URL and key are regular Cursor's override settings too, so writing them
 * would move regular Cursor as well. It sets the two variables in the user's
 * environment instead (the registry's HKCU\Environment plus a
 * WM_SETTINGCHANGE broadcast on Windows, launchctl setenv on macOS,
 * environment.d plus systemctl --user set-environment on Linux), keeps its own
 * marker at <config>/cursor-local.env, and disconnects by clearing both
 * variables.
 *
 * This runtime cannot port that safely: the adapter journal records file
 * snapshots only, so a disconnect could not put back a value the user had in
 * those variables (Go clears them too), and on Windows and macOS the change
 * is a registry write and a launchd call rather than a file. Writing the
 * variables into environment.d alone would wire the app on one platform and
 * not the others. Detection — the app itself, by its product.json — stays
 * usable; a connect refuses with ADAPTER_UNSUPPORTED.
 *
 * Detection follows cursorLocalRoots/findCursorLocal/cursorLocalAt: the app
 * folders per system (Program Files and %LOCALAPPDATA% on Windows, /opt,
 * /usr/share, /usr/lib and the user's folders on Linux, /Applications and
 * ~/Applications on macOS), each entry's product.json, or the downloaded
 * Cursor_Private_Inference-<v>-x86_64.AppImage name. The installed-programs
 * registry list (cursorLocalInstalls) is not read: it only widens the same
 * evidence to a folder the installer picked.
 */
import fs from 'node:fs'
import path from 'node:path'

const NAME = 'Cursor Private Inference'

function isFile(file) {
  try { return fs.statSync(file).isFile() } catch { return false }
}

/** roots: the folders apps are installed in, cursorLocalRoots. */
function roots(ctx) {
  if (ctx.platform === 'darwin') {
    return [path.join('/Applications'), path.join(ctx.home, 'Applications')]
  }
  if (ctx.platform === 'win32') {
    const out = []
    for (const dir of [String(ctx.env?.LOCALAPPDATA ?? ''), String(ctx.env?.ProgramFiles ?? '')]) {
      if (dir === '' || !path.isAbsolute(dir)) continue
      out.push(path.join(dir, 'Programs'), dir)
    }
    return out
  }
  return [
    '/opt', '/usr/share', '/usr/lib',
    path.join(ctx.home, '.local', 'share'),
    path.join(ctx.home, 'Applications'),
    path.join(ctx.home, '.local', 'bin'),
    path.join(ctx.home, 'bin'),
    path.join(ctx.home, 'Downloads'),
    ctx.home,
  ]
}

function product(resources) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(resources, 'product.json'), 'utf8'))
    if (!value || typeof value !== 'object') return null
    const nameShort = typeof value.nameShort === 'string' ? value.nameShort.trim() : ''
    return nameShort.toLowerCase() === NAME.toLowerCase() ? value : null
  } catch {
    return null
  }
}

/** appImage: the build's AppImage as it is downloaded, regular Cursor's isn't. */
function appImage(name) {
  const lower = name.toLowerCase()
  if (!lower.endsWith('.appimage')) return false
  return lower.replace(/[_\-\s]/g, '').startsWith('cursorprivateinference')
}

/** at: the build installed at dir (cursorLocalAt); true when dir is it. */
function at(dir) {
  const name = path.basename(dir)
  if (name.endsWith('.app')) {
    return product(path.join(dir, 'Contents', 'Resources', 'app')) !== null
  }
  if (appImage(name) && isFile(dir)) return true
  return product(path.join(dir, 'resources', 'app')) !== null
}

export function findCursorLocal(ctx) {
  for (const root of roots(ctx)) {
    let entries
    try { entries = fs.readdirSync(root) } catch { continue }
    for (const entry of entries) {
      if (at(path.join(root, entry))) return true
    }
  }
  return false
}

const unsupported = () => {
  const error = new Error('cursor-local: cursorlocal.go writes no Cursor file — it sets CURSOR_LOCAL_AGENT_BASE_URL and CURSOR_LOCAL_AGENT_API_KEY in the user\'s environment (HKCU\\Environment on Windows, launchctl on macOS, environment.d on Linux) — and this runtime\'s journal restores files only, so a disconnect could not put the user\'s own values back')
  error.code = 'ADAPTER_UNSUPPORTED'
  throw error
}

export const cursorLocal = {
  id: 'cursor-local',
  name: NAME,
  path() { unsupported() },
  detect(ctx) {
    try { return findCursorLocal(ctx) } catch { return false }
  },
  apply() { unsupported() },
}

export default cursorLocal
