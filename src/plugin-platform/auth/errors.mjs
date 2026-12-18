const messages = Object.freeze({
  AUTH_STORAGE_WRITE_FAILED: 'Private credential storage could not commit.',
  AUTH_STORAGE_READ_FAILED: 'Private credential storage could not be read.',
  AUTH_COMMIT_UNCERTAIN: 'Credential commit durability is uncertain; reopen the authority.',
  AUTH_STORAGE_CORRUPT: 'Private credential storage is invalid or cannot be authenticated.',
  AUTH_STORAGE_VERSION: 'Private credential storage requires a different host version.',
  AUTH_STORAGE_UNSAFE: 'Private credential storage permissions or file identity are unsafe.',
  AUTH_LOCKED: 'Another credential authority owns this directory.',
  AUTH_LOCK_RECOVERY_REQUIRED: 'Credential lock recovery requires operator inspection.',
  AUTH_CLOSED: 'The credential authority is closed.',
  AUTH_INVALID_INPUT: 'Authentication input is invalid.',
  AUTH_PROVIDER_UNKNOWN: 'This provider has not registered an authentication adapter.',
  AUTH_METHOD_UNAVAILABLE: 'This authentication method is not connected to the required host capabilities.',
  AUTH_METHOD_CHANGED: 'This authentication method changed; begin a new session.',
  AUTH_ACCOUNT_NOT_FOUND: 'The account no longer exists.',
  AUTH_ACCOUNT_UNAVAILABLE: 'The account is disabled, logged out, or expired.',
  AUTH_REVISION_CONFLICT: 'The account changed; a stale credential update was rejected.',
  AUTH_SESSION_NOT_FOUND: 'This authentication session does not exist.',
  AUTH_CORRELATION_FAILED: 'Authentication transaction, nonce, state, or callback does not match.',
  AUTH_SESSION_TERMINAL: 'This authentication session has already ended.',
  AUTH_BUSY: 'An authentication step is already running.',
  AUTH_CANCELLED: 'Authentication was cancelled.',
  AUTH_EXPIRED: 'Authentication expired.',
  AUTH_RESTART_REQUIRED: 'This authentication session must restart after host recovery.',
  AUTH_ADAPTER_FAILED: 'The authentication adapter could not complete this operation.',
  AUTH_RESPONSE_HEADERS_TOO_LARGE: 'The upstream response headers exceeded the allowed size.',
  AUTH_ADAPTER_INVALID: 'The authentication adapter returned an invalid result.',
  AUTH_REFRESH_UNAVAILABLE: 'This provider has no connected credential refresh adapter.',
  AUTH_POLICY_UNAVAILABLE: 'The host account policy is not connected.',
  AUTH_POLICY_DENIED: 'The host account policy does not permit this operation.',
})

/** Only fixed messages cross the auth boundary. Upstream Error/cause objects never do. */
export class AuthError extends Error {
  constructor(code) {
    super(messages[code] ?? 'Authentication operation failed.')
    this.name = 'AuthError'
    this.code = Object.hasOwn(messages, code) ? code : 'AUTH_ADAPTER_FAILED'
  }
  toJSON() { return { code: this.code, message: this.message } }
}
export function fail(code) { throw new AuthError(code) }
export function safeError(error, fallback = 'AUTH_ADAPTER_FAILED') {
  return error instanceof AuthError ? new AuthError(error.code) : new AuthError(fallback)
}
export function contractError(code) {
  const error = new AuthError(code)
  return { code: error.code, message: error.message, stage: 'auth', retryable: false }
}
