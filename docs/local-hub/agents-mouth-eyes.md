# Local Hub agents: mouth, eyes and scoped configuration

Implementation: `packages/local-hub/{agents,mcp,vision}/**`, builder B5. Baseline
host contracts: B0 `7e91e47b7983d748aa25e1a1593e46da9feee6e1`. No new dependencies.

Status is **TESTED with synthetic ports**, not VERIFIED-REAL. No native agent,
real TTS device, VLM, cloud provider, microphone or screen was exercised. All
capabilities remain experimental; no result below makes them `available`.

## Authorities and user flow

The end user selects a detected client, previews independently enabled MCP,
instructions, provider routing and hooks, and clicks Apply. Apply/rollback are
jobs. A successful write yields `needs-trust`/`pending-restart`; it does not claim
an app has discovered a tool. Test does not play sound or capture a screen.

`agents/config-writer.mjs` is the sole new authority that edits another app's
configuration. The installer cannot accept paths, argv, commands, tokens or
endpoints from HTTP. B0 supplies explicit target paths/authorized roots only for
the end user's selected instance. Snapshots, parsed existing values and original
bytes never leave the host. Existing credentials in a selected config may be
backed up byte-for-byte only inside the private local journal; they are never
shown in diffs, stored in jobs, logged or sent to a worker.

`McpHost` and `NativeTools` in `src/plugin-platform` remain the protocol/scope/
schema authorities. B5 adds native tool contributions and reuses the existing
HTTP MCP client for the stdio bridge. It adds no JSON-RPC dispatcher, public
listener, account discovery, downloader or model inference implementation.

The existing standalone workbench/library remain responsible for isolated
profile launch, resources and materialization. Their global resource selection
currently cannot safely isolate per-agent capability bindings. Workbench rows
therefore have `canPreview:false` until B0 provides a scoped adapter that reuses
library ownership and transactions; no direct profile writer bypass is used.

## Honest per-agent matrix

AUTO means the documented schema has an automated sandbox plan, not real-app
verification or bypassed trust. Absent/unknown detection is explicit. Detection
reads only fixed config-file metadata or a trusted injected executable probe,
never config contents or credentials. `sandboxHome` overrides all home/config
environment roots. No CLI is launched to guess a version.

| Target | Mode | Locator, all OS unless noted | Activation / limits |
| --- | --- | --- | --- |
| Claude Code | AUTO | `H/.claude.json` MCP, `H/.claude/settings.json` hooks, `H/.claude/CLAUDE.md`; explicit `CLAUDE_CONFIG_DIR` puts those in that isolated root | MCP + instruction plans tested; fixed Stop/Notification helper opt-in; restart/trust not tested |
| Codex CLI | AUTO | `CODEX_HOME/config.toml`, otherwise `H/.codex/config.toml`; `AGENTS.md` under that root | MCP + instruction + optional OFM Responses provider; notify only with `notifyVerified:true`; trust not tested |
| Codex Desktop | AUTO | Same user Codex config and instructions | Shares the CLI config: select one shared target; a second independently bound install conflicts safely instead of replacing it |
| Gemini CLI | AUTO | `H/.gemini/settings.json`, `H/.gemini/GEMINI.md`; `GEMINI_CLI_HOME` replaces H | MCP + instructions; no OpenAI URL masquerading as Gemini facade; hooks version not implemented |
| OFM Claude/Codex CLI/Codex Desktop/Gemini profiles | AUTO descriptor | Existing `dataDir/clients/<id>` and authoritative `LIBRARY_FORMATS` | Existing library retained; per-client scoped resource adapter needed, otherwise NOT_READY |
| Claude Desktop | SEMI | Win roaming `Claude/claude_desktop_config.json`; mac `Library/Application Support/Claude/...`; Linux unknown | Descriptor only, detection unknown; UI trust/restart, no writer plan |
| Cursor, Cline, Roo, Kiro, ZCode, Qoder CN, Goose, Continue, Copilot, Zed | SEMI | Only R6-known fixed candidates are reported; unresolved locations omitted | Descriptor only; unknown capabilities/detection, no guessed write/enable |
| Qwen, OpenCode, Kilo CLI | MANUAL in this slice | R6 notes automation potential, but versioned schemas not implemented here | No fake AUTO plan |
| TRAE/CN, Qoder IDE, Windsurf, Cherry, Chatbox, LobeHub, AionUI, DeepChat, OpenClaw, Junie, CC Switch, Codex++ | MANUAL | Unknown/unverified fields omitted | UI/version adapter required; no database writes |

Windows resolves with `path.win32`; macOS/Linux use POSIX resolution. Remote
home/WSL/container routing is not inferred from a Windows installation. No
workspace scan, project config propagation, SQLite edits or safety overrides.

## Writer guarantees and boundaries

- File/path/ancestor checks reject symlinks/junctions, hard links, UNC/device/ADS
  paths, non-files, credential filenames, readonly files and ungranted targets.
  Configs are bounded to 1 MiB and fatal UTF-8 parsing.
- Snapshot includes bytes/hash, parsed view and inode/device. Preview only lists
  owned key paths and add/merge/unchanged. It contains no old/new secret values.
- First original bytes are kept once per target path in the hub-private journal;
  operation intent is durable before the first target replacement. Manager lock,
  existing filesystem permission helpers, `wx`, fsync, temp+rename, second CAS and
  reparsing/readback verification protect each write. POSIX directories are also
  fsynced. Windows temp files receive the existing private ACL helper before write.
- Every transaction records individual phases. A later write failure compensates
  earlier writes only if their after-hash still matches. This is **per-file atomic
  replacement with a recovery journal**, not cross-file atomicity. Recovery-required
  operations are listed from the private journal; ambiguous files are not forced.
- Reinstall is a byte-for-byte noop. Existing foreign `ofm-mouth`/`ofm-eyes` ids
  are collisions even if identical. A private journal must prove ownership for
  an upgrade. Edited managed instructions are also conflicts.
- Rollback restores original bytes exactly if no unrelated edits occurred. With
  unrelated edits, it restores/removes only matching owned nodes and preserves
  other keys/comments. Missing and null are distinct. Hook rollback removes only
  the exact appended hook. Changed owned values conflict; no whole-file overwrite.
- JSON uses a bounded parser/CST editor; JSONC permits line/block comments and
  trailing commas and preserves outside spans. TOML is a narrow single-line
  scalar/array/inline-table editor with quoted table keys and managed new tables;
  unsupported multiline/table-array syntax refuses without writing. Complex TOML
  is not silently reserialized. All YAML and JSON5 are unsupported. Markdown has
  one uniquely marked managed block. Original BOM/newlines survive exact rollback.

The writable semantic allowlist is limited to the two OFM MCP ids, OFM provider
table/selection, Claude `ANTHROPIC_BASE_URL`, exact appended Stop/Notification
hooks and verified Codex notify argv. Credential/safety/trust fields are forbidden,
including `approval_policy`, `sandbox_mode`, `autoApprove` and token/header keys.

## MCP and host ports

`createAgentMcpMount(ctx,{origin,resolvePolicy})` creates **no listener**. B0 mounts
its `handle(req,res)` on the existing service at
`/api/local-hub-agents/<opaque-instance>/{mouth,eyes,hook}`. It validates exact Host,
numeric loopback peer, no browser Origin and distinct revocable capabilities.
It is outside cookie management solely for capability-authenticated agent traffic;
there are no install/config routes there. Management routes remain privileged.

`describeBinding({agentId})` returns a host-private future path, with no side
effect. `activate({agentId,services,signal})` is called only during user Apply and
writes a private binding. `revoke({agentId})` stops its scopes and removes binding.
`restorePrivateBindings()` reads only existing OFM-private files at host startup;
it does not read native configs. `testAgent` reports mount/port readiness and
`toolsVerified:false` until a real client self-test is implemented. `close` stops
active work; it retains installed files for a later app start.

The fixed `mcp/bridge.mjs --service mouth|eyes --binding <private-path>` uses the
existing MCP HTTP client plus stdio host. Agent config/argv contains only the
binding path, never a token or provider credential. A bridge cannot mint tokens.
No npm launcher, shell command, unknown executable or dynamic installation runs.

Host-only ports (not DTOs):

```js
ctx.voice = {
  speak({text, voiceId, emotion, speed, scope, signal}) {}, // -> {utteranceId}
  stop({scope, signal}) {},                              // stops ONLY that scope
  listVoices() {},                                      // array or {voices:[]}
}
ctx.vision = {
  locality: 'local', // or 'cloud'; missing means cloud permission is needed
  revision: 'model-and-policy-revision',
  describe({image, question, kind, scope, signal}) {}, // -> {description,backend?}
}
// image is private {bytes:Buffer,mimeType,sha256,width,height,byteLength,transformed}
ctx.agents = { detect, resolveTarget, workbench, library }
// detect(): descriptors with host-private configPaths, never credentials
// resolveTarget(agentId): explicitly selected {agentId,family,mode,detected,
//   configPaths,allowedRoots,clientId?,notifyVerified?}
ctx.mcp = mount
```

Mouth tool names are `ofm-mouth/speak`, `stop`, `list_voices`, `set_voice`,
`test_voice` under that namespace. Speak accepts `{text,voiceId?,emotion?,speed?}`
and returns only `{utteranceId}`. Stop/set_voice apply to this authenticated MCP
session. Voice ids/languages/availability only are exposed; no reference paths or
clone audio. Resources use the existing host URI `ofm-resource://ofm-mouth-voices`.
Missing ports return fixed NOT_READY; cancellation reaches the injected signal.

Eyes names are `ofm-eyes/see_image`, `see_screen`, `ocr`, `describe_clipboard`.
Exactly one path/url/dataUrl source and explicit image consent are required.
File/URL images are at most 10 MiB; MCP inline data URLs at most 1,000,000 encoded
characters under the existing NativeTools 1 MiB JSON budget. Dimensions are at most
16 MP and 16384 per side. Supported images: non-interlaced 8-bit PNG (CRC + bounded
inflate/row checks), single baseline JPEG (structural/dimension checks). Metadata
is stripped. GIF/WebP/SVG/APNG, 16-bit/interlaced PNG and progressive JPEG refuse.

Screenshot and clipboard tools exist but need separate consent and host-injected
one-shot capture/read ports; no capture implementation runs by default. OCR
requests the selected vision backend's OCR mode; no fake local OCR engine is
advertised. Cloud inference needs a separate `cloud:true` policy. Remote source
URL retrieval needs an exact allowlist plus the policy transport documented in
`vision/NETWORK_HOSTS.md`; no default public URL implementation is supplied.

Cache is bounded in-memory LRU/10 min TTL keyed by sanitized image SHA-256,
question, scope, kind, backend revision and metadata policy. No raw image/prompt
is persisted or logged. Different questions/scopes cannot hit the same answer.

## Hook speech and gateway image proxy

Claude Stop consumes only `last_assistant_message`, session/turn ids and supported
event fields; Notification uses a fixed confirmation template. No transcript read.
Codex notify supports the R6 `agent-turn-complete` payload but installation is
gated on a host-verified notify schema. Hooks whitelist/filter before loopback,
return valid `{}`/exit 0, use a 150 ms send timeout, and tolerate gateway failure.
Total wall time/actual audio latency is not measured or promised.

Spoken summaries are disabled by default. With explicit summary consent, the
handler extracts one short safe sentence, skips code/structured JSON/reasoning,
paths/URLs/key shapes, dedupes per turn for 10 min, aborts the old scope on a new
turn/Interrupt, bounds state and never changes the text reply. Redaction is a
heuristic, not proof all possible secrets are recognized; sensitive agents stay
muted. No hidden summarizer or spoken-line prompt injection is added.

`createVisionProxy(ctx,policy).transform(request,{enabled,targetVision,scope,
signal,format})` only runs for `enabled:true` and a positively known text-only
target (`targetVision:false`). Unknown/native-vision targets are untouched. It
handles OpenAI Chat/Responses and Anthropic user/tool_result image parts,
preserves text order/tool ids/signed thinking, replaces images with explicitly
untrusted observations and removes changed Anthropic cache_control. Defaults:
four images/20 MiB total. Unsupported file ids or VLM failures are visible before
the primary request; no image is silently dropped. No response/SSE mutation.

## Agents page DTOs and management routes

All prefixes below are `/api/management/local-hub`; the privileged existing
management session is required. Absolute config paths, bindings, raw diffs,
credentials and executable arguments never enter these DTOs.

| Method | Path / body | Result |
| --- | --- | --- |
| GET | `/agents` | `{agents:AgentRow[],mouth:PortStatus,eyes:EyesStatus}` |
| POST | `/agents/plan` `{agentId,mouth?,eyes?,instructions?,provider?,hooks?}` | `InstallPreview` (10 min plan TTL, max 32 in memory) |
| POST | `/agents/apply` `{planId}` | `{job:Job}`, eventual `InstallResult` |
| POST | `/agents/rollback` `{agentId}` | `{job:Job}`, eventual `{agentId,state:'rolled-back',toolsVerified:false}` |
| POST | `/agents/test` `{agentId}` | `{agentId,state:'needs-trust'|'not-ready',toolsVerified:false,mouth:boolean,eyes:boolean,experimental:true}` |
| GET | `/agents/journal` | `{entries:[{agentId,receiptId,state:'pending-restart'|'recovery-required',experimental:true}]}` |

```ts
type AgentRow = {
  agentId: string; name: string; detected: boolean | null; version?: string;
  configPaths: {kind:'mcp'|'hooks'|'instructions';target:string}[]; // safe labels
  capabilities: {mcp:boolean|null;hooks:boolean|null;
    instructions:boolean|null;providerBaseUrl:boolean|null};
  mode:'AUTO'|'SEMI'|'MANUAL'; reason:string; state:string;
  evidence:'TESTED'; experimental:true;
  activation:'needs-trust'|'new-session'|'manual'; canPreview:boolean;
  lastError:string|null; // fixed code only, no exception text
}
type PortStatus = {state:'experimental'|'not-ready';evidence:'TESTED';
  backendReady:boolean;enabled:boolean};
type EyesStatus = PortStatus & {imageConsent:false;screenConsent:false;
  clipboardConsent:false;cloudConsent:false}; // conservative aggregate status
type InstallPreview = {planId:string;agentId:string;state:'preview';
  experimental:true;activation:'needs-trust'|'new-session';
  diff:{key:string;action:'add'|'merge'|'unchanged'|'materialize'}[];
  toggles:{mouth:boolean;eyes:boolean;instructions:boolean;provider:boolean;hooks:boolean}};
type InstallResult = {agentId:string;state:'needs-trust'|'pending-restart';
  readBack:true;toolsVerified:false;receiptId:string;experimental:true};
```

Shared HTTP errors map unsupported adapters to LH_NOT_SUPPORTED, missing ports
to LH_NOT_READY (503), stale previews/ownership/CAS/recovery conflicts to LH_BUSY
(409), bad patch bodies to LH_INVALID_INPUT. `lastError` retains a fixed internal
code such as CONFIG_OWNERSHIP_CONFLICT for the grid. Background jobs use B0's
shared failure codes; their success is not tool/engine verification.

## Exact test matrix and real-run exclusions

Run `node packages/local-hub/agents/tests/run.mjs`. It runs only the 11 focused
B5 test files, serially, with a clean environment and HOME/USERPROFILE/APPDATA/
LOCALAPPDATA/XDG/CODEX_HOME/SQLITE_HOME/CLAUDE_CONFIG_DIR/GEMINI_CLI_HOME directed
under `D:/our free model/.ofm-task-data/local-hub/sandbox-home/b5/`.
Caches/TEMP/TMP are under `.ofm-task-data/local-hub/cache/b5/`. No test uses real
home as a fallback. Filesystem fixtures stay under that explicit sandbox root.

| File | Behavior exercised |
| --- | --- |
| agents/tests/detect.test.mjs | Win/mac/Linux roots, override precedence, unknown descriptors, authoritative workbench definitions |
| agents/tests/formats.test.mjs | TOML quoted keys/inline tables/comments; malformed/duplicate/multiline/table arrays and YAML refusal |
| agents/tests/config-writer.test.mjs | JSON/JSONC/TOML BOM/CRLF golden install→repeat→exact rollback→unrelated edit→surgical rollback; Markdown ownership; CAS; credentials/safety/path/readonly/link rejection; multi-file failure compensation |
| agents/tests/installer.test.mjs | Four AUTO targets preview→apply→readback→repeat→rollback, provider toggle where supported, no native profile |
| agents/tests/spoken.test.mjs | Filtered first sentence, no reasoning/code/URL/secret; turn dedupe/cancel; missing gateway and mute |
| agents/tests/module.test.mjs | All six routes with actual jobs and sandbox writer; safe DTOs; missing host ports |
| mcp/mouth/mouth.test.mjs | Actual existing MCP stdio handshake/tool/resource calls, fixed outputs, cancellation/NOT_READY/oversize |
| mcp/eyes/eyes.test.mjs | Actual MCP calls with fake VLM; consent/cache/size/dimension/path/NOT_READY |
| mcp/tests/mount.test.mjs | Existing HTTP MCP client→existing HTTP host; stdio bridge round-trip; hook filtering and scoped token revocation |
| vision/images.test.mjs | CRC/trailing-data/MIME/link checks; fake policy URL transport; cache question/scope/revision/TTL and cloud consent |
| vision/proxy.test.mjs | OpenAI/Responses/Anthropic nested images; exact tool pairing/signed thinking/text retention, cache and visible errors |

No real `claude mcp list`/`codex mcp list` was run: changing HOME alone cannot
prove Windows keyring/app-data isolation. Real installed agents, model/audio
engines, cross-OS permissions, shutdown/restart recovery under a killed process,
disk-full/ACL-denial fault injection and device-first-audio latency remain NOT_RUN.
Optional PTT/screen-capture implementation was not attempted. Needs from owner
are collected by the orchestrator after a reviewed integrated build, not by tests.

## B0 integration changes (owned by B0, not edited in this branch)

1. Add static `createAgentsModule` import/factory in registry.mjs, plus `agents`
   and `vision` ports to the frozen context typedef/composition. Use existing
   workbench.clients() in `detectAgents`, and a host-selected config path grant
   in `resolveTarget`. No untrusted HTTP-supplied path or arbitrary default home
   read. Separate factory construction from the on-demand Detect operation.
2. Construct `createAgentMcpMount` with existing service origin and per-agent
   consent resolver; inject it as ctx.mcp and close it with the hub. Mount its
   handler on the existing listener ahead of the ordinary forward router, with
   no additional server. Call restorePrivateBindings only after origin/ports
   are ready. Persist the chosen listener port or require explicit reinstall
   after a port change; stale addresses fail closed, not auto-rebound to tokens.
3. Adapt B4 voice to the scoped speak/stop/listVoices contract; provide a bounded
   VLM description adapter from B2/optional BYO cloud. Never make stop global.
4. Add the explicit vision proxy to the host's opt-in preflight only where model
   capability is definitively text-only; preserve the existing unknown/native
   vision admission behavior. No automatic second-model request or hidden cloud.
5. Existing library needs a per-client resource/manifest selection seam before
   workbench installation is enabled. Installer expects planAgentResources,
   applyAgentResources and rollbackAgentResources, reusing library transactions
   rather than a second profile writer. Until then the row cannot preview.
6. Register only the focused runner above; package these source modules using
   the existing standalone packer. No generated web/assets/package scripts were
   edited by B5.
