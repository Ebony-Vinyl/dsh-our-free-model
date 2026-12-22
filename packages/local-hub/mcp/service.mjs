import { createHash } from 'node:crypto'
import { createMcpHost } from '../../../src/plugin-platform/mcp/index.mjs'
import { NativeTools } from '../../../src/plugin-platform/tools.mjs'
import { permit } from '../../../src/agent-runtime/core/guards.mjs'

export const toolError = code => Object.assign(new Error(code), { code })
const publicErrors = new Set(['NOT_READY', 'CANCELLED', 'INVALID_INPUT', 'TEXT_TOO_LARGE', 'PERMISSION_REQUIRED', 'UNSUPPORTED', 'IMAGE_TOO_LARGE', 'IMAGE_TYPE_DENIED', 'IMAGE_PATH_DENIED', 'URL_DENIED', 'VISION_UNAVAILABLE', 'VOICE_UNAVAILABLE',
  'WORKFLOW_UNAVAILABLE', 'NOT_FOUND', 'CONFLICT', 'WORKFLOW_INVALID', 'AI_PLAN_INVALID', 'AI_PROMPT_INVALID', 'AI_TASKS_INVALID', 'WORKFLOW_TASK_CYCLE', 'WORKFLOW_TASK_DEPENDENCY', 'MODEL_NOT_CONFIGURED', 'MODEL_RUNTIME_UNAVAILABLE'])
export const objectSchema = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false })

/** Host-native contribution adapter. Protocol, scope and schemas stay with the
 * existing MCP host + NativeTools; this is not a second JSON-RPC stack. */
export function createService({ id, tools, resources, authenticate, allowedOrigins = [], timeoutMs = 5000, maxBodyBytes, close = async () => {} }) {
  const rows = tools.map(tool => ({ id: tool.id, name: `${id}/${tool.id}`, packageId: id, version: '1.0.0',
    descriptor: { id: tool.id, name: tool.id, description: tool.description, inputSchema: tool.inputSchema, permissions: [tool.permission], accountRequired: false, idempotent: Boolean(tool.idempotent) } }))
  const runtime = {
    registry: { list: ({ kind, packageId } = {}) => kind === 'tools' && (!packageId || packageId === id) ? rows : [], has: (packageId, kind, toolId) => packageId === id && kind === 'tools' && tools.some(tool => tool.id === toolId) },
    describe: packageId => ({ enabled: packageId === id, manifest: { version: '1.0.0' } }),
    async invoke({ id: toolId, input, signal }) {
      try { signal?.throwIfAborted(); return await tools.find(tool => tool.id === toolId).call(input.input, { signal, sessionId: input.context.sessionId }) }
      catch (error) { const code = signal?.aborted ? 'CANCELLED' : publicErrors.has(error?.code) ? error.code : id === 'ofm-mouth' ? 'VOICE_UNAVAILABLE' : id === 'ofm-eyes' ? 'VISION_UNAVAILABLE' : 'WORKFLOW_UNAVAILABLE'; return { ofmInternalFailure: code } }
    },
  }
  const native = new NativeTools({ runtime })
  const facade = { list: scope => native.list(scope), async call(request) {
    const result = await native.call(request)
    return !result.isError && result.result?.ofmInternalFailure ? { isError: true, error: { code: result.result.ofmInternalFailure, message: result.result.ofmInternalFailure } } : result
  } }
  const resourcePort = resources ? {
    async list({ scope }) {
      permit(scope, id, ['voice.read'])
      const bytes = Buffer.from(JSON.stringify(await resources()))
      return [{ id: 'ofm-mouth-voices', mimeType: 'application/json', byteLength: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), expiresAt: null }]
    },
    async read(resourceId, { scope, signal }) {
      permit(scope, id, ['voice.read']); if (resourceId !== 'ofm-mouth-voices') throw toolError('INVALID_INPUT')
      const bytes = Buffer.from(JSON.stringify(await resources()))
      const resource = { id: resourceId, mimeType: 'application/json', byteLength: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), expiresAt: null }
      return { resource, body: (async function* () { signal?.throwIfAborted(); yield bytes })(), cancel: async () => {} }
    },
  } : undefined
  const host = createMcpHost({ tools: facade, resources: resourcePort, authenticate, allowedOrigins, timeoutMs,
    maxBodyBytes: maxBodyBytes ?? (id === 'ofm-eyes' ? 1024 * 1024 : id === 'ofm-workflows' ? 1024 * 1024 : 64 * 1024) })
  let closed = false
  return { id, host, tools: facade, scope: Object.freeze({ packageIds: [id], permissions: [...new Set(tools.map(tool => tool.permission))] }),
    async close() { if (closed) return; closed = true; await host.close(); await close() } }
}
