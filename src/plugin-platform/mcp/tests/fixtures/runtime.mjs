import fs from 'node:fs/promises'
import path from 'node:path'
import { NativeRuntime } from '../../../runtime.mjs'
import { contentHash } from '../../../loader.mjs'
import { NativeTools } from '../../../tools.mjs'
import { minimalManifest } from '../../../../../packages/plugin-sdk/src/vectors.mjs'
import { CONTRIBUTION_KINDS, OPERATION_KINDS } from '../../../../../packages/plugin-sdk/src/index.mjs'

export const accountRef = { packageId: 'fixture-mcp', providerId: 'fixture-provider', accountId: 'account-a' }
export const scope = { packageIds: ['fixture-mcp'], permissions: ['tools.read', 'operations', 'resources'], accountRef }
export async function runtimeTools(directory) {
  const source = `export function createPlugin(){return {providers:{'fixture-provider':{echo(input){return input}}},tools:{
    sum:{call({input}){return input.a+input.b}},
    inspect:{call({context},callContext){return {context,accountRef:callContext.accountRef}}},
    fail:{call(){throw new Error('synthetic-secret-never-public')}},
    wait:{async call({input}){await new Promise(resolve=>setTimeout(resolve,input.ms));return {done:true}}}
  }}}`
  const root = path.join(directory, 'package'); await fs.mkdir(root, { recursive: true }); await fs.writeFile(path.join(root, 'main.mjs'), source)
  const descriptors = [
    { id: 'sum', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'], additionalProperties: false }, outputSchema: { type: 'number' } },
    { id: 'inspect', inputSchema: { type: 'object', additionalProperties: false }, accountRequired: true },
    { id: 'fail', inputSchema: {} }, { id: 'wait', inputSchema: { type: 'object', properties: { ms: { type: 'integer', minimum: 0 } }, required: ['ms'], additionalProperties: false } },
  ].map(row => ({ name: row.id, description: 'Synthetic F26 MCP protocol fixture', permissions: ['tools.read'], accountRequired: false, idempotent: true, ...row }))
  const manifest = { ...structuredClone(minimalManifest), id: 'fixture-mcp', files: ['main.mjs'], permissions: { network: [], secrets: [], storage: false }, contributes: { providers: [{ ...structuredClone(minimalManifest.contributes.providers[0]), id: 'fixture-provider' }], tools: descriptors } }
  const host = { manifestVersions: [3], providerApis: [3], providerApiVersion: '3.0.0', hostVersion: '2.9.1', platform: 'win32-x64', contributionKinds: [...CONTRIBUTION_KINDS], operationKinds: [...OPERATION_KINDS], capabilities: [], runtimeDependencies: [] }
  const runtime = new NativeRuntime({ host, activationTimeoutMs: 2000, rpcTimeoutMs: 3000, idleTimeoutMs: 10_000 })
  await runtime.install({ root, manifest, files: { 'main.mjs': contentHash(source) } })
  return { runtime, tools: new NativeTools({ runtime }), manifest }
}
