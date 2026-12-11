import path from 'node:path'
import { WORKBENCH_CLIENTS, LIBRARY_FORMATS } from '../../../src/plugins.js'

// R6 describes automation potential, not a successful real application probe.
const auto = [
  { agentId: 'claude', name: 'Claude Code', family: 'claude', capabilities: { mcp: true, hooks: true, instructions: true, providerBaseUrl: true } },
  { agentId: 'codex', name: 'Codex CLI', family: 'codex', capabilities: { mcp: true, hooks: true, instructions: true, providerBaseUrl: true } },
  { agentId: 'codex-desktop', name: 'Codex Desktop', family: 'codex', capabilities: { mcp: true, hooks: true, instructions: true, providerBaseUrl: true } },
  { agentId: 'gemini', name: 'Gemini CLI', family: 'gemini', capabilities: { mcp: true, hooks: true, instructions: true, providerBaseUrl: false } },
]
const secondary = [
  ['claude-desktop', 'Claude Desktop', 'SEMI'], ['cursor', 'Cursor', 'SEMI'],
  ['cline', 'Cline', 'SEMI'], ['roo', 'Roo Code', 'SEMI'], ['kiro', 'Kiro', 'SEMI'],
  ['zcode', 'ZCode', 'SEMI'], ['qoder-cn', 'Qoder CN', 'SEMI'], ['goose', 'Goose', 'SEMI'],
  ['continue', 'Continue', 'SEMI'], ['copilot', 'GitHub Copilot', 'SEMI'], ['zed', 'Zed', 'SEMI'],
  ['qwen', 'Qwen Code', 'MANUAL'], ['opencode', 'OpenCode', 'MANUAL'], ['kilo', 'Kilo CLI', 'MANUAL'],
  ['qoder', 'Qoder IDE', 'MANUAL'], ['trae', 'TRAE', 'MANUAL'], ['trae-cn', 'TRAE CN', 'MANUAL'],
  ['windsurf', 'Windsurf', 'MANUAL'], ['cherry-studio', 'Cherry Studio', 'MANUAL'],
  ['chatbox', 'Chatbox', 'MANUAL'], ['lobehub', 'LobeHub', 'MANUAL'], ['aionui', 'AionUI', 'MANUAL'],
  ['deepchat', 'DeepChat', 'MANUAL'], ['openclaw', 'OpenClaw', 'MANUAL'], ['junie', 'Junie', 'MANUAL'],
  ['cc-switch', 'CC Switch', 'MANUAL'], ['codex-plus-plus', 'Codex++', 'MANUAL'],
]
export const AGENT_DESCRIPTORS = Object.freeze([
  ...auto.map(row => Object.freeze({ ...row, mode: 'AUTO', activation: 'needs-trust', evidence: 'SOURCE', reason: 'DOCUMENTED_SCHEMA_REAL_APP_UNVERIFIED' })),
  ...secondary.map(([agentId, name, mode]) => Object.freeze({ agentId, name, mode,
    capabilities: { mcp: null, hooks: null, instructions: null, providerBaseUrl: null },
    activation: 'manual', evidence: 'SOURCE', reason: 'VERSION_OR_UI_BINDING_NOT_VERIFIED' })),
])

/** Pure OS-specific locator; sandboxHome overrides every home/config environment root. */
export function configRoots({ platform = process.platform, home, sandboxHome, env = {} } = {}) {
  const p = platform === 'win32' ? path.win32 : path.posix
  const h = sandboxHome ?? home
  if (typeof h !== 'string' || !p.isAbsolute(h)) throw new TypeError('AGENT_HOME_REQUIRED')
  return { p, home: p.resolve(h),
    codex: sandboxHome ? p.join(h, '.codex') : (env.CODEX_HOME || p.join(h, '.codex')),
    claude: sandboxHome ? p.join(h, '.claude') : (env.CLAUDE_CONFIG_DIR || p.join(h, '.claude')),
    gemini: sandboxHome ? p.join(h, '.gemini') : p.join(env.GEMINI_CLI_HOME || h, '.gemini'),
    roaming: sandboxHome ? p.join(h, 'AppData', 'Roaming') : (env.APPDATA || p.join(h, 'AppData', 'Roaming')),
    xdg: sandboxHome ? p.join(h, '.config') : (env.XDG_CONFIG_HOME || p.join(h, '.config')) }
}

export function locateAgent(agentId, options) {
  const r = configRoots(options), { p, home } = r
  if (agentId === 'claude') return { mcp: p.join(!options.sandboxHome && options.env?.CLAUDE_CONFIG_DIR ? r.claude : home, '.claude.json'), hooks: p.join(r.claude, 'settings.json'), instructions: p.join(r.claude, 'CLAUDE.md') }
  if (agentId === 'codex' || agentId === 'codex-desktop') return { mcp: p.join(r.codex, 'config.toml'), hooks: p.join(r.codex, 'hooks.json'), instructions: p.join(r.codex, 'AGENTS.md') }
  if (agentId === 'gemini') return { mcp: p.join(r.gemini, 'settings.json'), hooks: p.join(r.gemini, 'settings.json'), instructions: p.join(r.gemini, 'GEMINI.md') }
  if (agentId === 'claude-desktop') return options.platform === 'win32'
    ? { mcp: p.join(r.roaming, 'Claude', 'claude_desktop_config.json') }
    : options.platform === 'darwin' ? { mcp: p.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json') } : {}
  const known = { cursor: ['.cursor', 'mcp.json'], kiro: ['.kiro', 'settings', 'mcp.json'], 'qoder-cn': ['.qoder-cn', 'mcp.json'], zcode: ['.zcode', 'cli', 'config.json'] }
  return known[agentId] ? { mcp: p.join(home, ...known[agentId]) } : {}
}

/** Reuse the workbench's authoritative client/format table. Never invent profile names. */
export function workbenchDescriptors(dataDir) {
  if (!dataDir) return []
  return WORKBENCH_CLIENTS.filter(row => LIBRARY_FORMATS[row.id]).map(row => {
    const format = LIBRARY_FORMATS[row.id], root = path.join(dataDir, 'clients', row.id)
    return { agentId: `workbench-${row.id}`, clientId: row.id, name: `OFM ${row.name}`, family: row.id.startsWith('codex') ? 'codex' : row.id,
      configPaths: { mcp: path.join(root, format.codex ? 'config.toml' : format.config), instructions: path.join(root, format.context) },
      profileRoot: root, mode: 'AUTO', activation: 'new-session', evidence: 'SOURCE',
      capabilities: { mcp: true, hooks: false, instructions: true, providerBaseUrl: false }, reason: 'EXISTING_WORKBENCH_LIBRARY_PROFILE' }
  })
}
