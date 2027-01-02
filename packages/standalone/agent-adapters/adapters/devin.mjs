/**
 * Devin, ported from Magpie's internal/agent/devin.go (revision 3bf298e7,
 * MIT). Devin keeps its settings in ~/.config/devin/config.json
 * (%APPDATA%\devin on Windows), the model under agent.model.
 *
 * Refused with ADAPTER_UNSUPPORTED, on the Go source: Devin has no endpoint
 * magpie can stand in for. Its models are its own families, listed by
 * `devin models list --format json` (provider.DevinFamilies) and offered as
 * the provider offers them; the config holds a family id with a variant suffix
 * for the effort, and nothing else — no base URL, no API-key environment, no
 * provider entry (devin.go writes only agent.model through jsonGet/jsonSet,
 * and its two fields are the model and the effort read off that id). Writing a
 * gateway address there would be inventing a field Devin does not read.
 *
 * Path and detection are still ported so the row can be shown as present.
 */
import fs from 'node:fs'
import path from 'node:path'

export function devinDir(ctx) {
  if (ctx.platform === 'win32') {
    const appData = ctx.env?.APPDATA
    if (typeof appData === 'string' && appData.trim() !== '') return path.join(path.resolve(appData), 'devin')
  }
  const xdg = ctx.env?.XDG_CONFIG_HOME
  const config = typeof xdg === 'string' && xdg.trim() !== '' ? path.resolve(xdg) : path.join(ctx.home, '.config')
  return path.join(config, 'devin')
}

export const devin = {
  id: 'devin',
  name: 'Devin',
  format: 'json',
  path(ctx) {
    return path.join(devinDir(ctx), 'config.json')
  },
  detect(ctx) {
    try { if (fs.statSync(path.join(devinDir(ctx), 'config.json')).isFile()) return true } catch {}
    const dirs = String(ctx.env?.PATH ?? '').split(path.delimiter).filter(Boolean)
    const extensions = ctx.platform === 'win32'
      ? String(ctx.env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
      : ['']
    for (const root of dirs) {
      for (const extension of extensions) {
        try { if (fs.statSync(path.join(root, `devin${extension}`)).isFile()) return true } catch {}
      }
    }
    return false
  },
  apply() {
    throw Object.assign(new Error('ADAPTER_UNSUPPORTED'), { code: 'ADAPTER_UNSUPPORTED' })
  },
}

export default devin
