import { runtimeTools, scope } from './runtime.mjs'
import { createMcpHost } from '../../index.mjs'
import { openOperations } from '../../../operations/index.mjs'
import { createTransport } from '../../../transport/index.mjs'
import { accountRef } from './runtime.mjs'
import http from 'node:http'
import path from 'node:path'
const h = await runtimeTools(process.argv[2])
let operations, transport, server
if (process.argv[3] === 'resources') {
  server = http.createServer((_req, res) => { res.setHeader('content-type', 'audio/wav'); res.end(Buffer.alloc(150_123, 11)) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  transport = createTransport({ allowedOrigins: [origin], environment: {}, timeoutMs: 1500 })
  operations = await openOperations({ directory: path.join(process.argv[2], 'operations'), transport, authorize: () => true })
  operations.register({ packageId: accountRef.packageId, providerId: accountRef.providerId, version: '1.0.0', kinds: ['audio'], adapter: { create: async (_request, ctx) => {
    await ctx.download({ plan: { requestId: 'stdio-resource', transport: 'binary', url: origin, method: 'GET' }, options: { permissions: { network: [origin] } }, mimeType: 'audio/wav' })
    return { state: 'succeeded', output: {} }
  } } })
  await operations.create({ requestId: 'stdio-media', accountRef, kind: 'audio', input: {} }, { scope })
}
const mcp = createMcpHost({ tools: h.tools, resources: operations?.resources, timeoutMs: 1500, pageSize: 2, maxBodyBytes: 2048 })
process.send?.({ type: 'ready' })
try { await mcp.serveStdio({ scope }) } finally { await mcp.close(); await h.runtime.shutdown(); await operations?.close(); await transport?.shutdown(); if (server) await new Promise(resolve => server.close(resolve)) }
