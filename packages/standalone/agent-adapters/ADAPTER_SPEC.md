# OFM agent adapter spec

Each adapter is an equivalent JavaScript port of Magpie's MIT `internal/agent`
wiring at revision `3bf298e7`. Do not copy Go syntax; reproduce the observable
behavior against the client's own config files.

## Module shape

```js
export default {
  id: 'qoder', name: 'Qoder',
  path(ctx) { return '/absolute/settings.json' },   // or paths {win,mac,linux,default}
  detect(ctx) { return true | false },
  apply(ctx) {
    // Write the provider/model/endpoint. Return one entry per touched file:
    // [{ file, format: 'json'|'jsonc'|'toml', before: snapshotFile(file) }]
  },
}
```

`ctx`:

- `home`, `env`, `platform`
- `gateway: { baseUrl, key }` — `baseUrl` is the OFM gateway origin (no trailing slash)
- `model` — the selected model id

Helpers in `../helpers.mjs`:

- `expandPath(template, ctx)`, `adapterPath(adapter, ctx)`
- `readConfig(file, format)`, `applyFields(file, format, fields, ctx)`
- `snapshotFile(file)`, `restoreFile(snapshot)`
- `editConfig(text, format, keys, value, remove)` (JSON/JSONC/TOML)
- `writeConfigText(file, text)`

## Rules

1. Never invent a base URL/API-key field. Read the Go constructor and every
   helper it calls; if the client has no such field, the adapter must say so
   with `apply()` throwing `ADAPTER_UNSUPPORTED` rather than writing fake data.
2. Preserve unrelated keys, comments and file mode. A malformed config is
   refused before any write.
3. Snapshot every touched file before the first write. Disconnect restores the
   exact bytes (or deletes a file the connect created).
4. Secrets never enter logs or errors. Error codes are fixed strings.
5. Detection uses the same evidence as Go: config file, env override, binary
   on PATH, app bundle, or process marker — never a bare directory when Go
   explicitly rejects it.
6. Model lists: where Go maintains a model array/catalog, write the selected
   model plus the fields the client needs; do not drop the user's other models
   unless Go does.
7. Keychain, SQLite, plist, daemon/socket behaviour must be ported explicitly;
   if a safe implementation is not possible in Node, throw
   `ADAPTER_UNSUPPORTED` and document the missing capability in the report.

## Tests

Each batch adds `packages/standalone/agent-adapters/tests/<id>.test.mjs`:

- temp HOME/env; connect; assert exact config fields; disconnect; assert exact
  original bytes (or file absence);
- malformed config leaves the file byte-identical;
- an unrelated key survives connect/disconnect.

Run: `node --test packages/standalone/agent-adapters/tests/`
