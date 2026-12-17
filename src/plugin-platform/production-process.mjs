// This capability never crosses application RPC. Reviewed host profiles select
// an already installed immutable helper; a package cannot choose a command.
import { assertContract } from '../../packages/plugin-sdk/src/index.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
export function createProductionProcessPorts({ manager, profiles = {}, packageId, artifactDigest, manifest, validateScope }) {
  const registered = new Map(Object.entries(profiles).map(([key, value]) => [key, structuredClone(value)]))
  return Object.freeze({
    async open(input) {
      if (!input || Object.keys(input).some(key => !['helperId', 'profileId', 'accountRef', 'sessionId', 'homeId', 'credentialRef', 'expectedRevision', 'artifactDigest', 'transactionId', 'isolatedHome', 'privateFiles', 'environment', 'signal'].includes(key))) fail('NATIVE_PROCESS_SCOPE_DENIED')
      assertContract('AccountRef', input.accountRef)
      if (input.accountRef.packageId !== packageId || !manifest.contributes.providers?.some(row => row.id === input.accountRef.providerId) || input.isolatedHome !== true || input.artifactDigest !== undefined && input.artifactDigest !== artifactDigest || !manifest.permissions.helpers?.includes(input.helperId) || !/^[A-Za-z0-9_.-]{1,128}$/.test(input.profileId ?? '')) fail('NATIVE_PROCESS_SCOPE_DENIED')
      const profile = registered.get(`${input.helperId}/${input.profileId}`)
      if (!manager?.startBytes || !profile?.dependency) fail('NATIVE_PROCESS_PROFILE_NOT_READY')
      const environment = input.environment ?? {}, allowed = profile.allowedEnvironment ?? {}
      if (!environment || typeof environment !== 'object' || Array.isArray(environment) || Object.entries(environment).some(([name, value]) => !Object.hasOwn(allowed, name) || value !== allowed[name])) fail('NATIVE_PROCESS_SCOPE_DENIED')
      const fixed = profile.environment ?? {}, names = profile.homeEnvironment ?? []
      if (Object.entries(fixed).some(([name, value]) => !/^[A-Z][A-Z0-9_]{0,127}$/.test(name) || typeof value !== 'string' || value.includes('\0')) || !Array.isArray(names) || names.some(name => !/^[A-Z][A-Z0-9_]{0,127}$/.test(name))) fail('NATIVE_PROCESS_SCOPE_DENIED')
      if (typeof validateScope !== 'function') fail('NATIVE_PROCESS_SCOPE_DENIED')
      const bound = { accountRef: structuredClone(input.accountRef), expectedRevision: input.expectedRevision, credentialRef: input.credentialRef ? structuredClone(input.credentialRef) : undefined, transactionId: input.transactionId }
      await validateScope(bound)
      return manager.startBytes({ dependency: profile.dependency, packageId, providerId: input.accountRef.providerId, accountRef: input.accountRef, sessionId: input.sessionId,
        permissions: { ...manifest.permissions, helpers: [profile.dependency.id] },
      }, { artifactDigest, homeId: input.homeId, privateFiles: input.privateFiles, environment: { ...fixed, ...environment }, homeEnvironment: names, signal: input.signal, lifetimeMs: profile.lifetimeMs,
        validate: () => validateScope(bound),
      })
    },
  })
}

export function validateProcessAccount(authority, packageId, input) {
  if (!authority) fail('NATIVE_AUTHORITY_NOT_READY')
  if (input.transactionId) return authority.auth.get(input.transactionId).then(session => {
    if (session.packageId !== packageId || session.providerId !== input.accountRef.providerId || !['pending', 'waiting'].includes(session.state) || session.accountRef && !same(session.accountRef, input.accountRef)) fail('NATIVE_PROCESS_SCOPE_DENIED')
  })
  const account = authority.accounts.get(input.accountRef)
  if (!account.enabled || !account.credential || !['ready', 'expired'].includes(account.state) || !Number.isSafeInteger(input.expectedRevision) || account.revision !== input.expectedRevision || input.credentialRef && !same(input.credentialRef, account.credential)) fail('NATIVE_PROCESS_SCOPE_DENIED')
}
