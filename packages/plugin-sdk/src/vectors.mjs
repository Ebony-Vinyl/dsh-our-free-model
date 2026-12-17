/** Deterministic public fixtures: identities and credentials are synthetic. */
export const accountRef = { packageId: 'fixture-provider', providerId: 'fixture-provider', accountId: 'account-1' }
export const minimalManifest = {
  schemaVersion: 3, providerApi: 3, id: 'fixture-provider', version: '1.0.0', name: 'Fixture',
  description: 'A contract fixture, never an upstream implementation.', author: 'OFM', license: 'MIT',
  main: 'main.mjs', files: ['main.mjs'], permissions: { network: ['https://example.invalid'], secrets: [], storage: false },
  contributes: { providers: [{ id: 'fixture-provider', name: 'Fixture', operationKinds: ['chat'], authMethods: [] }] },
}
export const fullManifest = {
  ...minimalManifest, kind: 'bundle', files: ['main.mjs', 'ui/index.html'], requires: ['network'], optionalCapabilities: ['browser'],
  config: [{ key: 'region', type: 'text', default: 'global' }],
  contributes: {
    providers: [{
      id: 'fixture-provider', name: 'Fixture', operationKinds: ['chat', 'embedding', 'decision', 'video'],
      authMethods: [{ id: 'login', label: 'Fixture login', kind: 'oauth-pkce', inputSchema: { type: 'object' }, resumable: true }],
      actions: [{ id: 'checkin', label: 'Check in', kind: 'checkin', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, idempotent: true, reentrant: false, sideEffects: ['claims-credit'] }],
    }],
    tools: [{ id: 'search', name: 'Search', description: 'Fixture search', inputSchema: { type: 'object' }, permissions: ['network'], accountRequired: true, idempotent: true }],
    hooks: [{ id: 'audit', event: 'tool-after', priority: 5, errorPolicy: 'fail-open', cancellable: true }],
    pages: [{ id: 'settings', title: 'Settings', entry: 'ui/index.html', rpcMethods: ['config.get'] }],
    agents: [{ id: 'assistant', name: 'Assistant', description: 'Fixture agent', tools: ['search'], hooks: ['audit'], permissions: ['network'], sessionEvents: true }],
  },
  mcp: { protocolVersions: ['2025-06-18'], transports: ['stdio', 'streamable-http'], tools: true, resources: true, notifications: true, pagination: true },
}
export const resourceRef = {
  id: 'resource-1', accountRef, mimeType: 'image/png', byteLength: null, sha256: null, expiresAt: null,
  source: { packageId: 'fixture-provider', providerId: 'fixture-provider', operationId: 'request-1' },
  download: { kind: 'host', resourceId: 'resource-1' },
}
export const usageUnknown = {
  accountRef, fetchedAt: null, state: 'unknown', windows: [{ id: 'daily', state: 'unknown', unit: 'tokens', used: null, limit: null, remaining: null, resetsAt: null }], plan: null, credits: null, calls: null,
}
export const accountSummary = {
  accountRef, revision: 4, label: 'Fixture account', enabled: true, state: 'ready', credential: { id: 'opaque-credential', revision: 4 }, maskedHint: '…test',
}
export const operationHandle = {
  jobId: 'job-1', providerId: 'fixture-provider', accountRef, kind: 'video', state: 'queued', createdAt: 1000, expiresAt: 100000, upstreamJobId: 'original-job-1',
}
const clone = value => structuredClone(value)
export function contractVectors() {
  const source = { version: '1.0.0', source: 'https://example.invalid/catalog', verifiedAt: null }
  const model = { id: 'provider/model-v1', providerId: 'fixture-provider', operationKinds: ['embedding'], contextWindow: null, maxOutput: null, source }
  const vectors = [
    { id: 'manifest-minimal', contract: 'ManifestV3', valid: true, value: minimalManifest },
    { id: 'manifest-mixed', contract: 'ManifestV3', valid: true, value: fullManifest },
    { id: 'stable-account-reference', contract: 'AccountRef', valid: true, value: accountRef },
    { id: 'resource-host', contract: 'ResourceRef', valid: true, value: resourceRef },
    { id: 'usage-unknown', contract: 'UsageSnapshot', valid: true, value: usageUnknown },
    { id: 'account-revision', contract: 'AccountSummary', valid: true, value: accountSummary },
    { id: 'async-handle', contract: 'OperationHandle', valid: true, value: operationHandle },
    { id: 'auth-method', contract: 'AuthMethod', valid: true, value: fullManifest.contributes.providers[0].authMethods[0] },
    { id: 'auth-begin-without-account', contract: 'AuthBeginInput', valid: true, value: { methodId: 'login', transactionId: 'transaction-1', nonce: 'synthetic-nonce-12345', input: {} } },
    { id: 'auth-pending', contract: 'AuthSession', valid: true, value: { transactionId: 'transaction-1', packageId: 'fixture-provider', providerId: 'fixture-provider', methodId: 'login', nonce: 'synthetic-nonce-12345', state: 'pending', createdAt: 1000, expiresAt: 2000 } },
    { id: 'model-unknown-metadata', contract: 'ModelDescriptor', valid: true, value: model },
    { id: 'embedding-envelope', contract: 'RequestEnvelope', valid: true, value: { requestId: 'request-1', accountRef, kind: 'embedding', input: { input: ['sample'] } } },
    { id: 'prepared-ndjson', contract: 'PreparedRequest', valid: true, value: { requestId: 'request-1', transport: 'ndjson', url: 'https://example.invalid/operation', method: 'POST', credentialRef: { id: 'opaque-credential', revision: 4 } } },
    { id: 'execute-tool-fragment', contract: 'ExecuteEvent', valid: true, value: { requestId: 'request-1', sequence: 1, type: 'tool-call', payload: { toolId: 'read-1', fragment: '{"input":' } } },
    { id: 'execute-usage', contract: 'ExecuteEvent', valid: true, value: { requestId: 'request-1', sequence: 2, type: 'usage', usage: usageUnknown } },
    { id: 'checkin-action', contract: 'ActionDescriptor', valid: true, value: fullManifest.contributes.providers[0].actions[0] },
    { id: 'action-result', contract: 'ActionInvocation', valid: true, value: { requestId: 'request-1', actionId: 'checkin', accountRef, input: {}, idempotencyKey: 'claim-1', state: 'succeeded', result: { claimed: 2 } } },
    { id: 'tool-declaration', contract: 'ToolDescriptor', valid: true, value: fullManifest.contributes.tools[0] },
    { id: 'hook-declaration', contract: 'HookDescriptor', valid: true, value: fullManifest.contributes.hooks[0] },
    { id: 'page-declaration', contract: 'PageDescriptor', valid: true, value: fullManifest.contributes.pages[0] },
    { id: 'agent-declaration', contract: 'AgentDescriptor', valid: true, value: fullManifest.contributes.agents[0] },
    { id: 'mcp-declaration', contract: 'MCPDeclaration', valid: true, value: fullManifest.mcp },
    { id: 'operation-result-preserves-provider-fields', contract: 'OperationResult', valid: true, value: { requestId: 'request-1', kind: 'decision', accountRef, output: { answers: [{ kind: 'choice', probabilities: [0.2, 0.8] }, { refused: true }] }, extensions: { providerField: true } } },
    { id: 'channel-snapshot', contract: 'ChannelSnapshot', valid: true, value: { packageId: 'fixture-provider', packageVersion: '1.0.0', providerId: 'fixture-provider', state: 'pending', accounts: [accountSummary], models: [model], usage: [usageUnknown], actions: [], dependencies: [], source } },
    { id: 'manifest-future-version', contract: 'ManifestV3', valid: false, value: { ...minimalManifest, schemaVersion: 4 } },
    { id: 'provider-api-future', contract: 'ManifestV3', valid: false, value: { ...minimalManifest, providerApi: 4 } },
    { id: 'manifest-unknown-field', contract: 'ManifestV3', valid: false, value: { ...minimalManifest, implicitFallback: true } },
    { id: 'resource-public-secret', contract: 'ResourceRef', valid: false, value: { ...resourceRef, secret: 'synthetic-forbidden' } },
    { id: 'resource-query-token', contract: 'ResourceRef', valid: false, value: { ...resourceRef, download: { kind: 'url', url: 'https://example.invalid/image?token=synthetic' } } },
    { id: 'resource-local-path', contract: 'ResourceRef', valid: false, value: { ...resourceRef, download: { kind: 'url', url: 'C:/private/image.png' } } },
    { id: 'account-key-string-rejected', contract: 'AccountRef', valid: false, value: 'fixture-provider/account-1' },
    { id: 'account-missing-package', contract: 'AccountRef', valid: false, value: { providerId: 'fixture-provider', accountId: 'account-1' } },
    { id: 'unknown-is-not-zero', contract: 'UsageSnapshot', valid: false, value: { ...usageUnknown, credits: 0 } },
    { id: 'failed-job-needs-error', contract: 'OperationHandle', valid: false, value: { ...operationHandle, state: 'failed' } },
    { id: 'mcp-explicit-transport', contract: 'MCPDeclaration', valid: false, value: { ...fullManifest.mcp, transports: [] } },
    { id: 'model-infinite-metadata-rejected', contract: 'ModelDescriptor', valid: false, value: { ...model, contextWindow: -1 } },
    { id: 'execute-error-needs-error', contract: 'ExecuteEvent', valid: false, value: { requestId: 'request-1', sequence: 2, type: 'error' } },
    { id: 'action-success-needs-result', contract: 'ActionInvocation', valid: false, value: { requestId: 'request-1', actionId: 'checkin', accountRef, input: {}, idempotencyKey: 'claim-1', state: 'succeeded' } },
    { id: 'agent-session-events-explicit', contract: 'AgentDescriptor', valid: false, value: { id: 'agent', name: 'Incomplete', description: 'Incomplete declaration', tools: [], hooks: [], permissions: [] } },
  ]
  return clone(vectors)
}
