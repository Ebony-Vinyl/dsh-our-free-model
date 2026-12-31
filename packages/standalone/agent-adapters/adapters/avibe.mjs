/**
 * Avibe, read from Magpie's internal/agent/avibe.go (revision 3bf298e7,
 * MIT). Detection and the config path are ported; the connect is refused.
 *
 * Avibe (avibe-bot/avibe, the avibe-os package and its `vibe` CLI) is a
 * local agent OS whose Vibey, Claude Code, Codex and OpenCode all take their
 * models from its Model Hub, a gateway of its own (CLIProxyAPI). Its home is
 * $AVIBE_HOME, else ~/.avibe, else the ~/.vibe_remote of an Avibe before
 * 3.0 (config/paths.py); the sources are model_hub.sources in
 * config/config.json there, and Magpie is one source, "magpie": an API-key
 * source of the custom vendor at the gateway's /v1, spoken to as chat
 * completions.
 *
 * Go never writes that file: "A source can't be written into config.json by
 * hand: each is checked whole, its key lives in the Model Hub's store under
 * a credential_ref, and Avibe adds it to its agents' route chains as it is
 * added" (avibe.go). Magpie adds and removes the source through Avibe's
 * internal API while Avibe runs — POST /internal/model-hub
 * {"operation":"create_source"|"delete_source"|"refresh_source"} on
 * state/dispatch.sock, or on Windows the loopback port in
 * runtime/control-ipc/endpoint.json with its bearer token
 * (core/control_ipc.py) — and keeps the source id it got in Magpie's stash.
 *
 * This runtime has no synchronous HTTP client and no stash of its own: an
 * adapter `apply` returns before any promise resolves, and the journal only
 * restores files, so a source created through Avibe could not be removed by
 * disconnect. Writing a source into config.json instead would leave a key
 * Avibe never sealed and routes Avibe never rebuilt, which is why Go calls
 * it impossible. The connect therefore throws ADAPTER_UNSUPPORTED, and
 * docs/research/ports/wave3-c.md records the evidence.
 */
import fs from 'node:fs'
import path from 'node:path'

const unsupported = () => {
  throw Object.assign(new Error(
    "avibe: a model source exists only in Avibe's running Model Hub (POST /internal/model-hub; key sealed in its store, route chains rewritten), so it cannot be written into config/config.json by hand",
  ), { code: 'ADAPTER_UNSUPPORTED' })
}

function isDirectory(target) {
  try { return fs.statSync(target).isDirectory() } catch { return false }
}

function absolute(value) {
  return typeof value === 'string' && value !== '' && path.isAbsolute(value)
}

// avibeHome is $AVIBE_HOME ("~" resolved against the home folder, else an
// absolute path), else ~/.avibe, else ~/.vibe_remote when an Avibe from
// before the move is there (paths.py's get_vibe_remote_dir).
export function avibeHome(ctx) {
  const raw = String(ctx.env?.AVIBE_HOME ?? '').trim()
  if (raw !== '') {
    if (raw === '~') return path.resolve(ctx.home)
    if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.resolve(ctx.home, raw.slice(2))
    if (absolute(raw)) return path.resolve(raw)
  }
  const modern = path.join(ctx.home, '.avibe')
  let present = true
  try { fs.lstatSync(modern) } catch { present = false }
  if (!present) {
    const legacy = path.join(ctx.home, '.vibe_remote')
    if (isDirectory(legacy)) return legacy
  }
  return modern
}

export function avibeConfigPath(ctx) {
  return path.join(avibeHome(ctx), 'config', 'config.json')
}

export const avibe = {
  id: 'avibe',
  name: 'Avibe',
  format: 'json',
  path: avibeConfigPath,
  detect(ctx) {
    try { return isDirectory(avibeHome(ctx)) } catch { return false }
  },
  apply() {
    unsupported()
  },
}

export default avibe
