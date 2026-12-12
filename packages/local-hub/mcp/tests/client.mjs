import { PassThrough } from 'node:stream'

/** In-process protocol client, exercising the actual existing stdio host. */
export async function mcpClient(service) {
  const input = new PassThrough(), output = new PassThrough(), pending = new Map(); let held = '', sequence = 0
  output.setEncoding('utf8'); output.on('data', chunk => {
    held += chunk
    for (;;) {
      const end = held.indexOf('\n'); if (end < 0) break
      const message = JSON.parse(held.slice(0, end)); held = held.slice(end + 1)
      const waiter = pending.get(message.id)
      if (waiter) { clearTimeout(waiter.timer); pending.delete(message.id); waiter.resolve(message) }
    }
  })
  const serving = service.host.serveStdio({ input, output, scope: service.scope, principal: 'sandbox-client' })
  const notify = (method, params = {}) => input.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  const request = (method, params = {}) => {
    const id = ++sequence
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('MCP_TEST_TIMEOUT')) }, 2500)
      pending.set(id, { resolve, timer }); input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
    return { id, result }
  }
  const init = await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'B5 sandbox client', version: '1.0.0' } }).result
  if (!init.result) throw new Error('MCP_INITIALIZE_FAILED')
  notify('notifications/initialized')
  return { request, notify, call: (name, args = {}) => request('tools/call', { name: `${service.id}/${name}`, arguments: args }).result,
    async close() { input.end(); await serving; await service.close(); output.end() } }
}
export function payload(response) { return JSON.parse(response.result.content[0].text) }
