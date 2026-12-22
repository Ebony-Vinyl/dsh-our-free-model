# OFM Provider API 3 SDK

`src/policy.mjs` is the shared identity exclusion authority for host, builder and acceptance checks. It uses actual identities/aliases/migration chains, never description text. `assessPackageContributions(identity, rows, action, options)` returns `ALLOW`, `FILTER_REQUIRED`, `EXCLUDED`, `REVIEW_REQUIRED` or `LEGACY_DATA_ONLY`, retaining allowed/excluded rows separately without mutating a signed manifest. Builders require `ALLOW`; mixed rows keep their allowed implementation work but need independently filtered source/resources before packaging. A known wrapper identity with insufficient contribution attribution stays `REVIEW_REQUIRED`. Cleanup/export/logout/removal of legacy data remains available. This is an admission view, not a code rewriter or proof that all production search/install/migration entrypoints have already been wired.

`src/spec.mjs` is the sole native API 3 contract source. Shared legacy normalization lives in the migrated `src/legacy.mjs`; `src/legacy-schema.mjs` describes its raw structural envelope. This package describes and validates contracts. It does not implement a provider, credential store, network transport, browser, MCP server or host runtime.

```powershell
node packages/plugin-sdk/scripts/generate.mjs
node packages/plugin-sdk/scripts/generate.mjs --check
node packages/plugin-sdk/scripts/sync-extensions.mjs --extensions-root ../ofm-extensions
node packages/plugin-sdk/scripts/sync-extensions.mjs --extensions-root ../ofm-extensions --check
node --test packages/plugin-sdk/tests/contracts.test.mjs
python packages/plugin-sdk/tests/check-schema.py
```

Generation is deterministic. The extension checkout consumes identical source and generated artifact bytes through `sdk/index.mjs`, which checks a SHA-256 file lock before importing the runtime. This lock pins reproducibility; release authenticity remains the existing repository signature chain. No registry, existing schema, package source, version or signing key is changed by these commands.

`classifyManifest` dispatches absent/v1/v2 to `src/legacy.mjs`, moved by the integrator from OFM's existing `src/plugins.js`. That source and `legacy-semver.mjs` are included in the same locked SDK; the marketplace retains its additional strict admission policy. The SDK never maps an explicit unknown version to v1. `normalizeManifestV3` validates the native shape and checks file declarations, nonempty contributions, contribution identities and provider ownership. Code contributions require an explicit declared `.mjs` entry. Unknown top-level fields fail; provider-specific JSON belongs in `extensions`. Unknown contribution groups are retained for negotiation. Unknown required capabilities or unavailable contribution groups give explicit upgrade reasons. Missing optional capabilities are returned separately.

`generated/all-manifests.schema.json` is the public **shared structural entry**, accepting legacy absent/v1, v2 page/bundle and native v3. Its v3 definition is obtained from `spec.mjs`, with no second hand-maintained v3 schema. Legacy required identity/version and explicit format are checked, while tolerated raw optional values (for example absent market metadata, `name:null`, malformed optional config/permission rows, unknown optional fields) remain available to the common normalizer. It does not claim that these raw values satisfy strict market publication policy. `parseCommonManifest` applies the actual SDK common normalizer; `parseManifestStrict` applies additional market policy. Native/legacy cross-field file membership, normalized list truncation/duplicate filtering and legacy JavaScript coercions remain normalizer checks, rather than claims made by the structural schema. The generated types `LegacyManifestV1Raw`, `LegacyManifestV2Raw` and `ManifestRaw` reflect this intentionally permissive legacy envelope.

The extension repository's existing `schema/ofm-extension.schema.json` can refer to the locked generated entry without copying it:

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "OFM shared manifest structural entry",
  "description": "Common format structure; publication additionally requires parseCommonManifest and parseManifestStrict.",
  "$ref": "../sdk/artifact/generated/all-manifests.schema.json"
}
```

This relative reference is intended to be resolved from that file's location. A published `$id` must preserve the repository-relative layout or the consumer must register the local resource URI explicitly. Schema acceptance does not authorize the legacy registry builder to publish v2/v3 artifacts; versioned publication remains F06's responsibility.

`negotiateManifest(manifest, host)` requires the host to advertise manifest 3, provider API 3, each actual contribution group, operation kind and required capability. `hostVersion`, `providerApiVersion`, `platform`, and ready `runtimeDependencies` with matching id/version/digest satisfy corresponding package declarations; absent or incompatible requirements remain pending with distinct reasons. Its default is pending with `apiCompatible=false`. Installing an SDK does not grant execution support. Keep the existing `PLUGIN_API_VERSION='2.0.0'` and v1/v2 negotiation intact. `toLegacyViewV3` provides the old console's kind/kinds/type/pages/config/files/models/essential fields, with defaults `minHost='0.0.0'` and `apiVersion='3'`, but returns no legacy enhancement hooks and remains pending unless the caller explicitly provides an API 3 host. Do not pass a v3 package to the old prepareChat worker merely because its schema validates. The frontend integrator owns the `src/plugins.js` dispatcher and runtime gate.

Contracts cover authentication steps, stable structured account references, revision updates, dynamic model metadata, execute events, usage windows, actions, tools, hooks, page/panel/menu declarations, agents, operation jobs, resources and MCP declarations. Every unknown numeric usage/limit remains `null`; unknown status never means zero. Credentials are opaque revisioned references; no API DTO returns a token. Resource downloads use a host capability ID or a public HTTPS URL without query, fragment, userinfo or local path. Signed or authenticated upstream URLs stay behind the host capability. Public references cannot contain arbitrary fields such as secrets or local filesystem paths.

`PLUGIN_ENTRYPOINT` and `generated/plugin-entrypoint.json` freeze the F02 mechanism factory: a named `async createPlugin(context)` export, with `{contract:'ofm-native-mechanism/1',packageId,version}`, returns contribution group → declared contribution ID → own handler functions. Each handler receives `(input, {requestId, accountRef?, signal})` and returns JSON or an async iterable of JSON. Group names match `CONTRIBUTION_KINDS`. The host owns one-credit pull flow control and retains the worker lease through done/cancel/error. This is the module invocation mechanism, not an implementation of ProviderApi3 methods or an automatic binding to auth/network services; F02/F03/F04/F05 adapters provide actual services. The corresponding `NativePluginFactory`, `NativeFactoryContext`, and `NativeCallContext` types are generated.

The pure helpers check nonce/callback correlation, legal auth/job transitions, account-bound revisions, single-flight promises, execute event ordering and stable hook priorities. They do not persist login/job state; restart tests serialize and restore fixtures to verify stable references and transitions. Actual persistence, concurrent credential CAS, cancellation transport, backpressure, runtime isolation, account revocation, real side effects and MCP protocol execution remain F02–F05/F24/F26 and provider work. `cancelled` does not imply that upstream charges were refunded.

`generated/contracts.schema.json` uses JSON Schema 2020-12. `generated/manifest-v3.schema.json` is a standalone manifest entry with all definitions. `validateSchema` implements the emitted vocabulary, with a JSON-only preflight budget of 64 levels/20,000 nodes, not arbitrary JSON Schema or validation of a tool's own input schema. Consumers may use a standard 2020-12 validator against the same generated documents. `tests/check-schema.py` independently checks schema validity and every emitted vector with the optional test-only Python `jsonschema` package. The generated TypeScript interfaces distinguish PackageContext, ProviderContext and AccountContext, so describing providers and beginning authentication never require a fabricated account. Interfaces and test vectors are contract artifacts, not proof of working business features.

### 模型目录的可选能力

`ModelDescriptor` 保留严格的顶层结构。当前窗口、输出上限和输入模态分别使用
`contextWindow`、`maxOutput`、`inputModalities`。未知上限用 null。
以下信息只放在 `extensions`，缺失表示上游未声明。

- `maxContextWindow` 为最大上下文窗口，可能高于当前窗口。
- `reasoning` 是布尔值。明确为 false 时不发送开启思考的档位。
- `efforts` 按上游顺序列出可用档位，关闭档统一为 `none`。
- `effortDefault` 只在上游指定且属于菜单时提供。

示例见 `tests/model-menu-vectors.mjs`。运行 `node scripts/dynamic-model-metadata-test.mjs`
可从仓库根目录验证这些字段和严格顶层约束。
