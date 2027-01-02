/**
 * Run every offline suite in one command.
 *
 *     node scripts/test-all.mjs [--mode all|contributor|release] [--only <name>] [--shard <index>/<total>] [--concurrency <n>] [--list]
 *
 * These are the checks that need no network and spend no free-lane quota: each
 * one mounts the real module against a local stand-in. The live end-to-end run
 * against the gateway is separate and costs minutes and quota, so it stays a
 * deliberate act: `node scripts/host-selftest.mjs`.
 *
 * The default includes the manifest check because shipping a manifest that
 * disagrees with its files breaks the in-app upgrade for every user at once
 * (issue #1), and nothing else fails when that happens.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { testEnvironment } from './test-environment.mjs'

const scriptsDir = fileURLToPath(new URL('.', import.meta.url))
const failureLogDir = path.join(scriptsDir, '..', '.verify', 'test-all')
const options = { mode: 'all', only: null, shard: null, concurrency: '1' }
for (let index = 2; index < process.argv.length; index += 1) {
  const flag = process.argv[index]
  if (flag === '--list') {
    options.list = true
    continue
  }
  if (!['--mode', '--only', '--shard', '--concurrency'].includes(flag) || !process.argv[index + 1] || process.argv[index + 1].startsWith('--')) {
    console.error(`usage: node scripts/test-all.mjs [--mode all|contributor|release] [--only <name>] [--shard <index>/<total>] [--concurrency <n>] [--list] (invalid ${flag})`)
    process.exit(1)
  }
  options[flag.slice(2)] = process.argv[++index]
}
if (!['all', 'contributor', 'release'].includes(options.mode)) {
  console.error(`unknown test mode "${options.mode}"`)
  process.exit(1)
}
const concurrency = Number(options.concurrency)
if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 8) {
  console.error(`--concurrency must be an integer from 1 to 8 (got "${options.concurrency}")`)
  process.exit(1)
}
const { mode, only } = options
const releaseSuites = new Set(['manifest', 'legacy-payload', 'release', 'catalog', 'legacy-upgrade', 'engine-payload', 'desktop', 'client-determinism', 'native-bundle-upgrade'])
const contributorExcluded = new Set(['manifest', 'release', 'client-determinism'])

const suites = [
  ['offline-guard', 'offline-guard-test.mjs', []],
  ['manifest', 'build-manifest.mjs', ['--check']],
  // The shipped bundles (token-saver, o2a, core) and the engine parts must
  // match their sources; a stale src/o2a.js would make every suite below test
  // yesterday's shaping while src/o2a/ already looks updated.
  ['legacy-payload', 'build-legacy-payload.mjs', ['--check']],
  ['release', 'release-e2e.mjs', []],
  ['legacy-upgrade', 'legacy-upgrade-test.mjs', mode === 'contributor' ? [] : ['--production']],
  ['engine-payload', 'engine-payload-test.mjs', []],
  ['magpie-legacy', 'magpie-legacy-test.mjs', []],
  ['agent-adapters', 'agent-adapters-test.mjs', []],
  ['agent-adapters-suite', 'agent-adapters-suite-test.mjs', []],
  ['agent-adapters-workbench', 'agent-adapters-workbench-test.mjs', []],
  ['release-preparation', 'release-preparation-test.mjs', []],
  // The package closure expands every release entry and runs several esbuild/VM
  // checks; Windows under load needs more than the generic 120s budget.
  ['release-package', 'release-package-test.mjs', [], process.platform === 'win32' ? 240_000 : 120_000],
  // The npm channel is a rename of this tree; a missed registration literal
  // ships a package whose two halves mount under different names (#725/#835).
  ['scoped-publish', 'scoped-publish-test.mjs', []],
  ['dsh-market-index', 'dsh-market-index-test.mjs', []],
  ['client-build', 'build-client.mjs', ['--check']],
  ['client-determinism', '../client/verify-determinism.mjs', []],
  ['factory-contract', 'factory-contract-test.mjs', []],
  ['client-source', '../client/source-test.mjs', []],
  ['pool-controller', 'pool-controller-test.mjs', []],
  ['client-lint', 'client-lint.mjs', []],
  ['sponsor', 'sponsor-test.mjs', []],
  ['heatmap', 'heatmap-test.mjs', []],
  ['trust', 'trust-test.mjs', []],
  ['sanitize', 'sanitize-test.mjs', []],
  ['feed', 'feed-test.mjs', []],
  ['picks', 'picks-test.mjs', []],
  ['picks-ui', 'picks-ui-test.mjs', []],
  ['stat-bucket-ui', 'stat-bucket-ui-test.mjs', []],
  ['free-pool', 'free-pool-test.mjs', []],
  ['canonical-json', 'canonical-json-test.mjs', []],
  ['account-health', 'account-health-test.mjs', []],
  ['updater', 'updater-test.mjs', []],
  ['updater-windows', 'updater-windows-test.mjs', []],
  ['stable-channel', 'stable-channel-test.mjs', []],
  ['update-sources', 'update-sources-test.mjs', []],
  ['transition-upgrade', 'transition-upgrade-test.mjs', [], 420_000],
  ['upgrade-crash', 'upgrade-crash-test.mjs', []],
  ['update-cadence', 'update-cadence-test.mjs', []],
  ['upgrade-ui', 'upgrade-ui-test.mjs', [], process.platform === 'win32' ? 300_000 : 120_000],
  ['update-prompt', 'update-prompt-test.mjs', []],
  ['reload', 'reload-test.mjs', []],
  ['reload-notice', 'reload-notice-test.mjs', []],
  ['forward', 'forward-test.mjs', []],
  ['gemini-gateway', 'gemini-gateway-test.mjs', []],
  ['gemini-adapter', 'gemini-adapter-test.mjs', []],
  ['private-file', 'private-file-permissions-test.mjs', []],
  ['powershell-env', 'powershell-env-test.mjs', []],
  ['storage-acl', 'storage-acl-test.mjs', []],
  ['subscriptions', 'subscriptions-test.mjs', []],
  ['subscription-completion', 'subscription-completion-test.mjs', []],
  ['responses-refusal', 'responses-refusal-test.mjs', []],
  ['subscription-wiring', 'subscription-wiring-test.mjs', []],
  ['magpie-engine', 'magpie-engine-test.mjs', []],
  ['engine-transport', 'engine-transport-test.mjs', []],
  ['magpie-models', 'magpie-models-test.mjs', []],
  ['magpie-policy', 'magpie-policy-test.mjs', []],
  ['optional-workbench-routes', 'optional-workbench-routes-test.mjs', [], 120_000],
  ['audit-root-safety', 'audit-root-safety-test.mjs', [], 120_000],
  ['audit-upgrade-safety', 'audit-upgrade-safety-test.mjs', [], 120_000],
  ['audit-extlock-safety', 'audit-extlock-safety-test.mjs', [], 120_000],
  ['magpie-plugin', 'magpie-plugin-test.mjs', []],
  ['magpie-product', '../src/magpie/tests/product.test.mjs', []],
  ['magpie-host-launcher', '../src/magpie/tests/host-launcher.test.mjs', []],
  ['local-hub-platform', '../packages/local-hub/shared/tests/platform.test.mjs', [], process.platform === 'win32' ? 300_000 : 120_000],
  ['local-hub-standalone', '../packages/local-hub/shared/tests/standalone.test.mjs', [], process.platform === 'win32' ? 300_000 : 120_000],
  ['plugin-studio', '../packages/local-hub/shared/tests/plugin-studio.test.mjs', [], 180_000],
  ['local-hub-secrets', '../packages/local-hub/shared/tests/secrets.test.mjs', []],
  ['local-hub-structured', '../packages/local-hub/structured/tests/structured.test.mjs', []],
  ['local-hub-integration-ports', '../packages/local-hub/shared/tests/integration-ports.test.mjs', []],
  ['local-hub-capability-wiring', '../packages/local-hub/shared/tests/capability-wiring.test.mjs', []],
  ['local-hub-eac-ports', '../packages/local-hub/shared/tests/eac-ports.test.mjs', []],
  ['local-hub-runtime-ports', '../packages/local-hub/shared/tests/runtime-ports.test.mjs', []],
  ['local-hub-mcp-mount', '../packages/local-hub/mcp/tests/mount.test.mjs', []],
  ['local-hub-mcp-workflows', '../packages/local-hub/mcp/tests/workflows.test.mjs', []],
  ['local-hub-memory', '../packages/local-hub/memory/tests/memory.test.mjs', []],
  ['local-hub-code-review-commands', '../packages/local-hub/code-review/tests/commands.test.mjs', []],
  ['local-hub-code-review-frontend-state', '../packages/local-hub/code-review/tests/frontend-state.test.mjs', []],
  ['local-hub-code-review-gitlab', '../packages/local-hub/code-review/tests/gitlab.test.mjs', []],
  ['local-hub-code-review-module', '../packages/local-hub/code-review/tests/module.test.mjs', []],
  ['local-hub-code-review-reviews', '../packages/local-hub/code-review/tests/reviews.test.mjs', []],
  ['local-hub-code-review-workspaces', '../packages/local-hub/code-review/tests/workspaces-local.test.mjs', []],
  ['local-hub-workflows-activity', '../packages/local-hub/workflows/tests/activity.test.mjs', []],
  ['local-hub-workflows-agent-planning', '../packages/local-hub/workflows/tests/agent-planning.test.mjs', []],
  ['local-hub-workflows-engine', '../packages/local-hub/workflows/tests/engine.test.mjs', []],
  ['local-hub-workflows-expression', '../packages/local-hub/workflows/tests/expression.test.mjs', []],
  ['local-hub-workflows-module', '../packages/local-hub/workflows/tests/module.test.mjs', []],
  ['local-hub-workflows-planning', '../packages/local-hub/workflows/tests/planning.test.mjs', []],
  ['local-hub-workflows-sandbox', '../packages/local-hub/workflows/tests/sandbox.test.mjs', []],
  ['local-hub-workflows-schema', '../packages/local-hub/workflows/tests/schema.test.mjs', []],
  ['local-hub-workflows-store', '../packages/local-hub/workflows/tests/store.test.mjs', []],
  ['local-hub-guard-module', '../packages/local-hub/guard/tests/module.test.mjs', []],
  ['local-hub-guard-pipeline', '../packages/local-hub/guard/tests/pipeline.test.mjs', []],
  ['local-hub-guard-policy', '../packages/local-hub/guard/tests/policy.test.mjs', []],
  ['local-hub-guard-responses', '../packages/local-hub/guard/tests/responses.test.mjs', []],
  ['local-hub-research-content', '../packages/local-hub/research/tests/content.test.mjs', []],
  ['local-hub-research-fetch', '../packages/local-hub/research/tests/fetch.test.mjs', []],
  ['local-hub-research-module', '../packages/local-hub/research/tests/module.test.mjs', []],
  ['local-hub-research-public-fetch', '../packages/local-hub/research/tests/public-fetch.test.mjs', []],
  ['local-hub-retrieval-core', '../packages/local-hub/retrieval/tests/core.test.mjs', []],
  ['local-hub-retrieval-module', '../packages/local-hub/retrieval/tests/module.test.mjs', []],
  ['local-hub-retrieval-store', '../packages/local-hub/retrieval/tests/store.test.mjs', []],
  ['local-hub-review-judge', '../packages/local-hub/review/tests/judge.test.mjs', []],
  ['local-hub-review-module', '../packages/local-hub/review/tests/review.test.mjs', []],
  ['local-hub-router-difficulty', '../packages/local-hub/router/tests/difficulty.test.mjs', []],
  ['local-hub-router-module', '../packages/local-hub/router/tests/module.test.mjs', []],
  ['local-hub-vision-images', '../packages/local-hub/vision/images.test.mjs', []],
  ['local-hub-vision-management', '../packages/local-hub/vision/management.test.mjs', []],
  ['local-hub-vision-proxy', '../packages/local-hub/vision/proxy.test.mjs', []],
  ['local-hub-market-engine', '../packages/local-hub/market/tests/engine.test.mjs', []],
  ['local-hub-market-external', '../packages/local-hub/market/tests/external.test.mjs', []],
  ['local-hub-market-fixtures', '../packages/local-hub/market/tests/fixtures.test.mjs', []],
  ['local-hub-market-hf', '../packages/local-hub/market/tests/hf.test.mjs', []],
  ['local-hub-market-imports', '../packages/local-hub/market/tests/imports.test.mjs', []],
  ['local-hub-market-module', '../packages/local-hub/market/tests/module.test.mjs', []],
  ['local-hub-market-normalize', '../packages/local-hub/market/tests/normalize.test.mjs', []],
  ['local-hub-runtime-bun', '../packages/local-hub/runtime/tests/bun.test.mjs', []],
  ['eac-egress-settings', 'eac-egress-settings-test.mjs', []],
  ...['contracts', 'credentials', 'outbound', 'policy', 'protocol', 'security', 'simulator'].map(name => [`local-hub-connectors-${name}`, `../packages/local-hub/connectors/tests/${name}.test.mjs`, []]),
  ...[['hardware', 'hardware/hardware'], ['catalog', 'catalog/catalog'], ['downloads', 'downloads/downloads'], ['catalog-module', 'catalog/module']].map(([name, entry]) => [`local-hub-${name}`, `../packages/local-hub/${entry}.test.mjs`, []]),
  ['local-hub-llm-engine', '../packages/local-hub/engines/llm/test/llamacpp.test.mjs', []],
  ['local-hub-models-ui', 'local-hub-models-test.mjs', []],
  ['local-hub-llm-gguf', '../packages/local-hub/inference/test/gguf.test.mjs', []],
  ['local-hub-llm-module', '../packages/local-hub/inference/test/module.test.mjs', []],
  ['local-hub-llm-provider', '../packages/local-hub/inference/test/provider.test.mjs', []],
  ['local-hub-llm-gateway', '../packages/local-hub/inference/test/gateway.test.mjs', []],
  ['local-hub-llm-router', '../packages/local-hub/inference/test/router.test.mjs', []],
  ['local-hub-llm-tuner', '../packages/local-hub/inference/test/tuner.test.mjs', []],
  ['local-hub-llm-chat', '../packages/local-hub/inference/test/management.test.mjs', []],
  ['local-hub-bench', '../packages/local-hub/bench/test/bench.test.mjs', []],
  ['local-hub-bench-management', '../packages/local-hub/bench/test/management.test.mjs', []],
  ...['engines-module', 'storage-jobs', 'transports', 'workflows'].map(name => [`local-hub-media-${name}`, `../packages/local-hub/media/tests/${name}.test.mjs`, []]),
  ...['core', 'providers', 'runtime', 'stream', 'templates'].map(name => [`local-hub-voice-${name}`, `../packages/local-hub/voice/tests/${name}.test.mjs`, []]),
  ['local-hub-agents', '../packages/local-hub/agents/tests/run.mjs', []],
  ['local-hub-library-install', '../packages/local-hub/agents/tests/library-install.test.mjs', []],
  ['local-hub-binding-scope', '../packages/local-hub/mcp/tests/binding-scope.test.mjs', []],
  ['standalone-library-agent-bindings', '../packages/standalone/tests/library-agent-bindings.test.mjs', []],
  ['magpie-posix-launcher', '../src/magpie/tests/launcher-posix.test.mjs', []],
  ['magpie-windows-launcher', '../src/magpie/tests/launcher.test.mjs', [], 420_000, { noChildPreload: true }],
  ['workbench', 'workbench-test.mjs', []],
  ['agent-sessions', 'agent-sessions-test.mjs', []],
  ['workbench-dialog-state', 'workbench-dialog-state-test.mjs', []],
  ['workbench-library', 'workbench-library-test.mjs', []],
  ['workbench-management', 'workbench-management-test.mjs', []],
  ['client-terminal', 'client-terminal-test.mjs', []],
  ['smart-health-routing', 'smart-health-routing-test.mjs', []],
  ['quota-routing', 'quota-routing-test.mjs', []],
  ['combo-stays', 'combo-stays-test.mjs', []],
  ['turn-accounting', 'turn-accounting-test.mjs', []],
  ['chan-relay', 'chan-relay-test.mjs', []],
  ['channel-pack', 'channel-pack-test.mjs', []],
  ['channel-pack-loader', 'channel-pack-loader-test.mjs', []],
  ['channel-pack-gate', 'channel-pack-gate-test.mjs', []],
  ['channel-pack-response-body', 'channel-pack-response-body-test.mjs', []],
  ['llm-register-compat', 'llm-register-compat-test.mjs', []],
  // 账单归因键：宿主经 pi-ai 把会话 id 放在 HTTP 头里，网关补进 body 后 TRAE
  // 才能回查缓存命中。两个脚本各自覆盖半边，必须分别跑。
  ['session-header', 'session-header-test.mjs', []],
  ['gateway-session-header', 'gateway-session-header-test.mjs', []],
  ['channel-qoder-stream', 'qoder-stream-boundary-test.mjs', []],
  ['channel-qoder-accounts', 'qoder-account-race-test.mjs', []],
  ['channel-qoder-login', 'qoder-login-isolation-test.mjs', []],
  ['channel-qoder-community-quota', 'qoder-community-quota-test.mjs', []],
  ['channel-trae-cline-auth-routing', 'trae-cline-auth-routing-test.mjs', []],
  ['channel-cline-community-catalog', 'cline-community-catalog-test.mjs', []],
  ['channel-trae-community-exchange', 'trae-community-exchange-test.mjs', []],
  ['channel-trae-cline-renewal', 'trae-cline-renewal-isolated-test.mjs', []],
  // TRAE 「测试」/「重测」探针必须带自己的目录，否则回退 SOLO 端点吃 4011。
  ['channel-trae-probe-catalog', 'trae-probe-catalog-test.mjs', []],
  // agent-v3 任务传输（默认关闭，DSH_TRAE_AGENT_V3=1 或界面开关开启）。
  ['channel-trae-agent-v3', 'trae-agent-v3-test.mjs', []],
  // 原生 agent-v5 传输（默认关闭，DSH_TRAE_AGENT_V5=1 或界面开关开启）。
  ['channel-trae-agent-v5', 'trae-agent-v5-test.mjs', []],
  // agent-v3 历史快照增量发送（默认关闭，显式开启后覆盖纯文本与工具调用会话）。
  ['channel-trae-agent-incremental', 'trae-agent-v3-incremental-test.mjs', []],
  // remote chat-session 传输（DSH_TRAE_REMOTE_SESSION=1）：可选通道，默认关闭。
  ['channel-trae-remote-session', 'trae-remote-session-test.mjs', []],
  ['channel-trae-remote-adapter', 'trae-remote-session-adapter-test.mjs', []],
  ['channel-trae-cline-sessions', 'trae-cline-session-race-test.mjs', []],
  ['channel-loomy-raccoon', 'loomy-raccoon-connectivity-test.mjs', []],
  ['channel-gemini', 'gemini-connectivity-isolated-test.mjs', ['--commit-race']],
  ['channel-lobsterai', 'lobsterai-connectivity-isolated-test.mjs', ['--commit-race']],
  ['channel-minimax-contract', 'minimax-isolated-community-contract-test.mjs', []],
  ['channel-minimax-claim-delay', 'minimax-claim-delay-test.mjs', []],
  ['channel-minimax-rotation-safety', 'minimax-rotation-safety-isolated-test.mjs', []],
  ['channel-zcode-business', 'zcode-isolated-biz-envelope-test.mjs', []],
  ['channel-zcode-catalog', 'zcode-catalog-community-isolated-test.mjs', []],
  ['channel-zcode-project-token', 'zcode-project-token-isolated-test.mjs', []],
  // 缓存命中回查的对账语义 + 「产出的 usage 能不能通过 DSH 的 normalizeUsage」。
  // 后者是静默失败的高风险面：被丢弃的一条 usage 会让该轮 token 全部不可用。
  ['trae-billing', 'trae-billing-test.mjs', []],
  ['channel-queue-admission', 'channel-queue-admission-test.mjs', []],
  // 「限流打散」三个可选开关（请求前延迟、多账号轮转、仅用主账号）。也由 `channel-source`
  // 通过 `channel-pack-test.mjs` 的 source 回归间接触发；登记为独立套件便于
  // 用 `--only rate-limit-spread` 直接定位。
  ['rate-limit-spread', 'rate-limit-spread-test.mjs', []],
  ['minimax-tool-name', 'minimax-tool-name-test.mjs', []],
  ['minimax-refresh-concurrency', 'minimax-refresh-concurrency-test.mjs', []],
  ['auto-checkin-tick', 'auto-checkin-tick-test.mjs', []],
  ['channel-source', 'channel-pack-test.mjs', ['--source', '--channels-only']],
  ['channel-network', 'channel-network-test.mjs', []],
  ['channel-credits-rpc', 'channel-credits-rpc-test.mjs', []],
  ['channel-credits-ui', 'channel-credits-ui-test.mjs', []],
  ['channel-model-actions', 'channel-model-actions-test.mjs', []],
  ['channel-card-status-refresh', 'channel-card-status-refresh-test.mjs', []],
  ['trae-max-context-ui', 'trae-max-context-ui-test.mjs', []],
  ['trae-max-context-product', 'trae-max-context-product-test.mjs', []],
  ['trae-agent-v3-ui', 'trae-agent-v3-ui-test.mjs', []],
  ['channel-login', 'channel-login-test.mjs', []],
  ['channel-response-ui', 'channel-response-ui-test.mjs', []],
  ['channel-backup-ui', 'channel-backup-ui-test.mjs', []],
  ['subagent-allowlist', 'subagent-allowlist-test.mjs', []],
  ['qoder-catalog', 'qoder-catalog-test.mjs', []],
  ['qoder-machine', 'qoder-machine-test.mjs', []],
  ['zcode-4-contract', 'zcode-4-client-contract-test.mjs', []],
  ['channel-compatibility', 'channel-compatibility-test.mjs', []],
  ['channel-localization', 'channel-localization-test.mjs', []],
  ['client-async-locale', 'client-async-locale-test.mjs', []],
  ['client-async-locale-ui', 'client-async-locale-ui-test.mjs', []],
  ['client-market-page', 'client-market-page-test.mjs', []],
  ['plugin-nav-layout-ui', 'plugin-nav-layout-ui-test.mjs', []],
  ['nav-dock-scroll', 'nav-dock-scroll-test.mjs', []],
  ['gemini-manual-callback', 'gemini-manual-callback-test.mjs', []],
  ['gemini-manual-rpc', 'gemini-manual-rpc-test.mjs', []],
  ['open-external', 'open-external-test.mjs', []],
  ['channel-image-pricing', 'channel-image-pricing-test.mjs', []],
  ['forward-boot', 'forward-boot-test.mjs', []],
  ['standalone', 'standalone-test.mjs', []],
  ['desktop', 'desktop-test.mjs', []],
  ['desktop-bootstrap', 'desktop-bootstrap-test.mjs', []],
  ['desktop-engine-resources', 'desktop-engine-resources-test.mjs', []],
  ['release-notes', 'release-notes-test.mjs', []],
  ['desktop-update', 'desktop-update-test.mjs', []],
  ['standalone-desktop-regression', 'standalone-desktop-regression-test.mjs', []],
  ['standalone-page-lifecycle', 'standalone-page-lifecycle-test.mjs', []],
  ['leaderboard', 'leaderboard-test.mjs', []],
  ['leaderboard-frontend', 'leaderboard-frontend-test.mjs', []],
  ['leaderboard-ui', 'leaderboard-ui-test.mjs', []],
  ['standalone-management', 'standalone-management-test.mjs', []],
  ['standalone-management-transport', 'standalone-management-transport-test.mjs', []],
  ['market-stats', '../packages/market-service/tests/market-stats.test.mjs', []],
  ['standalone-lan', 'standalone-lan-test.mjs', []],
  ['standalone-health', 'standalone-health-test.mjs', []],
  ['standalone-frontend', 'standalone-frontend-test.mjs', []],
  ['frontend-motion', 'frontend-motion-test.mjs', []],
  ['standalone-workflows', 'standalone-workflows-test.mjs', []],
  ['standalone-format', 'standalone-format-test.mjs', []],
  ['standalone-visibility-ui', 'standalone-visibility-ui-test.mjs', []],
  ['standalone-client-regression', 'standalone-client-regression-test.mjs', []],
  ['standalone-channels', 'standalone-channels-test.mjs', []],
  ['standalone-channel-filter', 'standalone-channel-filter-test.mjs', []],
  ['standalone-model-operation', 'standalone-model-operation-test.mjs', []],
  ['standalone-settings-host', 'standalone-settings-host-test.mjs', []],
  ['standalone-login-terminal', 'standalone-login-terminal-test.mjs', []],
  // Twelve Windows ACL checks measured ~49s; the child budget is 150s on Windows,
  // so the suite deadline must sit above it rather than below.
  ['standalone-package', 'standalone-package-test.mjs', ['--sources-only'], process.platform === 'win32' ? 360_000 : 240_000],
  ['feedback-server', 'feedback-server-test.mjs', []],
  ['feedback-proxy', 'feedback-proxy-test.mjs', []],
  ['feedback-e2e', 'feedback-e2e-test.mjs', []],
  ['feedback-plugin', 'feedback-plugin-test.mjs', []],
  ['community', 'community-test.mjs', []],
  ['community-ui', 'community-ui-test.mjs', []],
  ['feedback-plugin-ui', 'feedback-plugin-ui-test.mjs', []],
  ['bun-fetch', 'bun-fetch-test.mjs', []],
  ['free-lane-compat', 'free-lane-compat-test.mjs', []],
  ['stable-session', 'stable-session-test.mjs', []],
  ['egress', 'egress-test.mjs', []],
  ['egress-settings', 'egress-settings-test.mjs', []],
  ['egress-availability', 'egress-availability-test.mjs', []],
  ['effort', 'effort-test.mjs', []],
  ['projection', 'projection-test.mjs', []],
  ['reasoning-replay', 'reasoning-replay-test.mjs', []],
  ['fingerprint', 'fingerprint-test.mjs', []],
  ['wire-tool-alias', 'wire-tool-alias-test.mjs', []],
  ['opencode-parity', 'opencode-parity-test.mjs', []],
  ['free-lane-wire', 'free-lane-wire-test.mjs', []],
  ['lane-exit', 'lane-exit-test.mjs', []],
  ['o2a-assets', 'o2a-assets-test.mjs', []],
  ['freetier-gate', 'freetier-gate-test.mjs', []],
  ['free-lane-quota', 'free-lane-quota-test.mjs', []],
  ['extensions', 'extensions-test.mjs', []],
  ['extensions-version-management', 'extensions-version-management-test.mjs', []],
  ['plugins', 'plugins-test.mjs', []],
  ['api-version', 'api-version-test.mjs', []],
  ['plugins-ui', 'plugins-ui-test.mjs', []],
  ['sniff', 'sniff-test.mjs', []],
  ['stream-failure', 'stream-failure-test.mjs', []],
  ['native-stream-terminals', '../src/plugin-platform/tests/stream-terminals.test.mjs', []],
  ['native-production-config', '../src/plugin-platform/tests/production-config.test.mjs', []],
  ['native-production-state', '../src/plugin-platform/tests/production-state.test.mjs', []],
  ['native-candidate-installation', '../src/plugin-platform/tests/candidate-installation.test.mjs', [], 720_000],
  ['native-trae-bundle', '../src/plugin-platform/tests/production-trae-bundle.test.mjs', []],
  ['native-market-route', 'native-market-route-test.mjs', []],
  ['native-market-registry', 'native-market-registry-test.mjs', []],
  ['native-market-standalone', 'native-market-standalone-test.mjs', []],
  ['native-adapters', '../src/plugin-platform/tests/adapters.test.mjs', []],
  ['native-admission', '../src/plugin-platform/tests/admission.test.mjs', []],
  ['native-extensions-integration', '../src/plugin-platform/tests/extensions-integration.test.mjs', []],
  ['native-product-models', '../src/plugin-platform/tests/product-models.test.mjs', []],
  ['native-product-models-failover', '../src/plugin-platform/tests/product-models-failover.test.mjs', []],
  ['native-bundle-upgrade', 'native-bundle-upgrade-test.mjs', [], 240_000],
  ['native-channel-snapshot', '../src/plugin-platform/tests/channel-snapshot.test.mjs', []],
  ['native-channel-preferences', '../src/plugin-platform/tests/channel-preferences.test.mjs', []],
  ['native-quota-center', '../src/plugin-platform/tests/quota-center.test.mjs', []],
  ['account-selector', 'account-selector-test.mjs', []],
  ['gateway-image', 'gateway-image-test.mjs', []],
  ['gateway-keys', 'gateway-keys-test.mjs', []],
  ['gateway-key-forward', 'gateway-key-forward-test.mjs', []],
  ['gateway-limits', 'gateway-limits-test.mjs', []],
  ['native-safe-remove', '../src/plugin-platform/tests/safe-remove.test.mjs', []],
  ['native-production-auth', '../src/plugin-platform/tests/production-auth.test.mjs', []],
  ['native-usage-read-model', '../src/plugin-platform/tests/usage-read-model.test.mjs', []],
  ['stream-toolcall', 'stream-toolcall-test.mjs', []],
  ['truncation', 'truncation-test.mjs', []],
  ['recovery-estimate', 'recovery-estimate-test.mjs', []],
  ['recovery', 'recovery-test.mjs', []],
  ['retry-safety', 'retry-safety-test.mjs', []],
  ['usage-sanitize', 'usage-sanitize-test.mjs', []],
  ['speed-stat', 'speed-stat-test.mjs', []],
  ['picker', 'picker-test.mjs', []],
  ['tui', 'tui-test.mjs', []],
  ['catalog', 'catalog-test.mjs', mode === 'contributor' ? ['--contributor'] : []],
  ['vault', 'vault-test.mjs', []],
  ['mint-eac-seal', 'mint-eac-seal-test.mjs', []],
  ['eac-auth', 'eac-auth-test.mjs', []],
  ['eac-abort', 'eac-abort-test.mjs', []],
  ['eac-login', 'eac-login-test.mjs', []],
  ['eac-runtime-metadata', 'eac-runtime-metadata-test.mjs', []],
  ['free-runtime-metadata', 'free-runtime-metadata-test.mjs', []],
  ['dynamic-model-metadata', 'dynamic-model-metadata-test.mjs', []],
  ['catalog-metadata', 'catalog-metadata-test.mjs', []],
  ['eac-model-catalog', 'eac-model-catalog-test.mjs', []],
  ['kilo', 'kilo-test.mjs', []],
  ['offline', 'offline-test.mjs', []],
  // The aggregated feature set: the token savers ported from the upstream
  // routers, the provider registry, the failure/chain brain, the Anthropic
  // wire, the local answers, and the aggregate lane driver. Each is a pure
  // module with its own offline suite; `aggregate-wiring` is the one that
  // proves the host actually reaches them.
  ['rtk', 'rtk-test.mjs', []],
  ['rtk-shape', 'rtk-shape-test.mjs', []],
  ['local-optimize', 'local-optimize-test.mjs', []],
  ['registry', 'registry-test.mjs', []],
  ['eac-star-gate', '../packages/local-hub/shared/tests/star-gate.test.mjs', []],
  ['eac-maintenance', 'eac-maintenance-test.mjs', []],
  ['eac-capability-catalog', 'eac-capability-catalog-test.mjs', []],
  ['route', 'route-test.mjs', []],
  ['combo-advance', 'combo-advance-test.mjs', []],
  ['account-channel-routing', 'account-channel-routing-test.mjs', []],
  ['account-channel-model', 'account-channel-model-test.mjs', []],
  ['catalog-announcement-loop', 'catalog-announcement-loop-test.mjs', []],
  ['prompt-saver', 'prompt-saver-test.mjs', []],
  ['anthropic', 'anthropic-test.mjs', []],
  ['eac-multimodal', 'eac-multimodal-test.mjs', []],
  ['audio-http', 'audio-http-test.mjs', []],
  ['local-models', 'local-models-test.mjs', []],
  ['standalone-multimodal-ui', 'standalone-multimodal-ui-test.mjs', []],
  ['multimodal-gateway', 'multimodal-gateway-test.mjs', []],
  ['aggregate', 'aggregate-test.mjs', []],
  ['aggregate-wiring', 'aggregate-wiring-test.mjs', []],
  ['custom-provider', 'custom-provider-test.mjs', []],
  ['model-test', 'model-test-test.mjs', []],
  ['model-guide', 'model-guide-test.mjs', []],
  ['model-discovery', 'model-discovery-test.mjs', []],
  ['model-test-probe-race', 'model-test-probe-race-test.mjs', []],
  ['model-test-finish-integration', 'model-test-finish-integration-test.mjs', []],
  ['bench-integration', 'bench-integration-test.mjs', []],
  ['plugin-bench-ui', 'plugin-bench-ui-test.mjs', []],
  ['gateway-source', 'gateway-source-test.mjs', []],
  ['gateway-disconnect', 'gateway-disconnect-test.mjs', []],
  ['standalone-nav', 'standalone-nav-test.mjs', []],
  ['headroom', 'headroom-test.mjs', []],
  ['response-body-cleanup', 'response-body-cleanup-test.mjs', []],
].filter(([name]) => (mode === 'contributor' ? !contributorExcluded.has(name)
  : mode === 'release' ? releaseSuites.has(name) : true)
  && (only === null || name.startsWith(only)))

if (only !== null && suites.length === 0) {
  console.error(`--only "${only}" selected no suite`)
  process.exit(1)
}

/**
 * CI shards: `--shard 2/6` keeps one bucket of the selected suites.
 *
 * The offline job is a single process, so its wall time is the sum of every
 * suite. Each shard recomputes the same weighted assignment and runs only its
 * own bucket: runners share no state, there is no coordinator step, and a
 * suite added or removed later only shifts the remaining ones. Weights are
 * measured wall time on ubuntu-latest (scripts/ci-suite-weights.json); an
 * unknown suite gets the default weight so it still lands in a bucket.
 */
function readSuiteWeights() {
  const file = path.join(scriptsDir, 'ci-suite-weights.json')
  const fallback = { defaultMs: 300, weights: {} }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    const weights = {}
    for (const [name, ms] of Object.entries(parsed.weights ?? {})) {
      if (Number.isFinite(ms) && ms > 0) weights[name] = ms
    }
    const defaultMs = Number.isFinite(parsed.defaultMs) && parsed.defaultMs > 0 ? parsed.defaultMs : fallback.defaultMs
    return { defaultMs, weights }
  } catch (error) {
    console.warn(`warning: ${path.basename(file)} unreadable (${error.message}); sharding with the default weight`)
    return fallback
  }
}

function parseShard(value) {
  if (value === null) return null
  const match = /^([1-9]\d{0,2})\/([1-9]\d{0,2})$/.exec(value)
  if (!match) {
    console.error(`invalid --shard "${value}" — expected <index>/<total>, for example 2/6`)
    process.exit(1)
  }
  const index = Number(match[1])
  const total = Number(match[2])
  if (index > total) {
    console.error(`invalid --shard "${value}" — index ${index} is above total ${total}`)
    process.exit(1)
  }
  return { index, total }
}

function shardSuites(allSuites, total) {
  const { defaultMs, weights } = readSuiteWeights()
  const weightOf = name => weights[name] ?? defaultMs
  const buckets = Array.from({ length: total }, () => [])
  const loads = new Array(total).fill(0)
  // Longest first: the 60s suites set the floor for whichever shard takes them,
  // so packing them before the hundreds of 100ms suites keeps buckets even.
  const ordered = [...allSuites].sort((left, right) => weightOf(right[0]) - weightOf(left[0]) || left[0].localeCompare(right[0]))
  for (const suite of ordered) {
    let target = 0
    for (let candidate = 1; candidate < total; candidate += 1) {
      if (loads[candidate] < loads[target]) target = candidate
    }
    loads[target] += weightOf(suite[0])
    buckets[target].push(suite)
  }
  return buckets
}

const shard = parseShard(options.shard)
if (shard !== null) {
  suites.splice(0, suites.length, ...shardSuites(suites, shard.total)[shard.index - 1])
}

if (options.list) {
  for (const [name] of suites) console.log(name)
  process.exit(0)
}

/**
 * A suite that hangs must leave enough output to identify where it stopped.
 *
 * One of these bound a fixed port, lost the race to a suite running beside it, and
 * then sat in a `fetch` whose socket nobody answered — three minutes of the
 * runner's own ceiling, after which it printed six `ok` lines as the "failure
 * detail" because buffered child output was unavailable. The deadline is well
 * above the slowest suite, and live output now identifies the last check seen.
 */
// Windows suites include real PowerShell/ACL and process-tree work. A loaded
// host can double those timings; keep a per-suite ceiling that still kills a
// genuine hang but does not turn a slow machine into a false failure.
const SUITE_TIMEOUT_MS = process.platform === 'win32' ? 180_000 : 120_000

/**
 * Run a suite while forwarding its output as it arrives. Keeping the output
 * live is important here: a timeout kills the child before a buffered pipe can
 * be read, which used to erase the last check printed by recovery-test.mjs.
 */
function runSuite(script, args, timeoutMs = SUITE_TIMEOUT_MS, suiteOptions = {}) {
  return new Promise(resolve => {
    const env = testEnvironment()
    if (env.OFM_BROWSER_EXECUTABLE) env.OFM_BROWSER_PATH = env.OFM_BROWSER_EXECUTABLE
    const child = spawn(process.execPath, [path.join(scriptsDir, script), ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      // Offline suites mock Node fetch. The Bun protocol has its own loopback
      // tests; never let an existing mock accidentally send a live request.
      env: {
        ...env,
        NODE_OPTIONS: `--import "${new URL('./lib/offline-preload.mjs', import.meta.url).href}"`,
        ...(suiteOptions.noChildPreload ? { OFM_OFFLINE_PRELOAD_NO_CHILD: '1' } : {}),
      },
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let forceKillTimer
    let spawnError = null
    const started = Date.now()
    const forward = (stream, chunk) => {
      const text = chunk.toString()
      stream === 'stdout' ? stdout += text : stderr += text
      if (!suiteOptions.bufferOutput) process[stream].write(text)
    }
    child.stdout.on('data', chunk => forward('stdout', chunk))
    child.stderr.on('data', chunk => forward('stderr', chunk))
    // Parallel workers contend for the same CPU and disk. The suite deadline
    // exists to kill a genuine hang, not to turn a loaded host into a failure,
    // so a parallel run gets twice the sequential budget.
    const budget = concurrency > 1 ? timeoutMs * 2 : timeoutMs
    const deadline = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return
      timedOut = true
      child.kill()
      forceKillTimer = setTimeout(() => child.kill('SIGKILL'), 500)
    }, budget)
    child.once('error', error => {
      spawnError = error
    })
    child.once('close', (status, signal) => {
      clearTimeout(deadline)
      if (forceKillTimer !== undefined) clearTimeout(forceKillTimer)
      resolve({ error: spawnError, signal, status, stdout, stderr, ms: Date.now() - started, timeoutMs: budget, timedOut })
    })
  })
}

const results = new Array(suites.length)
const startedAt = new Date().toISOString()
const shardLabel = shard === null ? '' : ` — shard ${shard.index}/${shard.total} (${suites.length} suites)`
console.log(`test mode: ${mode}${shardLabel}${mode === 'contributor' ? ' — code checks only; release readiness is checked separately' : ''}${concurrency > 1 ? ` — ${concurrency} suites in parallel` : ''}`)

function report(result, run) {
  // In sequential mode the child streamed live above this line. In parallel
  // mode the output is buffered per suite so two suites cannot interleave;
  // failures replay it once, while successes stay a single line.
  if (concurrency > 1 && !result.ok) process.stdout.write(`${run.stdout}${run.stderr}`)
  console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${result.name.padEnd(14)} ${String(result.ms).padStart(5)} ms`)
  if (!result.ok) {
    if (result.timeout) console.log(`       killed at the ${run.timeoutMs / 1000}s deadline — the output above is the last diagnostic from the suite`)
    else if (result.hung) console.log(`       never finished (${run.error?.message ?? `signal ${result.signal}`})`)
    const detail = result.output.filter(line => /^(FAIL|✗|Error|error:)/.test(line.trim())).slice(0, 6)
    for (const line of (detail.length > 0 ? detail : result.output.slice(-12))) console.log(`       ${line}`)
  }
}

async function runOne(index) {
  const [name, script, args, timeoutMs, suiteOptions] = suites[index]
  const run = await runSuite(script, args, timeoutMs, { ...suiteOptions, bufferOutput: concurrency > 1 })
  const output = `${run.stdout}${run.stderr}`.trimEnd().split('\n')
  const hung = run.timedOut || run.error !== null || run.signal !== null
  const result = { name, ok: !hung && run.status === 0, ms: run.ms, output, hung, timeout: run.timedOut, status: run.status, signal: run.signal }
  results[index] = result
  // Keep the complete output of a failed suite; the console only prints a
  // short tail, which is not enough to tell a port/timing flake from a real
  // regression. This directory is gitignored.
  if (!result.ok) {
    fs.mkdirSync(failureLogDir, { recursive: true })
    fs.writeFileSync(path.join(failureLogDir, `${name}.log`), `${output.join('\n')}\n`)
  }
  report(result, run)
}

if (concurrency === 1) {
  for (let index = 0; index < suites.length; index += 1) await runOne(index)
} else {
  // These suites assert exact bind failures or drive real timers. Running them
  // beside another suite changes the socket error (Windows can answer EACCES
  // instead of EADDRINUSE) or delays a timer past the scenario's own guard.
  // They are short; pay for a serial prologue instead of weakening the checks.
  const serialSuites = new Set(['forward', 'plugin-studio', 'recovery'])
  const serial = suites.map((suite, index) => ({ suite, index })).filter(({ suite }) => serialSuites.has(suite[0]))
  const parallel = suites.map((suite, index) => ({ suite, index })).filter(({ suite }) => !serialSuites.has(suite[0]))
  for (const { index } of serial) await runOne(index)
  let cursor = 0
  const worker = async () => {
    for (;;) {
      const item = parallel[cursor]
      cursor += 1
      if (item === undefined) return
      await runOne(item.index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, parallel.length) }, worker))
}

const failed = results.filter(result => !result.ok)
const totalMs = results.reduce((sum, result) => sum + result.ms, 0)
const wallMs = Date.now() - Date.parse(startedAt)
console.log(`\n${results.length - failed.length}/${results.length} suites passed${failed.length > 0 ? ` — ${failed.map(f => f.name).join(', ')} failed` : ''} in ${(wallMs / 1000).toFixed(1)}s${concurrency > 1 ? ` (${(totalMs / 1000).toFixed(1)}s suite time)` : ''}`)

fs.mkdirSync(failureLogDir, { recursive: true })
fs.writeFileSync(path.join(failureLogDir, 'last-run.json'), `${JSON.stringify({
  mode, concurrency, startedAt, wallMs, totalMs,
  passed: results.length - failed.length, failed: failed.map(result => result.name),
  suites: results.map(result => ({ name: result.name, ok: result.ok, ms: result.ms, timedOut: result.timeout, status: result.status, signal: result.signal })),
}, null, 2)}\n`)
process.exitCode = failed.length === 0 ? 0 : 1
