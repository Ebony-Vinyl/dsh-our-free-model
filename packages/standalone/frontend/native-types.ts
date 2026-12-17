export interface NativeScope { packageId: string; providerId: string }
export interface NativeAccountRef extends NativeScope { accountId: string }
export interface NativeError { code: string; message: string }
export interface NativeSchema { type?: string; properties?: Record<string, any>; required?: string[] }
export interface NativeMethod { id: string; label: string; kind: string; inputSchema: NativeSchema; resumable: boolean; extensions?: { importKind?: string } }
export interface NativeMethodAvailability { method: NativeMethod; available: boolean; missingCapabilities: string[]; reason?: string }
export interface NativeAccount {
  accountRef: NativeAccountRef; revision: number; label: string; enabled: boolean; order?: number
  state: string; maskedHint?: string | null; modelAllowlist?: string[]; region?: string | null; plan?: string | null; error?: NativeError
}
export interface NativeModel { id: string; name?: string; upstreamId?: string; operationKinds: string[]; contextWindow?: number | null; maxOutput?: number | null; tools?: boolean | null }
export interface NativeUsage {
  state: string; credits: number | null; calls: number | null; plan: string | null; fetchedAt: number | null
  windows: { id: string; state: string; unit: string; used: number | null; limit: number | null; remaining: number | null }[]
}
export interface NativeAction { id: string; label: string; kind: string; inputSchema: NativeSchema; sideEffects: string[] }
export interface NativeChannel extends NativeScope {
  name: string; packageVersion: string; state: string; authMethods: NativeMethodAvailability[]; accounts: NativeAccount[]
  models: NativeModel[]; actions: NativeAction[]; error?: NativeError
}
export interface NativeSession extends NativeScope {
  transactionId: string; nonce: string; state: string; expiresAt: number; callbackUri?: string; accountRef?: NativeAccountRef; error?: NativeError
}
export interface NativePresentation { url?: string; userCode?: string; message?: string; inputSchema?: NativeSchema; pollIntervalMs?: number }
