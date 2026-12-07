# TRAE body-size refusals and account authentication visibility

The TRAE fixes for #1055 classify `code=3003` stream errors containing `Error code: 413`, `EntryTooBig`, `Request Entity Too Large`, or `Payload Too Large` as client request failures. An explicit embedded 4xx also stays outside the server retry class, except for the existing 408/425 timing exceptions. A body-size refusal does not rotate through more accounts. Real HTTP 5xx and network failures retain their existing retry behavior.

TRAE now advertises at most 200,000 tokens for the total context window and 32,000 tokens for output. Request payloads carry the same limits, with the prompt budget reduced to reserve the chosen output budget. The default is 168,000 prompt tokens plus 32,000 output tokens. Smaller upstream limits and smaller requested outputs are preserved. Max routing is disabled by default; explicitly setting `DSH_TRAE_MAX_MODE=1` enables eligible Max routes with the same conservative token limits.

TRAE images now use the same request-image projection as the other body-limited lanes: at most 640,000 px with a 1 MiB per-image target (a 1080×2340 screenshot becomes 543×1177). The original is still sent when the host cannot project, so older hosts keep working.

This does **not** implement a total request byte budget or a local context compaction entry point: many images can still exceed an upstream body-size limit below the token window. These are remaining items; the current fix makes their refusal terminal and visible instead of retrying the same body.

For #716, DSH and standalone read authentication metadata from the existing account pool. Public account state contains only `id`, `provider`, `enabled`, and `needsReauth`. `refreshable:false` requires reauthentication for the configured renewable OAuth providers: LobsterAI, Qoder, QoderCN, TRAE, MiniMax, and Gemini. The rule does not infer authentication failure for Loomy, OpenCode, Cline access-only credentials, or other providers without that requirement.

A provider's model rows carry `needsReauth:true` only when it has enabled accounts and every enabled account needs reauthentication. Those rows remain visible in management and are excluded from route membership and public model listings. One usable enabled account keeps the provider routable. Changes to account refreshability or enablement announce a catalog update, including changes made by background renewal.

#951 remains an evidence-limited investigation. The source regression exercises the real Qoder tool payload builder and SSE envelope. Both top-level and nested `provider_error` responses remain `SERVER`, send one request, and perform no credential refresh. A real `TypeError` remains `TRANSPORT`. There is no reproduced provider-error-to-transport conversion or internal infinite retry, so Qoder's implementation is unchanged.

Offline validation uses:

- `node scripts/channel-pack-test.mjs --source --channels-only` for mounted providers, #951, #1055, and account-state change notifications.
- `node scripts/source-rewrite/004-test.mjs` for native TRAE; its ignored baseline contract fixture must be available locally.
- `node scripts/stream-failure-test.mjs` and `node scripts/retry-safety-test.mjs` for HTTP and stream failure classes.
- `node scripts/account-channel-routing-test.mjs` for DSH/core membership and partial recovery.
- `node scripts/standalone-channels-test.mjs` and `node scripts/standalone-management-test.mjs` for the actual Worker, management summary, and `/v1/models` surface.
- `node scripts/catalog-metadata-test.mjs` for unrelated catalog budget preservation.
- The channel-pack, standalone-channel, and legacy-payload builders and their `--check` modes for generated resources.

The standalone tests must run with an offline loopback fetch guard or their existing local fixture transport. No real upstream account or quota was used for this validation.
