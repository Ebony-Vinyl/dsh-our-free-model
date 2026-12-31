/**
 * Alma, ported from Magpie's internal/agent/alma.go (revision 3bf298e7, MIT).
 *
 * Alma is a desktop chat app that keeps its providers and settings in itself,
 * not in a file magpie can edit: they are reached only while Alma runs, over
 * its local REST API on http://localhost:23001 — GET/POST /api/providers,
 * PUT /api/providers/:id and /api/providers/:id/models, GET/PUT /api/settings
 * (chat.defaultModel, imageGen.model). Magpie's provider there is named
 * magpie, type openai at the gateway's /v1, under the id of Alma's own Magpie
 * preset, and its models are Magpie's whole catalog.
 *
 * None of that can be a file adapter. OFM's journal snapshots files and
 * restores them on disconnect; it has no hook to call an app's API to take a
 * connect back out. Writing Alma's own store directly is not what Go does
 * (only Alma changes it), and a connect that disconnect could not undo would
 * leave Alma on a gateway OFM reports as disconnected. So apply() refuses with
 * ADAPTER_UNSUPPORTED; path and detection are still ported so the row can be
 * shown. Detection has no app inventory to read here, so it takes the same
 * real evidence Go does — the app's bundle/executable, alma-server on PATH —
 * and Alma's data folder, which only Alma makes.
 */
import fs from 'node:fs'
import path from 'node:path'

/** almaAPI is where Alma's API answers while it runs (alma.go). */
export const ALMA_API = 'http://localhost:23001'

const isFile = file => { try { return fs.statSync(file).isFile() } catch { return false } }
const isDir = dir => { try { return fs.statSync(dir).isDirectory() } catch { return false } }

function absoluteEnv(ctx, name) {
  const value = ctx.env?.[name]
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed !== '' && path.isAbsolute(trimmed) ? path.resolve(trimmed) : ''
}

/** userConfigDir is os.UserConfigDir on the context's platform. */
export function userConfigDir(ctx) {
  if (ctx.platform === 'win32') {
    const roaming = absoluteEnv(ctx, 'APPDATA')
    return roaming !== '' ? roaming : path.join(ctx.home, 'AppData', 'Roaming')
  }
  if (ctx.platform === 'darwin') return path.join(ctx.home, 'Library', 'Application Support')
  const xdg = absoluteEnv(ctx, 'XDG_CONFIG_HOME')
  return xdg !== '' ? xdg : path.join(ctx.home, '.config')
}

/**
 * almaDir is where Alma keeps its data once installed and opened: the user
 * config folder's alma; on Linux also ALMA_DATA_DIR or $XDG_DATA_HOME/alma
 * (~/.local/share/alma), where alma-server, Alma without a desktop, keeps it.
 * The first folder there; the first candidate when none is.
 */
export function almaDir(ctx) {
  const config = userConfigDir(ctx)
  const dirs = config === '' ? [] : [path.join(config, 'alma')]
  if (ctx.platform !== 'darwin' && ctx.platform !== 'win32') {
    const data = absoluteEnv(ctx, 'ALMA_DATA_DIR')
    if (data !== '') dirs.push(data)
    const xdg = absoluteEnv(ctx, 'XDG_DATA_HOME')
    dirs.push(xdg !== '' ? path.join(xdg, 'alma') : path.join(ctx.home, '.local', 'share', 'alma'))
  }
  for (const dir of dirs) if (isDir(dir)) return dir
  return dirs[0] ?? ''
}

function onPath(ctx, name) {
  const extensions = ctx.platform === 'win32'
    ? String(ctx.env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  return String(ctx.env?.PATH ?? '').split(path.delimiter).filter(Boolean).some(root =>
    extensions.some(extension => isFile(path.join(root, name + extension))))
}

// almaInstalled is Alma's desktop app as its packages install it: Alma.app
// (com.yetone.alma) on a Mac; Alma\Alma.exe under %LOCALAPPDATA%\Programs on
// Windows (the folder an installer can be moved to is registered under
// electron-builder's guid, which this runtime has no registry reader for);
// /opt/alma or /opt/Alma on Linux, or alma-server on PATH.
export function almaInstalled(ctx) {
  if (ctx.platform === 'darwin') {
    for (const dir of ['/Applications', path.join(ctx.home, 'Applications')]) {
      if (isDir(path.join(dir, 'Alma.app'))) return true
    }
    return false
  }
  if (ctx.platform === 'win32') {
    const local = absoluteEnv(ctx, 'LOCALAPPDATA') || path.join(ctx.home, 'AppData', 'Local')
    return isFile(path.join(local, 'Programs', 'Alma', 'Alma.exe'))
  }
  for (const dir of ['/opt/alma', '/opt/Alma']) {
    if (isFile(path.join(dir, 'alma')) && isFile(path.join(dir, 'resources', 'app.asar'))) return true
  }
  return onPath(ctx, 'alma-server')
}

export const alma = {
  id: 'alma',
  name: 'Alma',
  path() { return ALMA_API },
  detect(ctx) {
    try {
      if (almaInstalled(ctx)) return true
      // Go's Dir, and the one sign here that Alma itself made
      const dir = almaDir(ctx)
      return dir !== '' && isDir(dir)
    } catch {
      return false
    }
  },
  apply() {
    throw Object.assign(new Error(
      'Alma keeps its providers and settings in the app, reached only through its local REST API ' +
      '(http://localhost:23001/api/providers, /api/settings) — alma.go; there is no config file to write, ' +
      'and a connect made over that API could not be undone at disconnect (the journal restores files only)',
    ), { code: 'ADAPTER_UNSUPPORTED' })
  },
}

export default alma
