# F24 helper mechanism evidence

This is the implementing agent's mechanism evidence, not the task's final PASS.
The parent must independently rerun the frozen files and check production host
wiring, caller boundaries, and final candidate identity. The helpers module does
not register itself in the production entry or the shared verification selector.

## Reproduction

```text
node src/plugin-platform/helpers/scripts/verify.mjs
```

The nonempty suite uses an outer 420-second process limit, a 400-second suite
limit, and finite individual tests. The complete final output and command/rc/
timestamps are `.verify/F24-agent/helpers-tests.log` and
`.verify/F24-agent/helpers-test-run.json`. File hashes, source-tree digest, both
repositories' read-only HEAD/worktree snapshots, environment and test totals are
recorded in `.verify/F24-agent/handoff.json` after the final run. No Git writes or
release actions are performed by this agent.

The frozen implementation's final mechanism run returned **rc 0: 38 tests,
38 passed, 0 failed/cancelled/skipped**, in **200902.9767 ms** on Windows. Every
source/fixture edit preceded that run. The only documentation change during the
run corrected the policy adapter example; it did not alter executed bytes.

## Capability mapping

| Mechanism | Actual evidence in `tests/helpers.test.mjs` |
|---|---|
| Inert registration; dependency/permission disclosure | `registration is inert; plan discloses locked transitive versions, bytes, purpose and permissions` |
| Absolute locked runtime, empty PATH, omitted user secrets, real execution and reopen | `prepare verifies bytes, uses an absolute locked Node runtime with empty PATH, and survives restart` |
| Lock digest covers payload, launch, permissions, transitive refs | `content, launch, permissions or transitive-lock tampering fails digest validation before IO` |
| Exact platform, missing dependency, version conflict, unsafe file identity | `unknown platform, missing transitive dependency, same-version content conflict and unsafe paths are rejected` |
| Missing source stays unavailable | `a locked remote/source entry remains NOT_READY without an injected byte source` |
| Hash/size failure and successful retry | `wrong or truncated artifact bytes never install; retry can install correct locked bytes` |
| Interrupted preparation, actual restart, bounded uncooperative host source | `cancel interrupted preparation removes staging and retry succeeds after a manager restart`; `uncooperative source is bounded by preparation timeout and never becomes installed` |
| Actual filesystem obstruction and retry | `actual installation IO failure leaves no ready artifact and a later retry recovers` |
| Recheck installed bytes; reject unlocked extra files | `artifact tampering and unexpected files are detected before any new process starts` |
| Discard incomplete staging/session state; never auto-execute | `restart discards abandoned staging/session directories and never replays an executable` |
| Required policy/grant/caller permissions/account scope | `policy, actual package helper permission, account scope and host authorization are all required` |
| Full transitive permission disclosure and enforcement | `transitive runtime permissions are disclosed to authorization and required from the caller` |
| Reject asynchronous policy mistakes without an unhandled rejection | `rejected async policy and authorization decisions deny safely without an unhandled rejection` |
| Policy revocation during RPC and before private file operations | `policy revocation blocks private file access and a late RPC result rejects and closes the session` |
| Method/pending bounds, reply correlation, fixed errors | `bounded RPC correlates replies and rejects unlisted methods, too many calls and private remote errors` |
| Malformed/oversized/wrong-id output and independent recovery | Three `invalid ... RPC output closes only its owned helper process` cases |
| Nonce/readiness deadline, call deadline/abort | Two `readiness ... never reports a ready session and startup is bounded` cases; `RPC deadline and caller cancellation kill the owned session rather than leaving background work` |
| Package/account state separation; fault does not stop another package | `different packages and accounts have separate private cwd/files; stopping one leaves another alive`; `direct helper exit kills otherwise persistent descendants and leaves another package session usable` |
| Host file boundary rejects traversal, ADS/devices/junction and size excess | `file API rejects traversal, absolute paths, alternate streams, reserved devices, symlinks and byte overflow` |
| Actual Windows Job ownership of detached root/child/grandchild | `real Windows Job Object terminates detached child and grandchild when the helper is stopped` |
| Direct helper exit and premature host exit cleanup | `direct helper exit kills otherwise persistent descendants and leaves another package session usable`; `host crash closes its Job through a bound process handle and a new manager recovers stale ownership` |
| Actual listener owner, nonce handshake, released port, reject foreign owner | `nonce-bound loopback listener is actually owned by the helper session`; `helper cannot claim a listener owned by a different host process` |
| PID handoff is checked independently against Windows parent/image | `mutable PID handoff cannot forge an unrelated root process identity` |
| Locked auth operations, immutable scope, integer revision, missing port | `auth bridge exposes only locked operations and bound account/revision, never a credential authority`; `missing auth port is NOT_READY and cannot be replaced by an unrestricted worker callback` |
| Real F03 private authority, initial account-free login, stale CAS rejection, persisted replacement/refresh/reopen | `provider-bound initial login needs no fabricated account; restricted port commits, rejects stale CAS and refreshes through real F03 persistence` |
| Uninstall stops tree, rejects in-use runtime, reinstall | `uninstall stops active helpers, preserves unrelated data, and refuses a runtime still needed by an installed helper` |
| Start/uninstall serialization | `concurrent startup and uninstall serialize validation and process ownership before removing bytes` |
| Concurrency, close/start races, close with pending RPC | `global/package concurrency limits are enforced without impacting an active session`; `close during pending startup or RPC aborts ownership and rejects all later work` |
| Live manager exclusion, preserved abandoned guard, unknown-version refusal | `manager excludes a concurrent owner, preserves abandoned guards, and rejects unknown state versions` |

The tests use actual temporary directories, byte copying/hash checks, DACL
enforcement by the manager, executable processes, detached descendants, forced
host termination, loopback listeners, and the real F03 encrypted vault. The
source/RPC/provider protocols and account contents are deterministic fixtures;
there is no real provider login or user credential operation. No fixture token or
raw credential is included in the reports.

## Retained iterations

- `iteration-1-helpers-tests.log`: original failure; exposed shared fixture mutation
  and Windows cleanup timing, subsequently corrected.
- `iteration-2-helpers-tests.log`: prior 32-case baseline, all passed before later
  security/interop regression additions.
- `iteration-3-helpers-tests.log`: invalidated non-final run. The agent edited the
  fixture script while the suite was active, so later preparations correctly
  rejected bytes that differed from the captured lock. The reason is explicitly
  recorded in `iteration-3-reason.txt`; this run is not acceptance evidence.
- `11-auth-policy-focused.log` and `12-f03-focused.log`: retained fixture-adapter
  mistakes (missing AuthMethod fields, then wrong refresh return shape).
- `13-f03-lifecycle-focused.log`: corrected actual F03 and lifecycle integration
  passed before the final Windows root identity hardening.

## Limits requiring later verification

Only the actual running Windows platform and a local locked Node/script fixture
are demonstrated. Native helpers are reviewed same-user processes, not an OS
sandbox. Browser/session business logic, real provider CLI programs, Bun, actual
WASM execution, every other platform, signed/downloaded runtime distribution,
shared manifest registration and packaged-product startup remain unverified by
this mechanism suite. Non-Windows port ownership is deliberately unavailable.

The auth port performs bounded, scoped auth operations and credential CAS/refresh
inside the host; it has no raw credential retrieval API. A production adapter
must bind its auth transaction/nonce and sanitize outputs, honor cancellation,
and remain private to the host. Unknown state/abandoned guards are preserved for
host-directed recovery rather than guessed migration. A final integration must
connect the authoritative identity policy and actual approval/capability checks.
