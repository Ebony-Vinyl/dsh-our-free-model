#!/usr/bin/env node
/** Only SDK-local outputs are writable here. Cross-repo sync is explicit. */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { CONTRACT_SCHEMAS, SDK_CONTRACT, PROVIDER_METHODS, PLUGIN_ENTRYPOINT, schemaDocument } from '../src/spec.mjs'
import { contractVectors } from '../src/vectors.mjs'
import { allManifestSchemaDocument, LEGACY_MANIFEST_SCHEMAS } from '../src/legacy-schema.mjs'
import { manifestEntryVectors } from '../src/manifest-vectors.mjs'

export const SDK_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const json = value => JSON.stringify(value, null, 2) + '\n'
export const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex')

function tsType(schema) {
  if (schema === true) return 'unknown'
  if (schema === false) return 'never'
  if (schema.$ref) return schema.$ref.slice('#/$defs/'.length)
  if (Object.hasOwn(schema, 'const')) return JSON.stringify(schema.const)
  if (schema.enum) return schema.enum.map(value => JSON.stringify(value)).join(' | ')
  if (schema.anyOf || schema.oneOf) return (schema.anyOf ?? schema.oneOf).map(branch => `(${tsType(branch)})`).join(' | ')
  if (schema.type === 'object') {
    const props = Object.entries(schema.properties ?? {}).map(([key, value]) => `  ${JSON.stringify(key)}${(schema.required ?? []).includes(key) ? '' : '?'}: ${tsType(value)};`)
    if (schema.additionalProperties) props.push(`  [key: string]: ${tsType(schema.additionalProperties)}${props.length && schema.additionalProperties !== true ? ' | undefined' : ''};`)
    return props.length ? `{\n${props.join('\n')}\n}` : 'Record<string, never>'
  }
  if (schema.type === 'array') return `Array<${tsType(schema.items)}>`
  if (schema.type === 'integer') return 'number'
  return schema.type ?? 'unknown'
}

const apiTypes = `
/** Interfaces describe host/provider responsibilities; no host is implemented by this SDK. */
export interface PackageContext {
  packageId: string;
  requestId: string;
  signal: AbortSignal;
  sessionId?: string;
  turnId?: string;
}
export interface ProviderContext extends PackageContext { providerId: string }
export interface AccountContext extends ProviderContext { accountRef: AccountRef }
export type ExecutionContext = AccountContext;
/** Mechanism entrypoint only; ProviderApi3 service adapters are separate. */
export interface NativeFactoryContext { readonly contract: 'ofm-native-mechanism/1'; readonly packageId: string; readonly version: string }
export interface NativeCallContext { readonly requestId: string; readonly accountRef?: AccountRef; readonly signal: AbortSignal }
export type NativeHandler = (input: JsonValue, context: NativeCallContext) => JsonValue | Promise<JsonValue> | AsyncIterable<JsonValue>;
export type NativePluginDefinition = Partial<Record<'providers' | 'channels' | 'enhancements' | 'tools' | 'hooks' | 'pages' | 'panels' | 'menus' | 'agents', Record<string, Record<string, NativeHandler>>>>;
export type NativePluginFactory = (context: NativeFactoryContext) => NativePluginDefinition | Promise<NativePluginDefinition>;
export interface ProviderApi3 {
  describe(context: PackageContext): Promise<DescribeResult>;
  auth?: {
    methods(context: ProviderContext): Promise<AuthMethod[]>;
    begin(context: ProviderContext, input: AuthBeginInput): Promise<AuthSession>;
    step(context: ProviderContext, session: AuthSession, input: AuthStepInput): Promise<AuthSession>;
    cancel(context: ProviderContext, session: AuthSession, input: Pick<AuthStepInput, 'transactionId' | 'nonce'>): Promise<AuthSession>;
  };
  accounts?: {
    list(context: ProviderContext): Promise<AccountSummary[]>;
    update(context: AccountContext, mutation: AccountMutation): Promise<AccountSummary>;
    refresh(context: ExecutionContext, expectedRevision: number): Promise<AccountSummary>;
    logout(context: ExecutionContext, revokeRemote: boolean): Promise<AccountSummary>;
  };
  models?: { list(context: ExecutionContext): Promise<ModelDescriptor[]>; refresh(context: ExecutionContext): Promise<ModelDescriptor[]> };
  request?: {
    prepare(context: ExecutionContext, request: RequestEnvelope): Promise<PreparedRequest>;
    execute(context: ExecutionContext, request: RequestEnvelope): AsyncIterable<ExecuteEvent>;
  };
  usage?: { read(context: ExecutionContext): Promise<UsageSnapshot> };
  actions?: { invoke(context: ExecutionContext, invocation: ActionInvocation): Promise<ActionInvocation> };
  tools?: { call(context: ExecutionContext, toolId: string, input: JsonValue): Promise<OperationResult> };
  hooks?: { handle(context: AccountContext, hookId: string, event: HostEvent): Promise<HostEvent> };
  agents?: { run(context: ProviderContext, agentId: string, input: JsonValue): AsyncIterable<HostEvent> };
  pages?: { rpc(context: ProviderContext, pageId: string, method: string, input: JsonValue): Promise<JsonValue> };
  operations?: {
    create(context: ExecutionContext, request: RequestEnvelope): Promise<OperationHandle | OperationResult>;
    get(context: ExecutionContext, handle: OperationHandle): Promise<OperationHandle>;
    watch(context: ExecutionContext, handle: OperationHandle): AsyncIterable<ExecuteEvent>;
    cancel(context: ExecutionContext, handle: OperationHandle): Promise<OperationHandle>;
    result(context: ExecutionContext, handle: OperationHandle): Promise<OperationResult>;
  };
  resources?: { read(context: ExecutionContext, resource: ResourceRef): AsyncIterable<Uint8Array> };
}
export interface HostCapabilities { manifestVersions?: number[]; providerApis?: number[]; providerApiVersion?: string; hostVersion?: string; platform?: string; operationKinds?: string[]; contributionKinds?: string[]; capabilities?: string[]; runtimeDependencies?: Array<{id: string; version: string; sha256: string; state: 'ready' | 'missing' | 'error'}> }
export interface Negotiation { state: 'legacy' | 'pending' | 'compatible'; compatible: boolean; apiCompatible: boolean; reasons: Array<{ code: string; message: string }>; missingOptional: string[]; schemaVersion: unknown; providerApi?: number }
export declare const SDK_CONTRACT: 'ofm-provider-api/3';
export declare const PLUGIN_API_VERSION: '2.0.0';
export declare const PLUGIN_KINDS: Set<string>;
export declare const PAGE_ICONS: Set<string>;
export declare const PLUGIN_CAPABILITIES: Set<string>;
export declare function parseLegacyManifest(raw: unknown, options?: {source?: string}): Record<string, unknown>;
export declare function safePluginPath(value: unknown): string | null;
export declare function satisfiesApiVersion(range: string, host?: string): boolean;
export declare const MANIFEST_SCHEMA_VERSION: 3;
export declare const PROVIDER_API_VERSION: 3;
export declare const CONTRIBUTION_KINDS: readonly string[];
export declare const OPERATION_KINDS: readonly string[];
export declare const PLUGIN_ENTRYPOINT: Readonly<{ export: 'createPlugin'; contextContract: 'ofm-native-mechanism/1'; factoryArguments: string[]; handlerArguments: string[]; contributionGroups: readonly string[]; results: string[]; streamFlowControl: 'pull-credit-1'; lifetime: 'lease-until-done-cancel-error' }>;
export declare const CONTRACT_SCHEMAS: Record<string, unknown>;
export declare const PROVIDER_METHODS: Record<string, string>;
export declare function schemaDocument(): Record<string, unknown>;
export declare function allManifestSchemaDocument(): Record<string, unknown>;
export declare const LEGACY_MANIFEST_SCHEMAS: Record<string, unknown>;
export declare function schemaByName(name: string): Record<string, unknown>;
export declare function validateSchema(schema: unknown, value: unknown, options?: { definitions?: Record<string, unknown>; path?: string }): Array<{path: string; message: string}>;
export declare function validateContract(name: string, value: unknown): {ok: boolean; issues: Array<{path: string; message: string}>};
export declare function assertContract<T>(name: string, value: T): T;
export declare class ContractValidationError extends TypeError { code: 'CONTRACT_INVALID'; contract: string; issues: Array<{path: string; message: string}> }
export declare function classifyManifest(raw: unknown): {kind: 'invalid' | 'legacy' | 'native' | 'unsupported'; schemaVersion: unknown};
export declare function normalizeManifestV3(raw: unknown): ManifestV3;
export declare function satisfiesProviderApiRange(range: string, version: string): boolean;
export declare function negotiateManifest(raw: unknown, host?: HostCapabilities): Negotiation;
export declare function toLegacyViewV3(raw: unknown, options?: {source?: string; host?: HostCapabilities}): ManifestV3 & {kind: string; kinds: string[]; type: string; pages: PageDescriptor[]; apiCompatible: boolean; negotiation: Negotiation; essential: boolean};
export declare function accountKey(accountRef: AccountRef): string;
export declare function applyCredentialRevision(account: AccountSummary, update: CredentialUpdate): AccountSummary;
export declare function createSingleFlight(): <T>(accountRef: AccountRef, operation: () => Promise<T> | T) => Promise<T>;
export declare function transitionAuth(session: AuthSession, event: {transactionId: string; nonce: string; callbackUri?: string; state: AuthSession['state']; error?: ContractError}, options?: {now?: number}): AuthSession;
export declare function transitionOperation(handle: OperationHandle, nextState: OperationHandle['state'], options: {accountRef: AccountRef; error?: ContractError; progress?: number}): OperationHandle;
export declare function validateExecuteSequence(events: ExecuteEvent[]): {requestId: string; eventCount: number; terminal: string};
export declare function sortHooks(hooks: HookDescriptor[]): HookDescriptor[];
export interface IdentityPolicyOptions { migrations?: Record<string, string[]> }
export declare function excludedIdentity(identity: unknown, options?: IdentityPolicyOptions): string | null;
export declare function assertIdentityAllowed(identity: unknown, action: string, options?: IdentityPolicyOptions): void;
export declare function filterContributions<T>(contributions: T[], options?: IdentityPolicyOptions): {allowed: T[]; excluded: T[]};
export declare function assessPackageContributions<T>(identity: unknown, contributions: T[], action?: string, options?: IdentityPolicyOptions): {decision: 'ALLOW' | 'FILTER_REQUIRED' | 'EXCLUDED' | 'REVIEW_REQUIRED' | 'LEGACY_DATA_ONLY'; allowed: T[]; excluded: T[]; packageIdentity: string | null};
export declare function assessManifestAdmission(manifest: Record<string, unknown>, action?: string, options?: IdentityPolicyOptions): ReturnType<typeof assessPackageContributions>;
`

export function generatedOutputs() {
  const schema = schemaDocument()
  const types = '// Generated by scripts/generate.mjs from src/spec.mjs. Do not edit.\n'
    + Object.entries({ ...CONTRACT_SCHEMAS, ...LEGACY_MANIFEST_SCHEMAS }).map(([name, value]) => `export type ${name} = ${tsType(value)};`).join('\n\n')
    + '\nexport type ManifestRaw = LegacyManifestV1Raw | LegacyManifestV2Raw | ManifestV3;\n'
    + '\n' + apiTypes
  return new Map([
    ['generated/contracts.schema.json', json(schema)],
    ['generated/manifest-v3.schema.json', json({ ...schema, title: 'OFM manifest 3' })],
    ['generated/all-manifests.schema.json', json(allManifestSchemaDocument())],
    ['generated/manifest-entry-vectors.json', json({ contract: 'ofm-common-manifest-structure', vectors: manifestEntryVectors() })],
    ['generated/index.d.ts', types],
    ['generated/contract-vectors.json', json({ contract: SDK_CONTRACT, vectors: contractVectors() })],
    ['generated/provider-methods.json', json({ contract: SDK_CONTRACT, methods: PROVIDER_METHODS })],
    ['generated/plugin-entrypoint.json', json(PLUGIN_ENTRYPOINT)],
  ])
}

export function checkOrGenerate({ check = false } = {}) {
  const mismatches = []
  for (const [relative, content] of generatedOutputs()) {
    const target = path.join(SDK_ROOT, relative)
    if (check) {
      if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== content) mismatches.push(relative)
    } else {
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, content)
    }
  }
  if (mismatches.length) throw new Error(`SDK generated outputs are stale: ${mismatches.join(', ')}`)
  return { files: generatedOutputs().size, check }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.slice(2).some(value => value !== '--check')) throw new Error('Usage: node scripts/generate.mjs [--check]')
  console.log(JSON.stringify(checkOrGenerate({ check: process.argv.includes('--check') })))
}
