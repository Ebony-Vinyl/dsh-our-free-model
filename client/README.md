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

The initial extraction preserves all 936181 bytes of the original `client.js`
at baseline `5a441a83`. Its SHA256 before and after the first build is
`5523671e1b8bf25050efd6144350e904fc4b2b2ab0bd5eb9a48acb0a8c86edf6`.
