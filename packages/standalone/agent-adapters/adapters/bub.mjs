/**
 * Bub, at Magpie revision 3bf298e7, has no built-in agent wiring to port:
 * internal/agent/bub.go does not exist, and Magpie says Bub "requires its
 * separately installed ACP plugin" (docs/subsystems/agent-wiring.md:362).
 * Its settings are written by that plugin (@magpie-community/agent-bub) or
 * by Lody's import link, neither of which is in this source tree, so there is
 * no constructor, config path, provider block or endpoint to reproduce here.
 *
 * A path or a guessed ~/.bub/config.yml would invent a schema the pinned Go
 * source never reads; connect therefore refuses with ADAPTER_UNSUPPORTED and
 * detection has no evidence to go on. When the ACP plugin's own config is
 * defined upstream, its adapter should be ported from that plugin, not from
 * this placeholder.
 */

const unsupported = () => {
  const error = new Error('bub: internal/agent/bub.go does not exist at revision 3bf298e7; Magpie wires Bub through its separately installed ACP plugin (docs/subsystems/agent-wiring.md:362), so there is no config schema or endpoint in this source tree to port')
  error.code = 'ADAPTER_UNSUPPORTED'
  throw error
}

export const bub = {
  id: 'bub',
  name: 'Bub',
  path() { unsupported() },
  detect() { return false },
  apply() { unsupported() },
}

export default bub
