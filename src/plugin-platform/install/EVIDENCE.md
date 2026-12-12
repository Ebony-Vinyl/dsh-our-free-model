# F08 capability evidence

All packages, keys, source authorities and data in these tests are synthetic mechanism fixtures. Downloading and executing a fixture proves the installation mechanism; it does not certify any real upstream provider or credential flow. Tests build actual artifacts with F06, produce an Ed25519-signed native index, fetch through actual F07, verify with actual SDK-bound F06 and invoke actual F02 workers. There is no production sibling import.

| Capability | `transactions.test.mjs` evidence |
|---|---|
| Resolve → actual bytes → full verification → staging → activation/reopen | `actual signed F07 -> full F06 verification -> F02 install, invoke, close/reopen identity` |
| No accidental execution / explicit preflight | `metadata install never executes failing top-level code; explicit preflight can reject` |
| Version ordering, stable/preview, pin/unpin, batch update | `stable/preview, exact version, pin/unpin and batch update use existing version ordering` |
| Transitive graph, exact constraints, bounded backtracking | `transitive exact package graph is topological and backtracks conflicting newest versions` |
| Cycles, unsupported ranges, digest/source conflicts | `cycles, unsupported range, exact digest and cross-source conflicts deny without activation` |
| Source retained, admission and compatibility | `source identity stays fixed on update and incompatible/admission metadata cannot be selected` |
| Plan ownership, forgery, staleness, revoked source lock | `retained plans reject forgery, foreign copies, stale settings and revoked F07 lock` |
| Trusted port required, runtime/store ownership | `missing trusted verifier, nonempty runtime and live manager ownership refuse safely` |
| Corrupt/truncated/extra/traversal/Windows path bytes | `actual F06 byte corruption, truncation, extra files and path aliases reject before commit` |
| Grant/key revocation despite cache | `cached artifacts still require live source grant and trust at fetch time` |
| Isolated schema migration, actual code rollback + compatible data | `isolated migration changes data version, real rollback restores compatible historical data and code` |
| Failure, missing migration, timeout and revoked late write | `migration failure, missing migration and timeout preserve original code/data and revoke late writes` |
| Locked builtin fallback, overlay data retain/delete | `builtin overlay uninstall restores locked baseline; retained overlay data and delete mode are distinct` |
| All nine contribution groups, active worker stop, generations | `all nine contribution kinds and active worker are revoked by disable/uninstall; generation always changes` |
| Data retain/delete, boundaries and file size cap | `ordinary uninstall retain reuses data, delete removes all old generations, traversal and oversized data deny` |
| Immutable version after delete/restart/different signed source | `verified same id/version digest is immutable after uninstall and restart with a different approved source key` |
| SDK, full descriptor id, runtime digest, signed manifest binding | `F06 verifier adapter binds expected SDK, artifact id, runtime digest and signed manifest exactly` |
| Actual HTTP partial body cancel + non-yielding port deadline | `actual partial HTTP body cancellation and bounded non-yielding source both preserve committed state` |
| Revocation in an await window, host authorization denial | `source revocation during preflight and denied host authorization prevent activation` |
| Partial runtime mutation + prior code/data compensation | `partial real-runtime batch mutation fails with compensation to previous code and data` |
| Cancellation after durable decision | `cancellation after durable decision completes runtime reconciliation and reports the committed version` |
| Staging junction, cached hardlink | `staging junction and cached hardlink tampering reject without modifying the linked target` |
| Unknown formats/unowned roots/abandoned guard | `unknown root/state/journal and abandoned lock guard preserve evidence and refuse recovery` |
| All retained history/ledger/data records checked on restore | `history record/ledger/data binding is rechecked on restore before any worker or contribution` |
| Real OS force-kill before commitment | `real child process kill at prepared recovers one committed decision and never replays migration` |
| Real OS force-kill after commitment | `real child process kill at committed recovers one committed decision and never replays migration` |
| Disable remains a removal action after identity policy tightens | `native disable remains available after identity policy tightens; forbidden enable compensates safely` |
| Actual F05 old page token cannot revive | `real F05 page capability never revives after disable/enable, rollback or uninstall/reinstall` |
| Actual disk state replacement I/O failure | `actual state replacement IO failure leaves prior runtime and data intact and rejects unsafe reopen` |
| Rollback cancellation serialized through reconciliation | `rollback cancellation after commit reconciles before releasing serialized transaction ownership` |
| Baseline registered under overlay, same-digest overlay fallback | `late builtin registration isolates baseline data from active overlay and same-digest overlay reverts` |
| Data parent junction stays outside all writes/copies | `data parent junction rejects writes and install copy without creating external generations` |
| Missing committed metadata never resets history or destroys data | `missing committed state or immutable ledger never silently reinitializes an existing store` |

The first 15-test mechanism run passed all assertions, but the initial runner incorrectly parsed Node's default spec reporter as zero tests. Its nonzero reported result is retained in `12-iteration-1.log`; the runner was corrected to force TAP. The next 11 selected fault/recovery tests passed in `13-iteration-new-cases.log`. `18-f05-generation-reproduction.log` preserves the actual failure that exposed runtime generation reuse after uninstall/reinstall; the owning integrator must fix that dependency, and the assertion is kept in the final suite. Later iteration reports and the final complete suite are retained rather than overwriting those records.

Final full-run report: `.verify/F08-agent/transactions-test-run.json`; complete transcript: `.verify/F08-agent/transactions-tests.log`. `crash-prepared.json` and `crash-committed.json` record the real killed process outcome, restored full artifact identity, selected compatible data version and exactly one migration witness. Their `.log` companions contain child output. The handoff report records the final test totals and source tree hashes; independent acceptance and production lifecycle wiring are outside this subagent's authority.
