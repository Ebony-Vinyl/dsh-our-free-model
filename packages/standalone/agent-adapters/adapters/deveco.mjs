/**
 * DevEco Code, ported from Magpie's internal/agent/agents.go (revision
 * 3bf298e7, MIT): deveco() and devecoDir(), which build on openCodeLike().
 *
 * DevEco Code is Huawei's OpenCode fork for HarmonyOS. It keeps OpenCode's
 * config shape in `$XDG_CONFIG_HOME/deveco`, merging config.json,
 * deveco.json and deveco.jsonc (loadGlobal); `$DEVECO_CONFIG_DIR`
 * (absolute) replaces that folder. The file magpie writes is the first of
 * deveco.jsonc, deveco.json and config.json there, and its key names the
 * agent (openCodeKeyAt: DevEco still sends OpenCode's User-Agent from parts
 * of its code); this port uses the gateway key OFM hands it.
 */
import path from 'node:path'
import { buildOpenCodeAdapter, configRoot } from './opencode.mjs'

export function devecoDir(ctx) {
  const custom = ctx.env?.DEVECO_CONFIG_DIR
  if (typeof custom === 'string' && custom.trim() !== '' && path.isAbsolute(custom.trim())) {
    return path.normalize(custom.trim())
  }
  return path.join(configRoot(ctx), 'deveco')
}

export const deveco = buildOpenCodeAdapter({
  id: 'deveco',
  name: 'DevEco Code',
  bin: 'deveco',
  dir: devecoDir,
})

export default deveco
