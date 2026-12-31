/**
 * PenguinHarness (Prism-Shadow/penguin-harness, the penguin command), read
 * from Magpie's internal/agent/penguin.go (revision 3bf298e7, MIT).
 *
 * Each Project keeps one TOML file under $PENGUIN_HOME (else
 * ~/.penguin/data): <root>/<$PENGUIN_PROJECT_ID or default_project>/
 * .project_config.toml. Magpie writes [providers.magpie] (base_url,
 * client_type "openai-responses", api_key), one [[models]] array entry per
 * model, and default_model = { provider = "magpie", model_id = ... }.
 *
 * The write is refused: penguin's schema needs [[models]] array-of-tables
 * entries (penguin.go's edit.SetTOMLArrayTables), and the shared bounded TOML
 * editor (packages/local-hub/agents/formats.mjs parseToml) rejects [[...]]
 * with CONFIG_UNSUPPORTED_SYNTAX rather than guessing it. A default_model
 * naming no [[models]] entry is refused by Penguin, so a connect that wrote
 * only [providers.magpie] and default_model would leave a project that no
 * longer loads. Writing a second TOML parser inside an adapter, over a file
 * that also holds the user's API keys and command policy, is not a safe port.
 * Detection and the path stay usable; the missing capability is recorded in
 * docs/research/ports/batch-e.md.
 */
import fs from 'node:fs'
import path from 'node:path'

const unsupported = () => {
  const error = new Error('penguin: .project_config.toml needs [[models]] array tables and a default_model naming one; the bounded TOML editor rejects [[...]], so no safe connect exists')
  error.code = 'ADAPTER_UNSUPPORTED'
  throw error
}

function fail(code) { throw Object.assign(new Error(code), { code }) }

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

// penguinRoot is core's resolveRoot: $PENGUIN_HOME, else ~/.penguin/data. A
// relative PENGUIN_HOME is refused rather than resolved against the cwd.
export function penguinRoot(ctx) {
  const override = ctx.env?.PENGUIN_HOME
  if (typeof override === 'string' && override !== '') {
    if (!path.isAbsolute(override)) fail('ADAPTER_PATH_UNAVAILABLE')
    return override
  }
  return path.join(ctx.home, '.penguin', 'data')
}

// penguinProject is client.ts's: $PENGUIN_PROJECT_ID when it names a folder
// of the root (no separators, not . or ..), else default_project.
export function penguinProject(ctx) {
  const value = String(ctx.env?.PENGUIN_PROJECT_ID ?? '').trim()
  if (value !== '' && value !== '.' && value !== '..' && !/[\\/]/.test(value)) return value
  return 'default_project'
}

export function penguinPath(ctx) {
  return path.join(penguinRoot(ctx), penguinProject(ctx), '.project_config.toml')
}

export const penguin = {
  id: 'penguin',
  name: 'PenguinHarness',
  path: penguinPath,
  detect(ctx) {
    let file
    let root
    try {
      file = penguinPath(ctx)
      root = penguinRoot(ctx)
    } catch {
      return false
    }
    if (isFile(file)) return true
    // penguin.go's Dir is the data root's parent; a ~/.penguin with anything
    // in it (data/, logs/) is the agent's own folder, as agentDir decides.
    if (agentDir(path.dirname(root))) return true
    return findOnPath(ctx, 'penguin') !== ''
  },
  apply() { unsupported() },
}

export default penguin
