import { pathToFileURL } from 'node:url'
import { createMcpClient } from '../../../src/agent-runtime/adapters/mcp-client.mjs'
import { createService, toolError } from './service.mjs'
import { readBinding, bindingRequest } from './binding-client.mjs'

/** Fixed stdio-to-authenticated-HTTP adapter. Both protocol endpoints use the
 * repository MCP host/client; no wire dispatcher is implemented here. */
export async function runBridge({ service, bindingPath, input = process.stdin, output = process.stdout } = {}) {
  if (!['mouth', 'eyes', 'workflows'].includes(service)) throw toolError('INVALID_INPUT')
  const binding = await readBinding(bindingPath), config = binding.services[service]
  if (!config) throw toolError('NOT_READY')
  const longRunning = service === 'workflows'
  const client = createMcpClient({
    endpoint: config.address, headers: { authorization: `Bearer ${config.capability}` }, request: bindingRequest,
    timeoutMs: longRunning ? 250_000 : 5000, maxResponseBytes: longRunning ? 1024 * 1024 : 128 * 1024,
  })
  let local
  try {
    await client.connect()
    const rows = await client.listTools(), id = `ofm-${service}`
    if (rows.length > 16 || rows.some(row => !row.name.startsWith(id + '/') || !/^[a-z_]{1,40}$/.test(row.name.slice(id.length + 1)))) throw toolError('NOT_READY')
    const permission = service === 'mouth' ? 'voice.speak' : service === 'eyes' ? 'vision.image' : 'workflow.use'
    local = createService({ id, tools: rows.map(row => ({ id: row.name.slice(id.length + 1), description: row.description, inputSchema: row.inputSchema,
      permission, idempotent: row.annotations?.idempotentHint,
      call: async (input, { signal }) => {
        const response = await client.callTool({ name: row.name, input }, { signal })
        const text = response.content?.find(item => item.type === 'text')?.text
        let value; try { value = JSON.parse(text) } catch { throw toolError('NOT_READY') }
        if (response.isError) throw toolError(value.code)
        return value
      } })),
      timeoutMs: longRunning ? 245_000 : 5000,
      maxBodyBytes: longRunning ? 1024 * 1024 : undefined,
      ...(service === 'mouth' ? { resources: async () => { const resource = await client.readResource({ uri: 'ofm-resource://ofm-mouth-voices' }); return JSON.parse(resource.bytes.toString('utf8')) } } : {}) })
    // Resource reads need the same trusted downstream scope as voice tools.
    if (service === 'mouth' && !local.scope.permissions.includes('voice.read')) local.scope.permissions.push('voice.read')
    await local.host.serveStdio({ input, output, scope: local.scope, principal: binding.instanceId })
  } finally { await local?.close(); await client.close() }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const option = key => { const index = process.argv.indexOf(key); return index >= 0 ? process.argv[index + 1] : undefined }
  try { await runBridge({ service: option('--service'), bindingPath: option('--binding') }) }
  catch { process.stderr.write('OFM_AGENT_NOT_READY\n'); process.exitCode = 0 }
}
