import test from 'node:test'
import assert from 'node:assert/strict'
import { locateAgent, workbenchDescriptors } from '../descriptors.mjs'
import { detectAgents } from '../detect.mjs'

test('OS paths and explicit sandbox home take precedence over config overrides', async () => {
  for (const [platform, home, slash] of [['win32', 'D:\\sandbox\\b5', '\\'], ['darwin', '/sandbox/b5', '/'], ['linux', '/sandbox/b5', '/']]) {
    const options = { platform, sandboxHome: home, env: { CODEX_HOME: 'forbidden', CLAUDE_CONFIG_DIR: 'forbidden', GEMINI_CLI_HOME: 'forbidden' } }
    assert.equal(locateAgent('codex', options).mcp, `${home}${slash}.codex${slash}config.toml`)
    assert.equal(locateAgent('claude', options).mcp, `${home}${slash}.claude.json`)
    assert.equal(locateAgent('gemini', options).mcp, `${home}${slash}.gemini${slash}settings.json`)
    const rows = await detectAgents({ ...options, fileExists: async () => false, probe: async id => id === 'codex' ? { detected: true, version: '1.2.3' } : null })
    assert.equal(rows.find(row => row.agentId === 'codex').version, '1.2.3')
    assert.equal(rows.find(row => row.agentId === 'trae').detected, null)
    assert.equal(rows.find(row => row.agentId === 'trae').mode, 'MANUAL')
    assert.equal(rows.find(row => row.agentId === 'gemini').capabilities.providerBaseUrl, false)
  }
  assert.deepEqual(locateAgent('claude-desktop', { platform: 'linux', home: '/sandbox' }), {})
  assert.equal(workbenchDescriptors('/sandbox/ofm').length, 4)
})
