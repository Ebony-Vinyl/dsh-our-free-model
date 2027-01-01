/**
 * Kiro Crew (kirodotdev/KiroCrew), ported from Magpie's
 * internal/agent/kirocrew.go (revision 3bf298e7, MIT) — detection and paths
 * only: connect is refused, with the reason below.
 *
 * Kiro Crew runs every session on a harness (an ACP agent it starts), so it
 * has no provider, base URL or key field of its own: what Go sets is
 * `agent.acp_backend` in $KIROCREW_HOME/config.json (else ~/.kiro/crew),
 * and only to a harness that is *already connected to magpie* — Codex,
 * Claude Code, OpenCode, Pi or Goose — whose own config then sends its
 * requests to the gateway. When the harness it runs is not one of magpie's,
 * Go picks the first harness connected to magpie and connects that agent
 * itself (kiroCrewJoin, which writes the harness agent's own config and
 * stashes what it had), and Disconnect takes it off again only when that
 * connect is what put it on.
 *
 * Neither half of that is available here: this runtime's connect() hands an
 * adapter only {home, env, platform, gateway, model} — no other adapter's
 * connected state and no way to write one — so "is Codex connected to
 * magpie" cannot be answered, and a harness picked without that answer would
 * point new Kiro Crew sessions at an agent that may not reach the gateway.
 * Writing `agent.acp_backend` to something else would also be inventing a
 * value the port cannot verify (spec rule 1: no endpoint field, no write).
 * So apply() throws ADAPTER_UNSUPPORTED; path() and detect() are kept, as
 * the adapter is still listed where Kiro Crew is installed.
 */
import fs from 'node:fs'
import path from 'node:path'

const fail = message => {
  throw Object.assign(new Error(message), { code: 'ADAPTER_UNSUPPORTED' })
}

function isFile(target) {
  try { return fs.statSync(target).isFile() } catch { return false }
}

function isDir(target) {
  try { return fs.statSync(target).isDirectory() } catch { return false }
}

function onPath(ctx, bin) {
  const dirs = String(ctx.env?.PATH ?? '').split(path.delimiter).filter(Boolean)
  const extensions = ctx.platform === 'win32'
    ? String(ctx.env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  for (const dir of dirs) {
    for (const extension of extensions) {
      try { if (fs.statSync(path.join(dir, bin + extension)).isFile()) return true } catch {}
    }
  }
  return false
}

// kiroCrewUnsafe is a home Kiro Crew refuses (_is_unsafe_home): a root, or a
// folder in /usr, /System or /etc (/private/etc, as a Mac resolves it).
function unsafe(target, platform) {
  const clean = path.resolve(target)
  if (path.dirname(clean) === clean) return true
  if (platform === 'win32') return false
  for (const dir of ['/usr', '/System', '/etc', '/private/etc']) {
    if (clean === dir || clean.startsWith(`${dir}/`)) return true
  }
  return false
}

// kiroCrewHome is $KIROCREW_HOME (a leading ~ expanded, symlinks resolved,
// a root or a system folder refused), else ~/.kiro/crew (config/paths.py).
export function kiroCrewHome(ctx) {
  const override = ctx.env?.KIROCREW_HOME
  if (typeof override === 'string' && override !== '') {
    let value = override
    if (value.startsWith('~') && (value.length === 1 || value[1] === '/' || value[1] === path.sep)) {
      value = path.join(ctx.home, value.slice(1))
    }
    const resolved = path.resolve(value)
    let real = resolved
    try { real = fs.realpathSync(resolved) } catch {}
    if (!unsafe(real, ctx.platform)) return real
  }
  return path.join(ctx.home, '.kiro', 'crew')
}

export function kiroCrewPath(ctx) {
  return path.join(kiroCrewHome(ctx), 'config.json')
}

// kiroCrewApp is Kiro Crew's macOS bundle (com.amazon.kiro.crew), installed
// under either of the names it has had.
function kiroCrewApp(ctx) {
  if (ctx.platform !== 'darwin') return false
  for (const root of ['/Applications', path.join(ctx.home, 'Applications')]) {
    for (const name of ['KiroCrew.app', 'Kiro Crew.app']) {
      const bundle = path.join(root, name)
      if (!isDir(bundle)) continue
      let text
      try { text = fs.readFileSync(path.join(bundle, 'Contents', 'Info.plist'), 'utf8') } catch { continue }
      const match = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(text)
      if (!match || match[1].trim() === 'com.amazon.kiro.crew') return true
    }
  }
  return false
}

export const kiroCrew = {
  id: 'kirocrew', name: 'Kiro Crew', format: 'json',
  path: kiroCrewPath,
  // its settings, its app, its command, or its own .venv's (Go also accepts
  // the app's Copy on a Mac); never ~/.kiro alone, which is Kiro's and
  // kiro-cli's
  detect(ctx) {
    if (isFile(kiroCrewPath(ctx))) return true
    if (kiroCrewApp(ctx)) return true
    if (onPath(ctx, 'kirocrew')) return true
    if (isFile(path.join(ctx.home, '.kirocrew-app', '.venv', 'bin', 'kirocrew'))) return true
    return ctx.platform === 'win32' &&
      isFile(path.join(ctx.home, '.kirocrew-app', '.venv', 'Scripts', 'kirocrew.exe'))
  },
  apply() {
    fail('Kiro Crew has no provider, base URL or key of its own: magpie sets which harness it runs (agent.acp_backend), and only to a harness already connected to magpie. This runtime gives an adapter no other adapter\'s state and no way to connect one, so there is nothing here magpie can safely set')
  },
}

export default kiroCrew
