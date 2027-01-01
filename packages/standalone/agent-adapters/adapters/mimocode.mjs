/**
 * MiMo Code, ported from Magpie's internal/agent/agents.go (revision
 * 3bf298e7, MIT): mimocode() and mimocodeIn(), which build on
 * openCodeLike().
 *
 * MiMo Code is the CLI and the engine inside Xiaomi MiMo, and both read
 * the same OpenCode-shaped config. `$MIMOCODE_HOME` (absolute) moves it to
 * `$MIMOCODE_HOME/config`; otherwise it is `$XDG_CONFIG_HOME/mimocode`.
 * The file is the first of mimocode.jsonc, mimocode.json and config.json
 * there, and magpie's provider is written exactly as OpenCode's.
 */
import path from 'node:path'
import { buildOpenCodeAdapter, configRoot } from './opencode.mjs'

export function mimocodeDir(ctx) {
  const custom = ctx.env?.MIMOCODE_HOME
  if (typeof custom === 'string' && custom !== '' && path.isAbsolute(custom)) return path.join(custom, 'config')
  return path.join(configRoot(ctx), 'mimocode')
}

export const mimocode = buildOpenCodeAdapter({
  id: 'mimocode',
  name: 'MiMo Code',
  bin: 'mimocode',
  dir: mimocodeDir,
  aliases: ['mimo'],
})

export default mimocode
