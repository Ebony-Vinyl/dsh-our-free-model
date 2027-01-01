/**
 * Aside, read from Magpie's internal/agent/aside.go, aside_native.go and
 * aside_account.go (revision 3bf298e7, MIT).
 *
 * Aside keeps one folder per account, ~/.aside/u/<id>, each with settings.json
 * (defaultModel, modelCategories, imageGenerationModel) and models.json
 * (providers). Which account is in use is ~/.aside/accounts.json's
 * currentAccountId; Magpie follows it when it names an existing folder, else
 * u0 (asideChoice). models.json gets providers.magpie with the gateway's /v1,
 * its key and the model list (piBlockKept).
 *
 * The write is refused: Aside's model selections are changed through its own
 * runtime — aside_native.go runs `aside repl --account <id> --host local`
 * expressions and only confirms a change when the runtime echoes it back
 * (asideSet, setSetting). settings.json is Aside's saved state; Magpie never
 * writes it directly (execute restores settings through the runtime and only
 * writes models.json byte-wise). A file-only connect cannot set defaultModel,
 * so writing providers.magpie alone would leave a provider the user cannot
 * select. This port keeps detection and the account path, and records the
 * missing native bridge in docs/research/ports/batch-e.md.
 */
import fs from 'node:fs'
import path from 'node:path'

const unsupported = () => {
  const error = new Error('aside: defaultModel and the role selections live in Aside\'s runtime (aside repl, aside_native.go), not in a file Magpie may write; no file-only connect can apply the model')
  error.code = 'ADAPTER_UNSUPPORTED'
  throw error
}

function isFile(file) {
  try { return fs.statSync(file).isFile() } catch { return false }
}

function isDirectory(target) {
  try { return fs.statSync(target).isDirectory() } catch { return false }
}

const LEFTOVER = new Set(['logs', 'log', 'debug', 'diagnostics', 'cache'])

function agentDir(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    return isDirectory(dir)
  }
  if (entries.length === 0) return true
  return entries.some(entry => {
    const name = entry.name
    if (name === 'skills' || name === '.DS_Store') return false
    return !(entry.isDirectory() && LEFTOVER.has(name.toLowerCase()))
  })
}

function findOnPath(ctx, bin) {
  const dirs = String(ctx.env?.PATH ?? '').split(path.delimiter).filter(Boolean)
  const extensions = ctx.platform === 'win32'
    ? String(ctx.env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  for (const dir of dirs) {
    for (const extension of extensions) {
      const candidate = path.join(dir, bin + extension)
      try { if (fs.statSync(candidate).isFile()) return candidate } catch {}
    }
  }
  return ''
}

// asideID reads an id as Aside writes it (1) or as typed ("u1", "1").
function asideId(raw) {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) return raw
  if (typeof raw === 'string') {
    const text = raw.trim().replace(/^u/, '')
    if (/^\d+$/.test(text)) return Number(text)
  }
  return null
}

// asideChoice follows aside_account.go: the active account when accounts.json
// names one and its folder exists, else u0. Magpie's own pick
// (aside-account.json in its data dir) is not part of this adapter's context.
export function asideAccount(ctx) {
  const accounts = path.join(ctx.home, '.aside', 'accounts.json')
  try {
    const parsed = JSON.parse(fs.readFileSync(accounts, 'utf8'))
    const id = asideId(parsed?.currentAccountId)
    if (id !== null && isDirectory(path.join(ctx.home, '.aside', 'u', String(id)))) return id
  } catch {}
  return 0
}

export function asidePath(ctx) {
  return path.join(ctx.home, '.aside', 'u', String(asideAccount(ctx)), 'settings.json')
}

export const aside = {
  id: 'aside',
  name: 'Aside',
  path: asidePath,
  detect(ctx) {
    let file
    try { file = asidePath(ctx) } catch { return false }
    if (isFile(file)) return true
    if (agentDir(path.join(ctx.home, '.aside'))) return true
    return findOnPath(ctx, 'aside') !== ''
  },
  apply() { unsupported() },
}

export default aside
