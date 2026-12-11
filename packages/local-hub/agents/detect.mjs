import fs from 'node:fs/promises'
import os from 'node:os'
import { AGENT_DESCRIPTORS, locateAgent, workbenchDescriptors } from './descriptors.mjs'

const exists = async file => { try { const info = await fs.lstat(file); return info.isFile() && !info.isSymbolicLink() } catch { return false } }

/** No config contents, credentials, directory scanning, child processes or network. */
export async function detectAgents({ home = os.homedir(), sandboxHome, platform = process.platform, env = {},
  workbenchDataDir, workbenchClients = [], probe = async () => null, fileExists = exists } = {}) {
  const rows = []
  for (const descriptor of AGENT_DESCRIPTORS) {
    const configPaths = locateAgent(descriptor.agentId, { home, sandboxHome, platform, env })
    // Unknown schemas are descriptors only; their config contents are never probed.
    const marker = descriptor.mode === 'AUTO' ? await fileExists(configPaths.mcp) : false
    const entry = descriptor.mode === 'AUTO' ? await probe(descriptor.agentId) : null
    const detected = descriptor.mode === 'AUTO' ? Boolean(marker || entry?.detected) : null
    const version = typeof entry?.version === 'string' && /^\d+(?:\.\d+){1,3}(?:[-+][a-zA-Z0-9.-]+)?$/.test(entry.version) ? entry.version : undefined
    rows.push({ ...descriptor, detected, ...(version ? { version } : {}), configPaths,
      detection: entry?.detected ? 'executable' : marker ? 'config-marker' : detected === null ? 'unknown' : 'not-found' })
  }
  for (const row of workbenchDescriptors(workbenchDataDir)) {
    const client = workbenchClients.find(item => item.id === row.clientId)
    rows.push({ ...row, detected: Boolean(client?.detected || client?.executable || await fileExists(row.configPaths.mcp)), detection: 'workbench-profile' })
  }
  return rows
}
