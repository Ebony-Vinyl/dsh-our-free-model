# Integrating a Local Hub module

B0 owns contracts, explicit registry imports, application composition, management
auth, aggregate/local-model seams, host ports, packaging and test registration.
Feature owners keep all business logic inside their assigned directory; changes
outside it are exact patch proposals in the handoff. Local Studio UI is B7-owned.

1. Read CONTRACTS.md and API.md. Export a named module factory, returning
   `{id,routes:[],engines:[],capabilities:[],snapshot,close}`. Keep constructors
   inert; a GET/status must not download, spawn or edit desktop-agent configs.
2. Use `ctx.jobs.run` for long operations and honor its signal through network,
   process and atomic commit. Module close aborts/joins work and closes engines.
   Emit fixed log codes and explicit public JSON. Never return an Engine object,
   absolute path, connection, token, raw upstream Error or settings object.
3. Request absent ports from B0. Frozen hardware/download/archive/process/network
   signatures live in CONTRACTS.md. B1 supplies hardware/catalog/downloads before
   registry boot. Missing trusted catalogs/executable verification fail closed;
   no `builtinTrusted:true` without actual OFM release verification. Voice and MCP
   access is through host-composed adapters, not a credential/config file read.
4. Submit factory import/export names, route/body allowlists, test entrypoints,
   explicit capability evidence and any gateway/audio/image hook proposals. B0
   adds reviewed STATIC imports to MODULE_FACTORIES; no path scanning or eval.
   Registry rejects duplicate module/engine/capability/method-path identities and
   ambiguous parameter routes; failed boot closes previously created modules.
5. Long-lived engine models register through `ctx.gateway.register({engineId,
   models:[{id,modelId?,displayName,vision?}]})`. This updates only the existing
   aggregate runtime catalog, publishing `ofm_local/<id>`. The engine must supply
   authenticated loopback `withConnection`, optionally `withModel` for on-demand
   load/swap. Unregister after unload/close. No private address/key is persisted.
6. Mark capabilities experimental until a reviewed real engine/model proof exists.
   Synthetic tests, verified downloads and process readiness are distinct states.
   `available` needs VERIFIED-REAL evidence with relative ref and timestamp.

Handoff file (outside Git, under the assigned task handoff directory) includes:
branch, exact SHA, worktree, changed files, factory names, routes/allowlists,
commands/results, evidence locations, SOURCE/BUILT/TESTED/INTEGRATED/VERIFIED-REAL
per feature, pending shared-file proposals, dependency/network-host lists and risks.

B6 connectors are explicitly registered after audit at ad743387. The optional
host-only `ports.connectors` supplies credential/key leases and chat/media ports;
until those are composed, start returns LH_NOT_READY. Constructor/status performs
no external network or credential discovery. QQ remains experimental and its
read model reports realAccount:NOT_RUN. Simulator/test/type-only files are excluded
from runtime packaging.

B1 services and static route factory are composed after audit at ed45dfab. The
default builtin catalog stays untrusted. The catalog network port is finite-host
HTTPS GET/HEAD without credentials; B1 applies the narrower per-entry policy.
Default model location is hub-owned on the configured OFM data volume. No native
chooser is composed yet: changeSupported remains false, choose fails LH_NOT_READY.

Integration uses `feat/local-hub-integration` in B0's worktree. Start it at
`feat/local-hub-base`, merge B0 then each authorized feature branch using
`git merge --no-ff`. Orchestrator audits merged diffs before merged code executes.
Resolve only B0-owned conflicts; request the owning builder's decision for other
files. Record each merge SHA, conflict decisions and affected checks in the external
MERGE_LOG.md. Run only suites affected by the new integration boundary. Existing
results remain valid when the tested source is unchanged.

`standaloneSourceFiles()` deterministically includes Local Hub runtime source,
JSON and notices; excludes tests/fixtures/node_modules and rejects links/unexpected
files. Raw helper imports use the current filesystem/process authority. Do not
bundle inference binaries, weights, virtualenvs or downloaded archives. After B7's
merge, only its approved UI generator rebuilds `packages/standalone/web/**`, with
the matching `--check` gate. No handwritten generated assets.

The platform opens no second listener and has no external hosts/dependencies.
Archive decoding uses the OS reader, with all member names/types/sizes preflighted,
one extraction into private quarantine, exact post-validation and atomic promote.
Large portable bundles rely on that system parser's matching list/extract behavior;
unknown metadata, absent tooling or insufficient disk keeps the operation blocked.
