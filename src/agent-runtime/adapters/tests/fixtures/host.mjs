import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import assert from 'node:assert/strict'
import { NativeRuntime } from '../../../../plugin-platform/runtime.mjs'
import { contentHash } from '../../../../plugin-platform/loader.mjs'
import { NativeTools } from '../../../../plugin-platform/tools.mjs'
import { HookHost } from '../../../../plugin-platform/hooks.mjs'
import { HostEvents } from '../../../../plugin-platform/events.mjs'
import { createCandidateAgentServices } from '../../../../plugin-platform/candidate-agent.mjs'
import { serveCandidateRpc } from '../../../../plugin-platform/candidate-http.mjs'
import { createMcpHost } from '../../../../plugin-platform/mcp/index.mjs'
import { minimalManifest } from '../../../../../packages/plugin-sdk/src/vectors.mjs'
import { CONTRIBUTION_KINDS, OPERATION_KINDS } from '../../../../../packages/plugin-sdk/src/index.mjs'

export const accountRef = { packageId: 'fixture-client', providerId: 'fixture-provider', accountId: 'synthetic-account' }
export const scope = { packageIds: [accountRef.packageId], permissions: ['tools.read', 'hooks'], accountRef }
export const binding = { packageId: accountRef.packageId, providerId: accountRef.providerId, accountRef, agent: { packageId: accountRef.packageId, id: 'assistant' }, revision: 'fixture-generation-1' }
export async function fixtureHost(t, { hookCancel = false, permissionGrants = scope.permissions, resourceBytes = Buffer.from('OFM local resource fixture\x00\x01\x02') } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-f13-')), packageRoot = path.join(directory, 'package')
  const source = `export function createPlugin(){const events=[],calls=[];return {providers:{'fixture-provider':{echo(v){return v}}},tools:{
    sum:{call({input,context},ctx){calls.push({input,context,accountRef:ctx.accountRef??null});return input.a+input.b}},
    wait:{async call({input,context}){calls.push({context,waiting:true});await new Promise(r=>setTimeout(r,input.ms??1000));return {done:true}}},
    inspect:{call(){return {events,calls}}},
    fail:{call(){throw new Error('synthetic-secret-do-not-disclose')}}},
    hooks:{before:{handle(event){return ${hookCancel ? '{cancel:true}' : '{}'}}}},
    agents:{assistant:{onEvent(event){events.push(event);return {observed:true}}}}}}`
  const toolRows = [
    { id: 'sum', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'], additionalProperties: false } },
    { id: 'wait', inputSchema: { type: 'object', properties: { ms: { type: 'number' } }, additionalProperties: false } },
    { id: 'inspect', inputSchema: { type: 'object', additionalProperties: false } }, { id: 'fail', inputSchema: {} },
  ].map(row => ({ name: row.id, description: 'F13 mechanism fixture, not an upstream tool', permissions: ['tools.read'], accountRequired: true, idempotent: true, ...row }))
  const manifest = { ...structuredClone(minimalManifest), id: accountRef.packageId, permissions: { network: [], secrets: [], storage: false }, contributes: {
    providers: [{ ...structuredClone(minimalManifest.contributes.providers[0]), id: accountRef.providerId }], tools: toolRows,
    hooks: [{ id: 'before', event: 'tool-before', priority: 0, errorPolicy: 'fail-closed', cancellable: true }],
    agents: [{ id: 'assistant', name: 'Fixture assistant', description: 'F13 local Agent fixture', tools: toolRows.map(row => row.id), hooks: ['before'], permissions: ['tools.read'], sessionEvents: true }],
  } }
  await fs.mkdir(packageRoot); await fs.writeFile(path.join(packageRoot, 'main.mjs'), source)
  const runtime = new NativeRuntime({ host: { manifestVersions: [3], providerApis: [3], providerApiVersion: '3.0.0', hostVersion: '2.9.1', platform: `${process.platform}-${process.arch}`, contributionKinds: [...CONTRIBUTION_KINDS], operationKinds: [...OPERATION_KINDS], capabilities: [], runtimeDependencies: [] }, activationTimeoutMs: 3000, rpcTimeoutMs: 4000 })
  await runtime.install({ root: packageRoot, manifest, files: { 'main.mjs': contentHash(source) } })
  const tools = new NativeTools({ runtime }), hooks = new HookHost({ runtime }), events = new HostEvents({ hooks }), sockets = new Set(), requests = []
  let accountEnabled = true, modelHandler
  const server = http.createServer(async (req, res) => {
    try {
      if (req.url === '/model') {
        const chunks = []; for await (const chunk of req) chunks.push(chunk)
        const request = JSON.parse(Buffer.concat(chunks)); requests.push(request)
        if (modelHandler) return await modelHandler(request, req, res)
        const prior = request.messages.at(-1)
        const row = prior?.role === 'tool' ? { content: `Tool result ${prior.result.result}` } : { tool: { id: 'fixture-call-1', name: 'fixture-client/sum', input: { a: 4, b: 7 } } }
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(row)); return
      }
      if (req.headers.authorization !== 'Bearer fixture-owner-key') { res.writeHead(401); res.end(); return }
      if (req.url === '/rpc') return await serveCandidateRpc(Promise.resolve({ dispatch: services.dispatch }), req, res, 'rpc')
      if (req.url === '/mcp') return await mcp.handle(req, res)
      res.writeHead(404); res.end()
    } catch { if (!res.headersSent) res.writeHead(500); res.end() }
  })
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const services = createCandidateAgentServices({ runtime, permissionGrants: { [accountRef.packageId]: permissionGrants },
    checkPackage(id) { const row = runtime.describe(id); if (!row.enabled) throw Object.assign(new Error(), { code: 'CANDIDATE_PACKAGE_UNAVAILABLE' }); return row },
    checkAccount(ref) { if (!accountEnabled || JSON.stringify(ref) !== JSON.stringify(accountRef)) throw Object.assign(new Error(), { code: 'CANDIDATE_ACCOUNT_UNAVAILABLE' }) },
    async execute(request, { signal }) {
      const response = await fetch(`${origin}/model`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request.input), signal })
      const row = await response.json()
      return (async function* () {
        if (row.tool) yield { requestId: request.requestId, sequence: 0, type: 'tool-call', payload: { index: 0, toolId: row.tool.id, name: row.tool.name, arguments: row.tool.input } }
        else yield { requestId: request.requestId, sequence: 0, type: 'text', payload: { text: row.content } }
        yield { requestId: request.requestId, sequence: 1, type: 'finish', reason: row.tool ? 'tool_calls' : 'stop' }
      })()
    },
  })
  const resource = { id: 'fixture-resource', mimeType: 'application/octet-stream', byteLength: resourceBytes.length, sha256: null, expiresAt: null }
  const resources = { list: () => [resource], async read(id, { signal }) {
    if (id !== resource.id) throw new Error('missing')
    return { resource, body: (async function* () { for (let offset = 0; offset < resourceBytes.length; offset += 5) { if (signal.aborted) throw new Error('cancelled'); yield resourceBytes.subarray(offset, offset + 5) } })(), cancel() {} }
  } }
  const mcp = createMcpHost({ tools, resources, pageSize: 2, timeoutMs: 4000, authenticate: req => req.headers.authorization === 'Bearer fixture-owner-key' && accountEnabled ? { principal: 'fixture-host-identity', scope } : null })
  t.after(async () => {
    await services.close(); await mcp.close(); await runtime.shutdown()
    assert.equal(services.status().sessions, 0); assert.equal(mcp.stats().sessions, 0)
    assert.equal(runtime.stats().activeWorkers, 0); assert.equal(runtime.stats().pendingRpc, 0)
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => server.close(resolve))
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir())); assert.ok(path.basename(directory).startsWith('ofm-f13-'))
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  return { directory, runtime, tools, events, services, mcp, origin, scope, binding: structuredClone(binding), requests, resourceBytes, setAccountEnabled(value) { accountEnabled = value }, setModelHandler(value) { modelHandler = value } }
}
