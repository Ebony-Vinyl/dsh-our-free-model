/** The sole authored API 3 specification. Schemas, TS and vectors derive from it. */
export const SDK_CONTRACT = 'ofm-provider-api/3'
export const MANIFEST_SCHEMA_VERSION = 3
export const PROVIDER_API_VERSION = 3
export const CONTRIBUTION_KINDS = Object.freeze([
  'providers', 'channels', 'enhancements', 'tools', 'hooks', 'pages', 'panels', 'menus', 'agents',
])
export const OPERATION_KINDS = Object.freeze([
  'chat', 'responses', 'messages', 'embedding', 'rerank', 'decision', 'image', 'video', 'audio', 'action', 'tool',
])
export const PLUGIN_ENTRYPOINT = Object.freeze({
  export: 'createPlugin', contextContract: 'ofm-native-mechanism/1',
  factoryArguments: ['context'], handlerArguments: ['input', 'callContext'],
  contributionGroups: CONTRIBUTION_KINDS,
  results: ['json', 'async-iterable-json'],
  streamFlowControl: 'pull-credit-1',
  lifetime: 'lease-until-done-cancel-error',
})
const string = (extra = {}) => ({ type: 'string', minLength: 1, ...extra })
const number = (extra = {}) => ({ type: 'number', ...extra })
const integer = (extra = {}) => ({ type: 'integer', minimum: 0, ...extra })
const boolean = { type: 'boolean' }
const enumeration = values => ({ type: 'string', enum: [...values] })
const literal = value => ({ const: value })
const array = (items, extra = {}) => ({ type: 'array', items, ...extra })
const object = (properties, required = Object.keys(properties), extra = {}) => ({
  type: 'object', properties, required, additionalProperties: false, ...extra,
})
const ref = name => ({ $ref: `#/$defs/${name}` })
const nullable = schema => ({ anyOf: [schema, { type: 'null' }] })
const union = (...schemas) => ({ anyOf: schemas })
const id = string({ pattern: '^[a-z][a-z0-9-]{1,47}$' })
const localId = string({ maxLength: 128, pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' })
const semver = string({ pattern: '^\\d+\\.\\d+\\.\\d+(?:-[\\w.]+)?$' })
const names = array(localId, { uniqueItems: true })
const json = ref('JsonValue')
const jsonObject = { type: 'object', additionalProperties: json }
const extensions = { type: 'object', additionalProperties: json }
const path = string({ maxLength: 200, pattern: '^(?!/)(?![A-Za-z]:)(?!.*(?:^|/)\\.{1,2}(?:/|$))(?!.*\\\\)[A-Za-z0-9._@+-]+(?:/[A-Za-z0-9._@+-]+)*$' })
const origin = string({ maxLength: 256, pattern: '^(?:https?|wss?)://(?:\\[[0-9a-fA-F:]+\\]|[A-Za-z0-9.-]+)(?::[0-9]{1,5})?$' })
// Public URLs never carry query strings, fragments, userinfo or local paths.
// Signed/authenticated upstream URLs belong behind a host resource capability.
const publicUrl = string({ maxLength: 2048, pattern: '^https://[A-Za-z0-9.-]+(?::[0-9]{1,5})?(?:/[A-Za-z0-9._~!$&()*+,;=:@%/-]*)?$' })
const time = integer()
const authState = enumeration(['pending', 'waiting', 'completed', 'cancelled', 'expired', 'failed'])
const operationState = enumeration(['queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired'])
const evidence = object({ version: semver, source: string(), verifiedAt: nullable(time), evidenceRef: nullable(localId) }, ['version', 'source'])

export const CONTRACT_SCHEMAS = {
  JsonValue: { anyOf: [
    { type: 'null' }, boolean, number(), { type: 'string' }, array(ref('JsonValue')),
    { type: 'object', additionalProperties: ref('JsonValue') },
  ] },
  ContractError: object({
    code: localId, message: string({ maxLength: 1000 }), stage: localId, retryable: boolean,
    requestId: localId, details: jsonObject,
  }, ['code', 'message', 'stage', 'retryable']),
  AccountRef: object({ packageId: id, providerId: id, accountId: localId }),
  CredentialRef: object({ id: localId, revision: integer() }),
  AccountSummary: object({
    accountRef: ref('AccountRef'), revision: integer(), label: string({ maxLength: 128 }),
    enabled: boolean, order: integer(), state: enumeration(['ready', 'logged-out', 'expired', 'error', 'unknown']),
    credential: nullable(ref('CredentialRef')), maskedHint: nullable(string({ maxLength: 64 })),
    modelAllowlist: array(string({ maxLength: 256 }), { uniqueItems: true }), region: nullable(localId), plan: nullable(string()), error: ref('ContractError'),
  }, ['accountRef', 'revision', 'label', 'enabled', 'state', 'credential', 'maskedHint']),
  CredentialUpdate: object({
    accountRef: ref('AccountRef'), expectedRevision: integer(), credential: ref('CredentialRef'),
  }),
  AuthMethod: object({
    id: localId, label: string({ maxLength: 128 }),
    kind: enumeration(['api-key', 'oauth-pkce', 'device-code', 'qr', 'browser', 'manual', 'form']),
    inputSchema: jsonObject, resumable: boolean, expiresInMs: integer({ minimum: 1 }),
    scopes: names, extensions,
  }, ['id', 'label', 'kind', 'inputSchema', 'resumable']),
  AuthSession: object({
    transactionId: localId, packageId: id, providerId: id, methodId: localId, nonce: string({ minLength: 16, maxLength: 256 }),
    state: authState, createdAt: time, expiresAt: time, accountRef: ref('AccountRef'),
    callbackUri: string({ maxLength: 2048, pattern: '^[a-z][a-z0-9+.-]*://' }), prompt: jsonObject, error: ref('ContractError'), extensions,
  }, ['transactionId', 'packageId', 'providerId', 'methodId', 'nonce', 'state', 'createdAt', 'expiresAt']),
  AuthBeginInput: object({ methodId: localId, transactionId: localId, nonce: string({ minLength: 16, maxLength: 256 }), callbackUri: string({ maxLength: 2048, pattern: '^[a-z][a-z0-9+.-]*://' }), input: json }, ['methodId', 'transactionId', 'nonce', 'input']),
  AuthStepInput: object({ transactionId: localId, nonce: string({ minLength: 16, maxLength: 256 }), callbackUri: string({ maxLength: 2048, pattern: '^[a-z][a-z0-9+.-]*://' }), input: json }, ['transactionId', 'nonce', 'input']),
  AccountMutation: object({ expectedRevision: integer(), label: string({ maxLength: 128 }), enabled: boolean, order: integer(), modelAllowlist: array(string({ maxLength: 256 }), { uniqueItems: true }) }, ['expectedRevision']),
  ModelDescriptor: object({
    id: string({ maxLength: 256 }), name: string({ maxLength: 200 }), providerId: id, accountRef: ref('AccountRef'),
    upstreamId: string(), region: nullable(localId), wire: nullable(string()),
    operationKinds: array(enumeration(OPERATION_KINDS), { minItems: 1, uniqueItems: true }),
    contextWindow: nullable(integer({ minimum: 1 })), maxOutput: nullable(integer({ minimum: 1 })),
    inputModalities: names, outputModalities: names, tools: nullable(boolean),
    pricing: nullable(jsonObject), source: evidence, extensions,
  }, ['id', 'providerId', 'operationKinds', 'contextWindow', 'maxOutput', 'source']),
  UsageWindow: object({
    id: localId, state: enumeration(['known', 'unknown', 'error']), unit: string(), currency: nullable(string()),
    used: nullable(number({ minimum: 0 })), limit: nullable(number({ minimum: 0 })), remaining: nullable(number({ minimum: 0 })),
    resetsAt: nullable(time), startsAt: nullable(time), endsAt: nullable(time), error: ref('ContractError'),
  }, ['id', 'state', 'unit', 'used', 'limit', 'remaining', 'resetsAt'], {
    allOf: [
      { if: { properties: { state: literal('unknown') } }, then: { properties: { used: literal(null), limit: literal(null), remaining: literal(null) } } },
      { if: { properties: { state: literal('error') } }, then: { required: ['error'] } },
    ],
  }),
  UsageSnapshot: object({
    accountRef: ref('AccountRef'), fetchedAt: nullable(time), state: enumeration(['known', 'unknown', 'error']),
    windows: array(ref('UsageWindow')), plan: nullable(string()), credits: nullable(number({ minimum: 0 })),
    calls: nullable(integer()), error: ref('ContractError'), extensions,
  }, ['accountRef', 'fetchedAt', 'state', 'windows', 'plan', 'credits', 'calls'], {
    allOf: [
      { if: { properties: { state: literal('unknown') } }, then: { properties: { credits: literal(null), calls: literal(null) } } },
      { if: { properties: { state: literal('error') } }, then: { required: ['error'] } },
    ],
  }),
  ActionDescriptor: object({
    id: localId, label: string(), kind: enumeration(['checkin', 'warmup', 'custom']), inputSchema: jsonObject,
    outputSchema: jsonObject, idempotent: boolean, reentrant: boolean,
    sideEffects: array(string()), requiredCapabilities: names,
  }, ['id', 'label', 'kind', 'inputSchema', 'outputSchema', 'idempotent', 'reentrant', 'sideEffects']),
  ActionInvocation: object({
    requestId: localId, actionId: localId, accountRef: ref('AccountRef'), input: json,
    idempotencyKey: localId, state: enumeration(['pending', 'running', 'succeeded', 'failed', 'cancelled']),
    progress: nullable(number({ minimum: 0, maximum: 1 })), result: json, error: ref('ContractError'),
  }, ['requestId', 'actionId', 'accountRef', 'input', 'idempotencyKey', 'state'], {
    allOf: [
      { if: { properties: { state: literal('succeeded') } }, then: { required: ['result'] } },
      { if: { properties: { state: literal('failed') } }, then: { required: ['error'] } },
    ],
  }),
  ToolDescriptor: object({
    id: localId, name: string({ maxLength: 128 }), description: string(), inputSchema: jsonObject,
    outputSchema: jsonObject, permissions: names, accountRequired: boolean,
    idempotent: boolean, source: evidence,
  }, ['id', 'name', 'description', 'inputSchema', 'permissions', 'accountRequired', 'idempotent']),
  HookDescriptor: object({
    id: localId, event: enumeration(['messages', 'parameters', 'headers', 'system', 'response', 'tool-before', 'tool-after', 'session-start', 'session-end', 'turn-start', 'turn-end']),
    priority: { type: 'integer' }, errorPolicy: enumeration(['fail-open', 'fail-closed']), cancellable: boolean,
  }),
  HostEvent: object({
    eventId: localId, sessionId: localId, turnId: localId, toolId: localId,
    type: string(), occurredAt: time, accountRef: ref('AccountRef'), payload: json,
  }, ['eventId', 'sessionId', 'type', 'occurredAt', 'payload']),
  PageDescriptor: object({
    id: localId, title: string({ maxLength: 128 }), entry: path, group: string(), order: { type: 'integer' },
    rpcMethods: names, csp: object({ connectSrc: array(literal("'none'")), scriptSrc: array(literal("'self'")) }),
  }, ['id', 'title', 'entry', 'rpcMethods']),
  MenuDescriptor: object({ id: localId, title: string(), targetPage: localId, order: { type: 'integer' } }, ['id', 'title', 'targetPage']),
  AgentDescriptor: object({
    id: localId, name: string(), description: string(), tools: names, hooks: names,
    inputSchema: jsonObject, permissions: names, sessionEvents: boolean,
  }, ['id', 'name', 'description', 'tools', 'hooks', 'permissions', 'sessionEvents']),
  RuntimeDependency: object({
    id: localId, version: string(), platforms: names, sha256: string({ pattern: '^[a-f0-9]{64}$' }),
    runtime: enumeration(['worker', 'node', 'bun', 'browser', 'cli', 'wasm']),
    optional: boolean, source: publicUrl, size: integer(),
  }, ['id', 'version', 'platforms', 'sha256', 'runtime', 'optional']),
  MCPDeclaration: object({
    protocolVersions: array(string({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' }), { minItems: 1, uniqueItems: true }),
    transports: array(enumeration(['stdio', 'streamable-http', 'sse']), { minItems: 1, uniqueItems: true }),
    tools: boolean, resources: boolean, notifications: boolean, pagination: boolean,
  }),
  ProviderDescriptor: object({
    id, name: string(), regions: names, plans: array(string()), operationKinds: array(enumeration(OPERATION_KINDS), { minItems: 1, uniqueItems: true }),
    authMethods: array(ref('AuthMethod')), actions: array(ref('ActionDescriptor')), models: array(ref('ModelDescriptor')),
    requiredCapabilities: names, optionalCapabilities: names, evidence, extensions,
  }, ['id', 'name', 'operationKinds', 'authMethods']),
  Permissions: object({
    network: array(origin, { uniqueItems: true }), secrets: names, storage: boolean,
    helpers: names, resources: boolean,
  }, ['network', 'secrets', 'storage']),
  ConfigField: object({
    key: localId, type: enumeration(['text', 'password', 'toggle', 'number', 'select']), label: string(),
    description: string(), default: json, options: array(string()),
  }, ['key', 'type', 'default']),
  Contributions: object({
    providers: array(ref('ProviderDescriptor'), { minItems: 1 }), channels: array(ref('ProviderDescriptor'), { minItems: 1 }),
    enhancements: array(ref('HookDescriptor'), { minItems: 1 }), tools: array(ref('ToolDescriptor'), { minItems: 1 }), hooks: array(ref('HookDescriptor'), { minItems: 1 }),
    pages: array(ref('PageDescriptor'), { minItems: 1 }), panels: array(ref('PageDescriptor'), { minItems: 1 }), menus: array(ref('MenuDescriptor'), { minItems: 1 }),
    agents: array(ref('AgentDescriptor'), { minItems: 1 }),
  }, [], { minProperties: 1, additionalProperties: array(jsonObject, { minItems: 1 }) }),
  ManifestV3: object({
    schemaVersion: literal(3), providerApi: literal(3), id, version: semver, name: string({ maxLength: 64 }),
    description: string({ maxLength: 400 }), author: string({ maxLength: 80 }), license: string({ maxLength: 80 }),
    minHost: semver, apiVersion: string(), kind: enumeration(['channel', 'provider', 'enhancement', 'tool', 'page', 'agent', 'bundle']),
    main: path, files: array(path, { minItems: 1, uniqueItems: true }),
    permissions: ref('Permissions'), requires: names, optionalCapabilities: names, provides: names,
    platforms: names, runtimeDependencies: array(ref('RuntimeDependency')), config: array(ref('ConfigField')),
    contributes: ref('Contributions'), mcp: ref('MCPDeclaration'), homepage: publicUrl, repository: publicUrl,
    icon: string(), cover: path, essential: boolean, summary: string({ maxLength: 300 }), tags: names, publishedAt: string(),
    changelog: array(string({ maxLength: 200 })), extensions,
  }, ['schemaVersion', 'providerApi', 'id', 'version', 'name', 'description', 'author', 'license', 'permissions', 'contributes']),
  RequestEnvelope: object({
    requestId: localId, accountRef: ref('AccountRef'), kind: enumeration(OPERATION_KINDS), modelId: string(),
    sessionId: localId, turnId: localId, timeoutMs: integer({ minimum: 1 }), input: json,
    protocol: string(), extensions,
  }, ['requestId', 'accountRef', 'kind', 'input']),
  PreparedRequest: object({
    requestId: localId, transport: enumeration(['http', 'sse', 'ndjson', 'websocket', 'binary']),
    url: string({ pattern: '^(https?|wss?)://' }), method: enumeration(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
    headers: { type: 'object', additionalProperties: { type: 'string' } }, body: json,
    credentialRef: ref('CredentialRef'), responseProtocol: string(),
  }, ['requestId', 'transport', 'url', 'method']),
  OperationHandle: object({
    jobId: localId, providerId: id, accountRef: ref('AccountRef'), kind: enumeration(OPERATION_KINDS), state: operationState,
    createdAt: time, expiresAt: nullable(time), upstreamJobId: string(), progress: nullable(number({ minimum: 0, maximum: 1 })),
    error: ref('ContractError'), resources: array(ref('ResourceRef')), extensions,
  }, ['jobId', 'providerId', 'accountRef', 'kind', 'state', 'createdAt', 'expiresAt'], {
    allOf: [{ if: { properties: { state: literal('failed') } }, then: { required: ['error'] } }],
  }),
  ResourceRef: object({
    id: localId, accountRef: ref('AccountRef'), mimeType: string({ pattern: '^[A-Za-z0-9.+-]+/[A-Za-z0-9.+-]+$' }),
    byteLength: nullable(integer()), sha256: nullable(string({ pattern: '^[a-f0-9]{64}$' })), expiresAt: nullable(time),
    source: object({ packageId: id, providerId: id, operationId: localId }),
    download: union(object({ kind: literal('host'), resourceId: localId }), object({ kind: literal('url'), url: publicUrl })),
  }),
  OperationResult: object({
    requestId: localId, kind: enumeration(OPERATION_KINDS), accountRef: ref('AccountRef'),
    output: json, resources: array(ref('ResourceRef')), usage: ref('UsageSnapshot'), extensions,
  }, ['requestId', 'kind', 'accountRef', 'output']),
  ExecuteEvent: { anyOf: [
    ...['start', 'text', 'reasoning', 'tool-call', 'tool-result', 'progress'].map(type => object({
      requestId: localId, sequence: integer(), type: literal(type), payload: json,
    })),
    object({ requestId: localId, sequence: integer(), type: literal('usage'), usage: ref('UsageSnapshot') }),
    object({ requestId: localId, sequence: integer(), type: literal('resource'), resource: ref('ResourceRef') }),
    object({ requestId: localId, sequence: integer(), type: literal('finish'), reason: string(), result: ref('OperationResult') }, ['requestId', 'sequence', 'type', 'reason']),
    object({ requestId: localId, sequence: integer(), type: literal('error'), error: ref('ContractError') }),
    object({ requestId: localId, sequence: integer(), type: literal('cancelled'), reason: string() }),
  ] },
  ChannelSnapshot: object({
    packageId: id, packageVersion: semver, providerId: id, state: enumeration(['ready', 'pending', 'disabled', 'error', 'unknown']),
    accounts: array(ref('AccountSummary')), models: array(ref('ModelDescriptor')), usage: array(ref('UsageSnapshot')),
    actions: array(ref('ActionDescriptor')), dependencies: array(ref('RuntimeDependency')), source: evidence,
    error: ref('ContractError'),
  }, ['packageId', 'packageVersion', 'providerId', 'state', 'accounts', 'models', 'usage', 'actions', 'dependencies', 'source']),
  DescribeResult: object({ packageId: id, version: semver, providers: array(ref('ProviderDescriptor')), contributes: ref('Contributions') }),
}

/** Authored method contract, never evidence that a host implements the methods. */
export const PROVIDER_METHODS = Object.freeze({
  describe: 'DescribeResult',
  'auth.methods': 'AuthMethod[]', 'auth.begin': 'AuthSession', 'auth.step': 'AuthSession', 'auth.cancel': 'AuthSession',
  'accounts.list': 'AccountSummary[]', 'accounts.refresh': 'AccountSummary', 'accounts.logout': 'AccountSummary',
  'accounts.update': 'AccountSummary',
  'models.list': 'ModelDescriptor[]', 'models.refresh': 'ModelDescriptor[]',
  'request.prepare': 'PreparedRequest', 'request.execute': 'AsyncIterable<ExecuteEvent>',
  'usage.read': 'UsageSnapshot', 'actions.invoke': 'ActionInvocation', 'tools.call': 'OperationResult',
  'operations.create': 'OperationHandle | OperationResult', 'operations.get': 'OperationHandle',
  'operations.watch': 'AsyncIterable<ExecuteEvent>', 'operations.cancel': 'OperationHandle',
  'operations.result': 'OperationResult', 'resources.read': 'AsyncIterable<Uint8Array>',
})

export function schemaDocument() {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://ofm.local/contracts/provider-api-3',
    title: 'OFM Native Provider API 3 contracts',
    $defs: CONTRACT_SCHEMAS,
    $ref: '#/$defs/ManifestV3',
  }
}
