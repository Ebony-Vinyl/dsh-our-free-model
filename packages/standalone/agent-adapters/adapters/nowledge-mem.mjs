/**
 * Nowledge Mem, read from Magpie's internal/agent/nowledgemem.go (revision
 * 3bf298e7, MIT). Detection and the config path are ported; the connect is
 * refused.
 *
 * Nowledge Mem (a Tauri app, co.nowledge.mem.desktop) keeps its AI providers
 * in remote_llm.json in its config folder (~/Library/Application Support/
 * co.nowledge.mem.desktop on a Mac, %APPDATA%\co.nowledge.mem.desktop on
 * Windows, the XDG config folder on Linux; $NMEM_APP_CONFIG_DIR), "each key
 * encrypted there (api_key_enc and api_key_nonce), so the file is never
 * written by magpie" (nowledgemem.go). Mem's backend, nmem-server, changes
 * it through its HTTP API on 127.0.0.1:14242 ($NMEM_API_URL):
 *
 *	GET  /remote-llm/config          enabled, active_provider, providers{id:…}
 *	POST /remote-llm/config          saves a provider and makes it active
 *	POST /remote-llm/activate        {provider}
 *	POST /remote-llm/provider/remove {provider}
 *	POST /remote-llm/enabled         {enabled}
 *
 * Picking a Magpie model there saves the provider "magpie" (Mem 0.10's own
 * type) at the gateway's /v1 with that model, turns Mem's AI on, and stashes
 * what Mem had (its active provider, whether the AI was on, a "magpie" the
 * user had made) so stepping out puts it back.
 *
 * This runtime has no synchronous HTTP client and no stash: apply returns
 * before a promise resolves, and the journal restores files only, so a
 * provider saved through Mem's API could not be put back by disconnect.
 * Writing remote_llm.json by hand would have to invent the encrypted key
 * fields Mem reads. The connect therefore throws ADAPTER_UNSUPPORTED, with
 * the evidence in docs/research/ports/wave3-c.md.
 */
import fs from 'node:fs'
import path from 'node:path'

const unsupported = () => {
  throw Object.assign(new Error(
    "nowledge-mem: Mem's providers are saved through its backend API (POST /remote-llm/config on 127.0.0.1:14242) because remote_llm.json holds each key encrypted, so no file-only connect can apply the model",
  ), { code: 'ADAPTER_UNSUPPORTED' })
}

const BUNDLE = 'co.nowledge.mem.desktop'

function isDirectory(target) {
  try { return fs.statSync(target).isDirectory() } catch { return false }
}

function absolute(value) {
  return typeof value === 'string' && value !== '' && path.isAbsolute(value)
}

// memConfigDir is $NMEM_APP_CONFIG_DIR when it is an absolute path, else
// the app's folder in the system's config folder.
export function memConfigDir(ctx) {
  const raw = String(ctx.env?.NMEM_APP_CONFIG_DIR ?? '').trim()
  if (raw !== '' && absolute(raw)) return raw
  if (ctx.platform === 'darwin') return path.join(ctx.home, 'Library', 'Application Support', BUNDLE)
  if (ctx.platform === 'win32') {
    const appData = ctx.env?.APPDATA
    if (absolute(appData)) return path.join(appData, BUNDLE)
    return path.join(ctx.home, 'AppData', 'Roaming', BUNDLE)
  }
  const xdg = ctx.env?.XDG_CONFIG_HOME
  const config = absolute(xdg) ? xdg : path.join(ctx.home, '.config')
  return path.join(config, BUNDLE)
}

export function memConfigPath(ctx) {
  return path.join(memConfigDir(ctx), 'remote_llm.json')
}

// memApp is Nowledge Mem's bundle (0.10.121: Nowledge Mem.app); its config
// folder exists only once it has been opened.
function memApp(ctx) {
  if (ctx.platform !== 'darwin') return false
  const folders = ['/Applications', path.join(ctx.home, 'Applications')]
  return folders.some(folder => isDirectory(path.join(folder, 'Nowledge Mem.app')))
}

export const nowledgeMem = {
  id: 'nowledge-mem',
  name: 'Nowledge Mem',
  format: 'json',
  path: memConfigPath,
  detect(ctx) {
    try { if (isDirectory(memConfigDir(ctx))) return true } catch { return false }
    return memApp(ctx)
  },
  apply() {
    unsupported()
  },
}

export default nowledgeMem
