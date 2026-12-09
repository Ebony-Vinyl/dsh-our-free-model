# F03 mechanism handoff evidence

Implemented only `src/plugin-platform/auth/**`; verification logs are in the separately authorized `.verify/F03-agent/`. No existing account/core module, SDK, production entry, extension package, registry, credential store, or Git state was written. No external login, real user data, upstream business import, publication, or subagent was used. The existing OFM index store was read for design audit; all implementation here is independent host mechanism code.

## Reproducible verification

```text
node src/plugin-platform/auth/scripts/verify.mjs
```

Final observed result: exit code **0**, **70 tests passed**, **0 failed/cancelled/skipped/todo**, one suite, duration **278581.2375 ms**. The finite wrapper invokes the required `node --test src/plugin-platform/auth/tests/auth.test.mjs` and saves the complete output to `.verify/F03-agent/auth-tests.log`, with the exact command, rc, timestamps, timeout and signal in `.verify/F03-agent/auth-test-run.json`.

The first mechanism baseline before the parent added mandatory policy completed with **57/57** and rc=0; it is retained separately as `baseline-auth-tests.log` and `baseline-auth-test-run.json`. It is superseded by the final 70-test run. Source syntax checks are in `06-syntax.log`; they used `node --check <each .mjs>` with a 10-second per-command timeout. Read/audit logs are `01-requirements.log`, `02-audit.log`, `03-contract-details.log`, `04-smoke.log`, and `05-validator-audit.log`. The first attempted read command had a quoting syntax failure before it accessed project data; it was replaced by the logged Python-driven reads.

No original test-target behavior was weakened to obtain these results. All fixtures are explicit. Tests use actual filesystem IO, platform permission inspection, AES-GCM, process restarts and separate Node processes. Staging-path obstruction is a real filesystem write failure, not a fake persistence adapter.

## Capability-to-test map

| Mechanism | Test evidence |
|---|---|
| Private encrypted storage and actual key/file permissions | AES-GCM disk inspection, actual Windows DACL verification, permissive ACL rejection, hardlink rejection |
| Persistence before credential use | Authentication persistence failure before and after adapter success; metadata failure; refresh failure verified again in a separate process |
| Format/authentication fail-closed | Missing key, authenticated-ciphertext tampering, unknown version, abandoned staging file recovery |
| Exclusive authority and restart | Same-process and separate-process refusal, clean release, killed-process recovery, abandoned guard refusal, owner nonce replacement, shared concurrent close completion |
| Dynamic API-key/manual import/form/device/QR/browser | Each kind drives begin/wait/step/completion with a registered fixture adapter; required request/open/present ports and no-capability refusal |
| OAuth association | Random nonce and PKCE/S256, callback allowlist, nonce/state/URI mismatch, raw callback code exclusion, PKCE private recovery across restart |
| Public/private boundary | SDK public DTO validation; unknown-key private values, adapter text, callback codes and verifier absent from snapshots/exports; fixed sanitized errors; private host presentation/credential ports |
| Lifecycle and recovery | Cancellation during begin/step, expiration of uncooperative adapter, expiration despite persistence failure, resumable waiting state, nonresumable and crashed-pending restart refusal, changed-method refusal |
| Multiple accounts | Package/provider/account tuple separation, detached DTOs, rename/order/model allowlist, concurrent mutations surviving restart |
| Refresh authority | Twenty-way singleflight, expired-credential renewal, revision precheck, timeout, per-waiter cancellation, actual disk failure preserving old state, close versus late refresh |
| Revocation races | Disable/logout/remove/rename versus refresh, disable+re-enable versus old refresh, bound reauthentication versus removal/logout/disable, private lease abortion, successful reauthentication invalidating old refresh/lease |
| User exclusion policy | Explicit injected synchronous policy, missing/false/throwing/async refusal, separate create/import/enable checks, mid-auth and mid-refresh policy change, old-account export/logout/remove preserved |

## Remaining integration and limits

This is mechanism evidence, not an F03 PASS or a real-provider acceptance result. The parent independently reruns the suite and reviews the core code. Production wiring through `src/extensions.js`/F25 and the worker capability bridge remains with the parent. No real OAuth/device/browser provider, callback listener, UI, network capability, provider refresh protocol, upstream revocation, or legacy user migration was performed.

The host must inject the single SDK exclusion authority as the documented `policy` port and must enforce package/provider/account scope before invoking either private `with*` port. No direct worker/RPC binding is supplied. Native authentication can resume its own v1 waiting sessions; legacy account migration belongs to F16 and is not silently performed. Unsupported/corrupt native vault versions are rejected and preserved.

The key is a private filesystem key, not an OS keychain/DPAPI credential. This Windows run verifies user/SYSTEM ACL protection; POSIX implementation has not been executed here. Windows durability is reported precisely as file fsync plus atomic rename; no stronger power-loss guarantee is claimed. Local cooperative locking rejects reused/live PIDs, does not steal another owner, and can conservatively require manual recovery of an abandoned acquisition guard. Network-filesystem/distributed locking is not implemented.

Private callbacks already holding JavaScript strings can retain them. The trusted transport must honor the inner AbortSignal and avoid logging or exporting authenticated requests/responses. The authority rejects late results and prevents reintroducing credentials, but cannot undo an upstream request already sent. Policy changes are checked at boundaries; the host owns cancellation of already active work when global policy changes.
