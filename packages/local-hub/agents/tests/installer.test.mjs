import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { locateAgent } from '../descriptors.mjs'
import { createAgentInstaller } from '../installer.mjs'
import { sandbox } from './sandbox.mjs'
import { parseConfig } from '../formats.mjs'

test('AUTO install plans preview/apply/verify/repeat/rollback exclusively in sandbox HOME', async () => {
  for (const agentId of ['claude', 'codex', 'codex-desktop', 'gemini']) {
    const { home, root } = await sandbox(`install-${agentId}`); await fs.mkdir(home)
    const configPaths = locateAgent(agentId, { platform: process.platform, sandboxHome: home })
    const target = { agentId, family: agentId.startsWith('codex') ? 'codex' : agentId, mode: 'AUTO', detected: true, configPaths, allowedRoots: [home] }
    let revoked = 0, activated = 0
    const store = new Map()
    const installer = createAgentInstaller({ dataDir: path.join(root, 'hub'), store: { write: async (area, name, value) => store.set(name, value), read: async (area, name, fallback) => store.get(name) ?? fallback } }, {
      resolveTarget: async () => target,
      bridge: { describeBinding: async () => path.join(root, 'hub', 'agent-journal', 'binding.json'), activate: async () => { activated++ }, revoke: async () => { revoked++ }, gatewayOrigin: async () => 'http://127.0.0.1:11438' },
    })
    const request = { mouth: true, eyes: true, instructions: true, ...(agentId !== 'gemini' ? { provider: true } : {}) }
    const plan = await installer.preview(agentId, request)
    assert.ok(plan.diff.length); assert.equal(JSON.stringify(plan).includes(home), false)
    await assert.rejects(fs.stat(configPaths.mcp), { code: 'ENOENT' })
    const result = await installer.apply(plan.planId, { signal: new AbortController().signal })
    assert.equal(result.state, 'needs-trust'); assert.equal(result.toolsVerified, false)
    const format = agentId.startsWith('codex') ? 'toml' : 'jsonc'
    const parsed = parseConfig(await fs.readFile(configPaths.mcp, 'utf8'), format)
    assert.ok((parsed.mcp_servers ?? parsed.mcpServers)['ofm-mouth'])
    assert.ok((await fs.readFile(configPaths.instructions, 'utf8')).includes('Never speak'))
    const again = await installer.preview(agentId, request)
    assert.ok(again.diff.every(row => row.action === 'unchanged'))
    await installer.apply(again.planId)
    await installer.rollback(agentId)
    await assert.rejects(fs.stat(configPaths.mcp), { code: 'ENOENT' })
    await assert.rejects(fs.stat(configPaths.instructions), { code: 'ENOENT' })
    assert.equal(activated, 2); assert.equal(revoked, 1)
  }
})
