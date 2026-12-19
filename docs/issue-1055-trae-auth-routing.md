# TRAE body-size refusals and account authentication visibility

The TRAE fixes for #1055 classify `code=3003` stream errors containing `Error code: 413`, `EntryTooBig`, `Request Entity Too Large`, or `Payload Too Large` as client request failures. An explicit embedded 4xx also stays outside the server retry class, except for the existing 408/425 timing exceptions. A body-size refusal does not rotate through more accounts. Real HTTP 5xx and network failures retain their existing retry behavior.

With Max off by default, TRAE advertises up to 200,000 tokens for the total context window and 32,000 tokens for output. Request payloads reserve the chosen output budget, so a 200,000-token window with a 32,000-token output budget allows 168,000 prompt tokens. Smaller upstream limits and smaller requested outputs are preserved.

In OFM channel settings, open **TRAE → Models → Larger context (Max)** to opt in. Only models that TRAE marks as Max-capable use their declared Max window, up to 1,000,000 tokens. Long conversations compress much later, so each turn can send substantially more tokens and spend more credits. The setting is shared by the plugin and standalone UI and stored in `channel-pack/trae-max-context.json` under the corresponding data directory. When set, `DSH_TRAE_MAX_MODE` overrides the saved choice: `1`, `true`, and `yes` enable Max, and other values disable it. The separate request-body byte budget described below also applies in Max mode.

When the TRAE catalog provides a matching `__dev` or `__max` model detail, the channel uses Raw Chat v2 for that tier. A selected Max detail with an explicit output limit of up to 64,000 tokens can raise the previous 32,000-token ceiling. The host's requested limit and a smaller `DSH_TRAE_MAX_COMPLETION_TOKENS` still apply. Reasoning and the final answer share this budget, so a large context window alone cannot prevent a reasoning-only stop. With older catalogs or a missing tier, the channel selects the existing chat endpoint before sending the request. It does not replay a failed conversation on a second endpoint.

On DSH hosts that provide `readImageRequest`, TRAE shares the request-image projection used by other body-limited lanes. The per-image targets are 640,000 px and 1 MiB. For example, a 1080×2340 screenshot becomes 543×1177. The adapter falls back to the original when projection is unavailable.

The standalone attachment bridge reads original images with `readImage`. The final SOLO request in both hosts has a 28,000,000-byte UTF-8 budget, including Base64, tool schemas, and JSON overhead. This leaves room below the 29.83 MB request accepted in #1055. Over-budget requests replace the oldest inline images with text placeholders until the body fits. Text and tool message pairing stay intact.

A TRAE request to summarize history from `/compact` uses the same adapter and byte budget. If the remaining body still exceeds the limit, the adapter returns a local 413 with recovery instructions. Shorten the text or tool output, or use another model for compaction.

For #716, DSH and standalone read authentication metadata from the existing account pool. Public account state contains only `id`, `provider`, `enabled`, and `needsReauth`. `refreshable:false` requires reauthentication for the configured renewable OAuth providers: LobsterAI, Qoder, QoderCN, TRAE, MiniMax, and Gemini. The rule does not infer authentication failure for Loomy, OpenCode, Cline access-only credentials, or other providers without that requirement.

A provider's model rows carry `needsReauth:true` only when it has enabled accounts and every enabled account needs reauthentication. Those rows remain visible in management and are excluded from route membership and public model listings. One usable enabled account keeps the provider routable. Changes to account refreshability or enablement announce a catalog update, including changes made by background renewal.

#951 remains an evidence-limited investigation. The source regression exercises the real Qoder tool payload builder and SSE envelope. Both top-level and nested `provider_error` responses remain `SERVER`, send one request, and perform no credential refresh. A real `TypeError` remains `TRANSPORT`. There is no reproduced provider-error-to-transport conversion or internal infinite retry, so Qoder's implementation is unchanged.

Offline validation uses:

- `node scripts/channel-pack-test.mjs --source --channels-only` for mounted providers, #951, #1055, TRAE Max budgets and notifications.
- `node scripts/trae-max-context-ui-test.mjs` and `node scripts/standalone-channels-test.mjs` for the switch and standalone configuration.
- `node scripts/source-rewrite/004-test.mjs` for native TRAE; its ignored baseline contract fixture must be available locally.
- `node scripts/stream-failure-test.mjs` and `node scripts/retry-safety-test.mjs` for HTTP and stream failure classes.
- `node scripts/account-channel-routing-test.mjs` for DSH/core membership and partial recovery.
- `node scripts/standalone-channels-test.mjs` and `node scripts/standalone-management-test.mjs` for the actual Worker, management summary, and `/v1/models` surface.
- `node scripts/catalog-metadata-test.mjs` for unrelated catalog budget preservation.
- The channel-pack, standalone-channel, and legacy-payload builders and their `--check` modes for generated resources.

The standalone tests must run with an offline loopback fetch guard or their existing local fixture transport. No real upstream account or quota was used for this validation.
