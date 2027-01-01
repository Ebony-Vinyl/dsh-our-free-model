/**
 * Kun, read from Magpie's internal/agent/kun.go (revision 3bf298e7, MIT).
 * Detection and the registry path are ported; the connect is refused.
 *
 * Kun is a local-first AI workbench (a desktop app and a `kun` TUI, both
 * clients of `kun serve`). Its providers come from the runtime's registry,
 * model-connections.v2.json in its data folder ($KUN_DATA_DIR when that is
 * an absolute path, else ~/.kun/data; kun/src/cli/kun-data-dir.ts at
 * v0.4.5), and "The registry is the authority; the desktop's
 * kun-settings.json and the runtime's snapshots are projections of it, and a
 * connection's key lives in Kun's protected credential store under a
 * reference, so a connection can't be written into a file by hand" (kun.go).
 *
 * Magpie adds and removes its connection as Kun's Settings > Providers and
 * its `kun provider` CLI do, through the runtime's admin API while Kun runs:
 * runtime.json's baseUrl and runtimeToken as a bearer, then
 * GET /v1/model-connections, POST /v1/model-connections/connect,
 * PATCH /v1/model-connections/:id, POST /v1/model-connections/select and
 * DELETE /v1/model-connections/:id, with the default Kun had put back before
 * its connection is removed (a provider-config transaction when the default
 * names Magpie's connection, which Kun refuses to delete).
 *
 * This runtime has no synchronous HTTP client and no stash: apply returns
 * before a promise resolves, and the journal restores files only, so a
 * connection added through Kun's API could not be removed by disconnect.
 * The connect therefore throws ADAPTER_UNSUPPORTED, with the evidence in
 * docs/research/ports/wave3-c.md.
 */
import fs from 'node:fs'
import path from 'node:path'

const unsupported = () => {
  throw Object.assign(new Error(
    "kun: providers are added through Kun's running runtime (runtime.json's admin API, POST /v1/model-connections/connect) because each connection's key lives in Kun's protected store, not in model-connections.v2.json",
  ), { code: 'ADAPTER_UNSUPPORTED' })
}

function isDirectory(target) {
  try { return fs.statSync(target).isDirectory() } catch { return false }
}

function isFile(target) {
  try { return fs.statSync(target).isFile() } catch { return false }
}

function absolute(value) {
  return typeof value === 'string' && value !== '' && path.isAbsolute(value)
}

// kunDataDir is $KUN_DATA_DIR when it is an absolute path, else ~/.kun/data.
export function kunDataDir(ctx) {
  const raw = String(ctx.env?.KUN_DATA_DIR ?? '').trim()
  if (raw !== '' && absolute(raw)) return path.resolve(raw)
  return path.join(ctx.home, '.kun', 'data')
}

export function kunRegistryPath(ctx) {
  return path.join(kunDataDir(ctx), 'model-connections.v2.json')
}

// kunApp is Kun's desktop app (electron-builder.config.cjs, 0.4.5: appId
// com.xingyuzhong.deepseekgui, productName Kun): Kun.app on a Mac, a per-user
// NSIS install under %LOCALAPPDATA%\Programs\Kun on Windows, /opt/Kun on
// Linux.
function kunApp(ctx) {
  if (ctx.platform === 'darwin') {
    const folders = ['/Applications', path.join(ctx.home, 'Applications')]
    if (folders.some(folder => isDirectory(path.join(folder, 'Kun.app')))) return true
  }
  if (ctx.platform === 'win32') {
    const local = ctx.env?.LOCALAPPDATA
    if (typeof local === 'string' && local !== '' && isFile(path.join(local, 'Programs', 'Kun', 'Kun.exe'))) return true
  }
  if (ctx.platform === 'linux' && isDirectory('/opt/Kun')) return true
  return false
}

export const kun = {
  id: 'kun',
  name: 'Kun',
  format: 'json',
  path: kunRegistryPath,
  detect(ctx) {
    try { if (isDirectory(kunDataDir(ctx))) return true } catch { return false }
    return kunApp(ctx)
  },
  apply() {
    unsupported()
  },
}

export default kun
