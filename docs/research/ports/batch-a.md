# Batch A: OpenCode-family, Pi, OpenChamber and Crush ports

Source: Magpie `internal/agent` at revision `3bf298e7` (MIT). Each adapter is
an equivalent JavaScript rewrite of the Go constructor's connect wiring, not a
transliteration: `connect` writes the client's own provider/model fields,
`detect` uses the same evidence as Go (config file, config folder, binary on
PATH), and `disconnect` restores the exact bytes snapshotted before the first
write. Registry/runtime/helpers were not changed.

## Status

| id | status | adapter | tests |
| --- | --- | --- | --- |
| `opencode` | ported | `adapters/opencode.mjs` | 5/5 pass |
| `mimocode` | ported | `adapters/mimocode.mjs` | 3/3 pass |
| `deveco` | ported | `adapters/deveco.mjs` | 3/3 pass |
| `pi` | ported | `adapters/pi.mjs` | 5/5 pass |
| `openchamber` | ported | `adapters/openchamber.mjs` | 4/4 pass |
| `crush` | ported | `adapters/crush.mjs` | 4/4 pass |

Unsupported: none. Every client here has an OpenAI-compatible provider entry
with a base URL and key, so no `ADAPTER_UNSUPPORTED` path was needed.

## Details

### opencode

- Go evidence: `agents.go` `opencode()` (1432), `openCodeLike()` (1257),
  `openCodeDir()` (1456), `openCodeFileAt()`/`syncListed()` in
  `opencode_discover.go` and `opencode_v2.go`.
- Config path: `$OPENCODE_CONFIG_DIR` (absolute; relative resolved like
  `filepath.Abs`) else `$XDG_CONFIG_HOME/opencode`, else
  `~/.config/opencode`. File: first of `opencode.jsonc`, `opencode.json`,
  `config.json`; a new file is `opencode.json`. `.jsonc` is edited as JSONC so
  comments survive.
- Writes: `provider.magpie` = `{npm: "@ai-sdk/openai-compatible",
  name: "magpie", options: {baseURL: <gateway>/v1, apiKey: <key>,
  setCacheKey: true}, models: {<model>: {name: <model>, variants: {}}}}` and
  `model` = `magpie/<model>`. When the file already keeps
  `providers.magpie` (OpenCode 2's spelling), that block is updated too with
  `package`, `settings`, `compatibility.supportsPromptCacheKey` and a
  `variants: []` model entry.
- Tests: `tests/opencode.test.mjs` — field assertions, unrelated keys,
  JSONC comment preservation, OpenCode 2 copy, byte-exact restore, malformed
  config refused.

### mimocode

- Go evidence: `agents.go` `mimocode()` (1472), `mimocodeIn()` (1449),
  `openCodeLike()`.
- Config path: `$MIMOCODE_HOME/config` when absolute, else
  `$XDG_CONFIG_HOME/mimocode` (`~/.config/mimocode`). File: first of
  `mimocode.jsonc`, `mimocode.json`, `config.json`; new file
  `mimocode.json`.
- Writes: same OpenCode-shaped `provider.magpie` + `model` fields as above.
- Tests: `tests/mimocode.test.mjs` — default path, `MIMOCODE_HOME`, byte
  restore, malformed JSON refused.

### deveco

- Go evidence: `agents.go` `deveco()` (1492), `devecoDir()` (1500),
  `openCodeLike()`; the key names the agent (`openCodeKeyAt`, 1340), while
  this port writes the OFM gateway key it is handed.
- Config path: `$DEVECO_CONFIG_DIR` when absolute, else
  `$XDG_CONFIG_HOME/deveco`. File: first of `deveco.jsonc`, `deveco.json`,
  `config.json`; new file `deveco.json`.
- Writes: same OpenCode-shaped `provider.magpie` + `model` fields.
- Tests: `tests/deveco.test.mjs` — default path, `DEVECO_CONFIG_DIR`,
  JSONC comments, byte restore, malformed JSON refused.

### pi

- Go evidence: `agents.go` `pi()` (1507), `piIn()`, `piDir()` (1521),
  `piLike()`/`piLikeKeyed()` (1625), `piProviderOn()` in
  `pi_protocol.go` (51), `piScopeWith()` in `pi.go` (65).
- Config paths: `$PI_CODING_AGENT_DIR` when absolute (`~`/`~/…` expanded to
  home), else `~/.pi/agent`; both `settings.json` and `models.json` there.
- Writes: settings.json `defaultProvider` = `magpie`, `defaultModel` =
  `<model>` (the ref without the provider prefix), and — only when the user
  already has an `enabledModels` list and no pattern takes the ref —
  `magpie/<model>` appended to that list. models.json `providers.magpie` =
  `{name, baseUrl: <gateway>/v1, api: "openai-completions", apiKey,
  compat: {sendSessionAffinityHeaders: true}, models: [{id, name,
  reasoning: false}]}`. When settings.json lists the `pi-magpie` extension
  in `packages`, the extension serves the provider live, so models.json is
  not given a block; a stale block of magpie's own (same baseUrl and key) is
  removed instead, as `dropPiBlock` does.
- Tests: `tests/pi.test.mjs` — both files' fields, unrelated keys,
  `enabledModels` append/skip, `PI_CODING_AGENT_DIR` expansion, pi-magpie
  extension handling, byte-exact restore of both files, malformed JSON in
  either file leaves both untouched.

### openchamber

- Go evidence: `openchamber.go` `openChamber()` (162), `openChamberDir()`
  (37), `ocStore` (`prefs`/`settings`/`hasPrefs`/`get`/`set`).
- Config paths: `$OPENCHAMBER_DATA_DIR` (resolved absolute) else
  `~/.config/openchamber`; `preferences.json` (path/display file) and
  `settings.json`. The OpenCode config OpenChamber's bundled OpenCode reads is
  the same file the `opencode` adapter uses.
- Writes: OpenCode config `provider.magpie` (+ `providers.magpie` when
  already present) with the selected model, leaving OpenCode's own `model`
  untouched (OpenChamber sends its profile's `defaultModel`). In
  `preferences.json`: `fields.defaultModel.value` = `magpie/<model>` and
  `fields.defaultModel.updatedAt` = current epoch milliseconds; when the
  model changed, `fields.defaultVariant` is removed. When `settings.json`
  exists, its `defaultModel` copy is updated (and `defaultVariant` removed)
  as `ocStore.set` does; with no `preferences.json`, `settings.json` alone is
  written, matching Go.
- Tests: `tests/openchamber.test.mjs` — profile + copy + OpenCode provider,
  no-preferences path, non-v1 preferences refused before any write, malformed
  OpenCode config leaves all files untouched, byte-exact restore.

### crush

- Go evidence: `agents.go` `crush()` (2110), `crushIn()` (2133), `crushAt()`
  (2141), `magpieProviderJSONAt`'s `"crush"` shape (701), `magpieEffort()`
  (502).
- Config paths: config `$XDG_CONFIG_HOME/crush/crush.json` (Linux/macOS) or
  `%LOCALAPPDATA%\crush\crush.json` (Windows); data
  `$XDG_DATA_HOME/crush/crush.json` or `~/.local/share/crush/crush.json`; on
  Windows config and data are the same file.
- Writes: config `providers.magpie` = `{type: "openai", name: "magpie",
  base_url: <gateway>/v1, api_key: <key>, models: [{id, name,
  context_window: 200000, default_max_tokens: 16384, can_reason: false,
  supports_attachments: false}]}`; data `models.large` = `{provider:
  "magpie", model: <model>}`, keeping `reasoning_effort` only when the
  previous pick was already magpie's and carried nothing else (as
  `magpieEffort` decides).
- Tests: `tests/crush.test.mjs` — config + data fields, unrelated keys,
  effort keep/drop, malformed file leaves both untouched, single-file Windows
  layout, byte-exact restore.

## Test run

```
node --test packages/standalone/agent-adapters/tests/opencode.test.mjs \
  packages/standalone/agent-adapters/tests/mimocode.test.mjs \
  packages/standalone/agent-adapters/tests/deveco.test.mjs \
  packages/standalone/agent-adapters/tests/pi.test.mjs \
  packages/standalone/agent-adapters/tests/crush.test.mjs \
  packages/standalone/agent-adapters/tests/openchamber.test.mjs
```

Result: 24 tests, 24 pass, 0 fail. The whole-directory glob run at the time
of writing (`node --test "packages/standalone/agent-adapters/tests/*.test.mjs"`)
passed 131 of 131.

## Leftover risks

- Catalog metadata is reduced. Go writes every catalog model with its
  window, price, thinking levels, variants and image capabilities. These
  ports write the selected model alone; OpenCode's model has `variants: {}`,
  Pi's `reasoning: false` and no window/cost, Crush's fallbacks are the
  200000/16384 values Go itself uses for unknown models. A thinking or
  image-capable model may therefore be offered fewer capabilities or be
  compacted earlier until a catalog-aware sync exists.
- OpenCode 2 version detection and Magpie's model-discovery plugin
  (`plugins/magpie-models.js`) were not ported. The port always writes
  OpenCode 1's `provider.magpie`, which OpenCode 2 normalises on load, and
  updates `providers.magpie` only when that key already exists. If an
  OpenCode 2 installation depends on the plugin's live list, it will show
  only the model written here.
- Only the selected model is listed. References to other magpie models the
  user already had — Crush's `models.small`, OpenCode's `small_model`,
  Pi's `enabledModels` entries — may name a model the reduced block does not
  list. Go writes the whole catalog, so this cannot happen there. Also, the
  OpenCode `openCodeRefAt`/`ownGatewayProvider` reuse of a user provider
  that already points at the gateway is not ported; magpie's own provider is
  always used. Magpie's own provider block is rewritten whole (as the Qoder
  port does), so an extra key a user put inside it is not kept.
- OpenChamber and OpenCode share the OpenCode config file. Connecting both
  and then disconnecting one restores that file's pre-connect bytes, which
  can remove the other's provider block; Magpie avoids this by re-syncing on
  every change, the byte-restore journal cannot. OpenChamber project-level
  `defaultModel`s are not rewritten (Go only warns about them), so a project
  with its own model still wins there.
- DevEco merges `config.json`, `deveco.json` and `deveco.jsonc`; the port
  writes only the first existing file in Go's order (`deveco.jsonc`,
  `deveco.json`, `config.json`), exactly as `openCodeLike` selects it.
- Pi's `extensions/magpie.ts` (classifier/image models for codemode) is not
  written; Pi's chat provider works without it. Pi's protocol picker
  (`piProtocol`) is not ported either: the provider stays on
  `openai-completions` and each model carries no `api`.
- Detection is config file / config folder / PATH (with `PATHEXT` on
  Windows) only. It does not reproduce Go's registry-aware `FindTool` or
  macOS app-bundle checks, so a client whose only trace is its bundle and a
  binary outside PATH is not detected.
- Keys are written in plain text into the clients' config files, as Go does;
  `writeConfigText` creates them mode 0600 (Crush's data file included).
- `writeConfigText`/`restoreFile` (the shared helpers, unchanged by this
  batch) always apply mode 0600 and journal bytes only, so a pre-existing
  config whose mode is more permissive comes back 0600 after a connect and
  disconnect; Go's `edit.WriteAtomic` keeps the old mode.
- `OPENCODE_CONFIG_DIR` set to a relative path is resolved against the
  process CWD like `filepath.Abs`; the other directory variables require an
  absolute path, matching their Go guards.
