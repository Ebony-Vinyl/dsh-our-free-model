# Browser client sources

Edit `client/src/`, then run `npm run build:client`. The browser continues to
load the generated `client.js` ModuleLoader bundle without a runtime module
loader or additional dependencies.

`parts.json` is the complete, ordered input list. The builder concatenates its
UTF-8, LF fragments without separators, timestamps, absolute paths, or injected
scope boundaries. The prologue and epilogue preserve the ModuleLoader wrapper;
all other fragments are ordinary scripts in the original factory scope. A
fragment may reference declarations in another fragment exactly as before.

- `10-copy.js`: the Chinese, English, and Russian `DICT` data.
- `20-styles.js`: the shared `CSS` template.
- `40-format.js` and `format/performance.js`: pure number, balance, relative
  time, latency, and throughput formatters.
- `30-api.js`, `45-dom.js`, and `50-ui.js`: requests, DOM helpers, and UI primitives.
- `60-pages/`: existing page components grouped by their page responsibility.
- `90-apply.js`: plugin installation and announcement lifecycle.

Run `node scripts/build-client.mjs --check` or
`node scripts/test-all.mjs --only client-build` to reject a stale generated
bundle. The diagnostic identifies the first differing byte and its source
fragment, line, and column. Windows checkouts must retain LF line endings, as
specified by the repository's `.gitattributes`.

`client-lint.mjs` checks the assembled source only after verifying `client.js`
matches every fragment. Syntax, dictionary, and CSS diagnostics point back to
the source fragment. Pure formatters retain their original function scope and
hoisting; the extraction does not change their calls or page state.

`build-sponsor.mjs` explicitly updates an existing generated sponsor block in
its owning source fragment, when that feature is present. Run it before
`build-client.mjs`. Importing that helper never writes files, and the standalone
UI build only checks both inputs; it never updates plugin source or `client.js`.

`node client/source-test.mjs` checks stale-output diagnostics, UTF-8 locations,
formatter behavior, and read-only sponsor imports. It runs in the `client-source`
suite. `node client/verify-determinism.mjs [comparison-checkout]` rebuilds the
current client twice, builds standalone resources in memory, and compares every
JS chunk's filename and SHA256. The optional comparison checkout is read only.
The probe reports the first differing input byte if outputs drift.
Pass `--bundle` to repeat with Vite's default config loader; its temporary
configuration stays inside `client/` and is removed after each build. Normal
standalone builds use the native ESM config loader to avoid writing a temporary
configuration into `node_modules` (which can be a shared junction).

The initial extraction preserves all 936181 bytes of the original `client.js`
at baseline `5a441a83`. Its SHA256 before and after the first build is
`5523671e1b8bf25050efd6144350e904fc4b2b2ab0bd5eb9a48acb0a8c86edf6`.
