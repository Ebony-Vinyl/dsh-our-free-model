# Provider and account-channel comparison

Last reviewed: 2026-11-27

This comparison uses public feature descriptions, not source-code reuse. Provider account integrations can involve private app endpoints, OAuth applications, client identity fields, and service-specific usage rules; a provider plugin's implementation is not evidence that its endpoint is a supported public API.

## Current coverage

This project has eleven account channels: LobsterAI (Youdao), Qoder, Qoder CN, TRAE, Doubao (Doubao Work / 豆包), Cline, Loomy, Raccoon, MiniMax Code, ZCode, and Gemini Code Assist. The separate aggregate provider lane covers user-supplied API credentials for a broader set of documented and compatible endpoints. An API-key provider and an account-plan channel are distinct integrations even when they serve the same model vendor.

## Additional account-channel candidates in the comparison matrix

The public Agent2Providers matrix also names WorkBuddy (domestic and international), CatPaw, AutoClaw (domestic and international), Qianwen Work (domestic), Accio (domestic and international), CodeArts, KukuAI, MonkeyCode (domestic and international), Command Code, Antigravity, OfficeAce, OrcaTerm, ModelScope account plans, AtomCode, Kiro, AStudio, and a ZCode international variant. Its notes describe Qianwen Work international as hidden/blocked. Edition-level parity for Cline and Qoder also needs direct verification.

These are account-product candidates only. The comparison repository's support matrix does not establish a third-party API, OAuth grant, or redistribution permission for their account endpoints. We therefore do not implement those sign-in flows from the comparison code. They can be added when the relevant vendor documents an integration contract or supplies an approved partner interface.

## Newly covered public API

The aggregate registry now includes ModelScope API Inference, a developer API distinct from ModelScope account-plan sign-in. It uses the Access Token issued by the user's own ModelScope account and the documented OpenAI-compatible API-Inference base URL. The official guide requires an Alibaba Cloud account binding and real-name verification, cautions that model availability changes, and limits its native Responses API to Qwen3.5 models. Registry model IDs are examples from the guide; users should confirm current IDs on each model's API-Inference page.

## Youdao / LobsterAI handling

The current LobsterAI channel already recognizes upstream risk-control responses and stops account rotation for that request. Account-level handling is kept distinct from model quota: a blocked account should not be presented as a temporary model reset. HTTP 429 handling honors a valid `Retry-After` value when present and uses bounded cooldown behavior otherwise. A provider rejection is reported to the user; account/IP rotation, client fingerprint changes, or retry storms are not used to evade provider controls.

The public Agent2Providers documentation describes model requests, token refresh, catalog, balance, and check-in support, but does not publish a LobsterAI OAuth grant or a numerical rate-limit policy. No third-party anti-ban guarantee can be inferred from that feature list.

## Doubao handling

The Doubao channel uses the consumer desktop client's own cookie session: a browser profile is opened once for the user to scan the QR code, the plugin reads the session cookies over the local DevTools protocol, and the profile is kept so the next login rarely needs a second scan. There is no refresh token; an expired session can only be renewed by logging in again, so the account card says so instead of pretending to refresh.

Chat turns go to the client's `/chat/completion` endpoint with the client identity headers (the version-suffixed user agent, the `chrome://doubao-chat/` referer and the matching client-hint). No signature (`a_bogus`) is computed: the observed server accepts cookie sessions without one. Reasoning arrives as `10040` blocks and is forwarded as reasoning deltas; tool calls are prompt-emulated fences and are opt-in (`DSH_DOUBAO_TOOL_EMULATION=0` turns them off).

Deliberately out of scope: image input, image-generation skills, and the 「工作任务」 model family. Those need the desktop client's task runtime or extra request bodies; listing them would offer a model that cannot answer. Risk-control responses (`710022004`) are surfaced to the user with a stop-retry message. The plugin does not rotate accounts, change fingerprints, or retry through a block.

## Clean-room and license boundary

The Agent2API gateway and its provider-plugin repository publish AGPL-3.0 licenses. This project keeps its existing license and its separately attributed vendored components. New functionality here is implemented from public capability descriptions and vendor API documentation; do not copy source, distinctive implementation structure, documentation prose, or assets from those repositories. A future change that intentionally incorporates AGPL-covered material would need a separate licensing review before distribution.

References:

- [Agent2API](https://github.com/aimod-cc/Agent2API)
- [Agent2Providers support matrix](https://github.com/ProvidersPlugin/Agent2Providers/blob/main/README.zh-CN.md)
- [Agent2Providers capability notes](https://github.com/ProvidersPlugin/Agent2Providers/blob/main/ui/provider-docs.json)
- [ModelScope API Inference guide](https://www.modelscope.cn/docs/model-service/API-Inference/intro)
- [ModelScope API Inference limits](https://www.modelscope.cn/docs/model-service/API-Inference/limits)
