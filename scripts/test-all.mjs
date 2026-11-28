/**
 * Run every offline suite in one command.
 *
 *     node scripts/test-all.mjs [--mode all|contributor|release] [--only <name>]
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
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptsDir = fileURLToPath(new URL('.', import.meta.url))
const options = { mode: 'all', only: null }
for (let index = 2; index < process.argv.length; index += 1) {
  const flag = process.argv[index]
  if (!['--mode', '--only'].includes(flag) || !process.argv[index + 1] || process.argv[index + 1].startsWith('--')) {
    console.error(`usage: node scripts/test-all.mjs [--mode all|contributor|release] [--only <name>] (invalid ${flag})`)
    process.exit(1)
  }
  options[flag.slice(2)] = process.argv[++index]
}
if (!['all', 'contributor', 'release'].includes(options.mode)) {
  console.error(`unknown test mode "${options.mode}"`)
  process.exit(1)
}
const { mode, only } = options
const releaseSuites = new Set(['manifest', 'legacy-payload', 'release', 'catalog', 'legacy-upgrade', 'engine-payload', 'desktop'])

const suites = [
  ['manifest', 'build-manifest.mjs', ['--check']],
  // The shipped bundles (token-saver, o2a, core) and the engine parts must
  // match their sources; a stale src/o2a.js would make every suite below test
  // yesterday's shaping while src/o2a/ already looks updated.
  ['legacy-payload', 'build-legacy-payload.mjs', ['--check']],
  ['release', 'release-e2e.mjs', []],
  ['legacy-upgrade', 'legacy-upgrade-test.mjs', mode === 'contributor' ? [] : ['--production']],
  ['engine-payload', 'engine-payload-test.mjs', []],
  ['release-preparation', 'release-preparation-test.mjs', []],
  // The npm channel is a rename of this tree; a missed registration literal
  // ships a package whose two halves mount under different names (#725/#835).
  ['scoped-publish', 'scoped-publish-test.mjs', []],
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
  ['updater', 'updater-test.mjs', []],
  ['upgrade-ui', 'upgrade-ui-test.mjs', []],
  ['reload', 'reload-test.mjs', []],
  ['reload-notice', 'reload-notice-test.mjs', []],
  ['forward', 'forward-test.mjs', []],
  ['gemini-gateway', 'gemini-gateway-test.mjs', []],
  ['private-file', 'private-file-permissions-test.mjs', []],
  ['subscriptions', 'subscriptions-test.mjs', []],
  ['subscription-completion', 'subscription-completion-test.mjs', []],
  ['responses-refusal', 'responses-refusal-test.mjs', []],
  ['subscription-wiring', 'subscription-wiring-test.mjs', []],
  ['magpie-engine', 'magpie-engine-test.mjs', []],
  ['engine-transport', 'engine-transport-test.mjs', []],
  ['magpie-models', 'magpie-models-test.mjs', []],
  ['magpie-policy', 'magpie-policy-test.mjs', []],
  ['magpie-plugin', 'magpie-plugin-test.mjs', []],
  ['workbench', 'workbench-test.mjs', []],
  ['workbench-dialog-state', 'workbench-dialog-state-test.mjs', []],
  ['workbench-library', 'workbench-library-test.mjs', []],
  ['workbench-management', 'workbench-management-test.mjs', []],
  ['client-terminal', 'client-terminal-test.mjs', []],
  ['quota-routing', 'quota-routing-test.mjs', []],
  ['turn-accounting', 'turn-accounting-test.mjs', []],
  ['chan-relay', 'chan-relay-test.mjs', []],
  ['channel-pack', 'channel-pack-test.mjs', []],
  ['channel-pack-gate', 'channel-pack-gate-test.mjs', []],
  // The other half of the same chain: `pack.js` is itself generated from
  // `vendor/channel-pack/src`. A check rather than a build, so CI fails instead
  // of rewriting a tracked artifact.
  ['channel-pack-build', 'build-channel-pack.mjs', ['--check']],
  // The standalone bundle is generated from `vendor/channel-pack/pack.js`. When
  // it goes stale, the desktop app and the standalone service keep running the
  // previous bundle's logic while every source-level suite passes — that is
  // exactly how the Qoder WASM double free (#895) survived a fix in `pack.js`:
  // `packages/standalone/channels/business.mjs` stayed at the pre-fix bytes.
  ['standalone-channels-build', 'build-standalone-channels.mjs', ['--check']],
  ['auto-checkin-tick', 'auto-checkin-tick-test.mjs', []],
  ['channel-source', 'channel-pack-test.mjs', ['--source', '--channels-only']],
  ['channel-network', 'channel-network-test.mjs', []],
  ['channel-credits-rpc', 'channel-credits-rpc-test.mjs', []],
  ['channel-credits-ui', 'channel-credits-ui-test.mjs', []],
  ['channel-model-actions', 'channel-model-actions-test.mjs', []],
  ['channel-login', 'channel-login-test.mjs', []],
  ['channel-backup-ui', 'channel-backup-ui-test.mjs', []],
  ['qoder-catalog', 'qoder-catalog-test.mjs', []],
  ['channel-compatibility', 'channel-compatibility-test.mjs', []],
  ['channel-localization', 'channel-localization-test.mjs', []],
  ['client-async-locale', 'client-async-locale-test.mjs', []],
  ['client-async-locale-ui', 'client-async-locale-ui-test.mjs', []],
  ['plugin-nav-layout-ui', 'plugin-nav-layout-ui-test.mjs', []],
  ['gemini-manual-callback', 'gemini-manual-callback-test.mjs', []],
  ['gemini-manual-rpc', 'gemini-manual-rpc-test.mjs', []],
  ['open-external', 'open-external-test.mjs', []],
  ['channel-image-pricing', 'channel-image-pricing-test.mjs', []],
  ['forward-boot', 'forward-boot-test.mjs', []],
  ['standalone', 'standalone-test.mjs', []],
  ['desktop', 'desktop-test.mjs', []],
  ['desktop-bootstrap', 'desktop-bootstrap-test.mjs', []],
  ['desktop-engine-resources', 'desktop-engine-resources-test.mjs', []],
  ['desktop-update', 'desktop-update-test.mjs', []],
  ['standalone-desktop-regression', 'standalone-desktop-regression-test.mjs', []],
  ['standalone-page-lifecycle', 'standalone-page-lifecycle-test.mjs', []],
  ['standalone-management', 'standalone-management-test.mjs', []],
  ['standalone-lan', 'standalone-lan-test.mjs', []],
  ['standalone-frontend', 'standalone-frontend-test.mjs', []],
  ['standalone-visibility-ui', 'standalone-visibility-ui-test.mjs', []],
  ['standalone-client-regression', 'standalone-client-regression-test.mjs', []],
  ['standalone-channels', 'standalone-channels-test.mjs', []],
  ['standalone-channel-filter', 'standalone-channel-filter-test.mjs', []],
  ['standalone-model-operation', 'standalone-model-operation-test.mjs', []],
  ['standalone-settings-host', 'standalone-settings-host-test.mjs', []],
  ['standalone-login-terminal', 'standalone-login-terminal-test.mjs', []],
  ['standalone-package', 'standalone-package-test.mjs', ['--sources-only']],
  ['feedback-server', 'feedback-server-test.mjs', []],
  ['feedback-proxy', 'feedback-proxy-test.mjs', []],
  ['feedback-e2e', 'feedback-e2e-test.mjs', []],
  ['feedback-plugin', 'feedback-plugin-test.mjs', []],
  ['feedback-plugin-ui', 'feedback-plugin-ui-test.mjs', []],
  ['bun-fetch', 'bun-fetch-test.mjs', []],
  ['free-lane-compat', 'free-lane-compat-test.mjs', []],
  ['stable-session', 'stable-session-test.mjs', []],
  ['egress', 'egress-test.mjs', []],
  ['egress-settings', 'egress-settings-test.mjs', []],
  ['egress-availability', 'egress-availability-test.mjs', []],
  ['effort', 'effort-test.mjs', []],
  ['projection', 'projection-test.mjs', []],
  ['fingerprint', 'fingerprint-test.mjs', []],
  ['wire-tool-alias', 'wire-tool-alias-test.mjs', []],
  ['opencode-parity', 'opencode-parity-test.mjs', []],
  ['free-lane-wire', 'free-lane-wire-test.mjs', []],
  ['lane-exit', 'lane-exit-test.mjs', []],
  ['o2a-assets', 'o2a-assets-test.mjs', []],
  ['freetier-gate', 'freetier-gate-test.mjs', []],
  ['free-lane-quota', 'free-lane-quota-test.mjs', []],
  ['extensions', 'extensions-test.mjs', []],
  ['plugins', 'plugins-test.mjs', []],
  ['api-version', 'api-version-test.mjs', []],
  ['plugins-ui', 'plugins-ui-test.mjs', []],
  ['sniff', 'sniff-test.mjs', []],
  ['stream-failure', 'stream-failure-test.mjs', []],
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
  ['catalog-metadata', 'catalog-metadata-test.mjs', []],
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
  ['route', 'route-test.mjs', []],
  ['combo-advance', 'combo-advance-test.mjs', []],
  ['account-channel-routing', 'account-channel-routing-test.mjs', []],
  ['prompt-saver', 'prompt-saver-test.mjs', []],
  ['anthropic', 'anthropic-test.mjs', []],
  ['aggregate', 'aggregate-test.mjs', []],
  ['aggregate-wiring', 'aggregate-wiring-test.mjs', []],
  ['model-test', 'model-test-test.mjs', []],
  ['model-test-probe-race', 'model-test-probe-race-test.mjs', []],
  ['model-test-finish-integration', 'model-test-finish-integration-test.mjs', []],
  ['bench-integration', 'bench-integration-test.mjs', []],
  ['plugin-bench-ui', 'plugin-bench-ui-test.mjs', []],
  ['gateway-source', 'gateway-source-test.mjs', []],
  ['gateway-disconnect', 'gateway-disconnect-test.mjs', []],
  // The relay forwarded `chunk.toString('utf8')`, so a multi-byte character
  // split across two chunks became U+FFFD — every CJK/emoji reply on the
  // self-hosted gateway was corrupted. The body is now relayed as raw bytes and
  // only the usage scanner decodes it, incrementally.
  ['gateway-utf8', 'gateway-utf8-test.mjs', []],
  // MiniMax was the only refreshable channel whose adapter neither named the
  // account to renew nor recovered from a 401, so "自动续期" silently did the
  // wrong thing (or nothing) while every other channel recovered in-turn.
  ['minimax-refresh', 'minimax-refresh-test.mjs', []],
  // Qoder and Qoder CN could not serve a single turn: the adapter's `resolveUid`
  // hook (userinfo → uid → write back) was never supplied by the host, so any
  // credential without a `uid` from the device-code poll threw MISSING_CREDENTIAL.
  ['qoder-uid', 'qoder-uid-test.mjs', []],
  // The gateway dashboard polled on a bare setInterval forever, showed nothing
  // while loading, and printed "生成于 Invalid Date" when the server omitted the
  // timestamp. Now: loading state, capped backoff, a stop that names the next
  // action, and an honest fallback.
  ['dashboard-ux', 'dashboard-ux-test.mjs', []],
  // `X-Forwarded-For` is append-only; keying the per-IP limiter and the
  // analytics rows on its leftmost entry made the bucket caller-chosen.
  ['gateway-forwarded-ip', 'gateway-forwarded-ip-test.mjs', []],
  // #895: the Qoder WASM glue must not free its input strings (the exports take
  // them by ownership), and the generated standalone bundle must still carry
  // that fix — a stale artifact is how the regression reached users twice.
  ['qoder-wasm-ownership', 'qoder-wasm-ownership-test.mjs', []],
  // #910 (B): qoder / qodercn / trae were never wired into the channel egress
  // layer, so the plugin's proxy outlet was bypassed on machines that need one.
  ['channel-fetcher-wiring', 'channel-fetcher-wiring-test.mjs', []],
  ['standalone-nav', 'standalone-nav-test.mjs', []],
].filter(([name]) => (mode === 'contributor' ? !['manifest', 'release'].includes(name)
  : mode === 'release' ? releaseSuites.has(name) : true)
  && (only === null || name.startsWith(only)))

if (only !== null && suites.length === 0) {
  console.error(`--only "${only}" selected no suite`)
  process.exit(1)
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
const SUITE_TIMEOUT_MS = 120_000

/**
 * Run a suite while forwarding its output as it arrives. Keeping the output
 * live is important here: a timeout kills the child before a buffered pipe can
 * be read, which used to erase the last check printed by recovery-test.mjs.
 */
function runSuite(script, args) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(scriptsDir, script), ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      // Offline suites mock Node fetch. The Bun protocol has its own loopback
      // tests; never let an existing mock accidentally send a live request.
      env: { ...process.env, OUR_FREE_MODEL_FREE_TRANSPORT: 'node' },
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
      process[stream].write(text)
    }
    child.stdout.on('data', chunk => forward('stdout', chunk))
    child.stderr.on('data', chunk => forward('stderr', chunk))
    const deadline = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return
      timedOut = true
      child.kill()
      forceKillTimer = setTimeout(() => child.kill('SIGKILL'), 500)
    }, SUITE_TIMEOUT_MS)
    child.once('error', error => {
      spawnError = error
    })
    child.once('close', (status, signal) => {
      clearTimeout(deadline)
      if (forceKillTimer !== undefined) clearTimeout(forceKillTimer)
      resolve({ error: spawnError, signal, status, stdout, stderr, ms: Date.now() - started, timedOut })
    })
  })
}

const results = []
console.log(`test mode: ${mode}${mode === 'contributor' ? ' — code checks only; release readiness is checked separately' : ''}`)
for (const [name, script, args] of suites) {
  const run = await runSuite(script, args)
  const output = `${run.stdout}${run.stderr}`.trimEnd().split('\n')
  const hung = run.timedOut || run.error !== null || run.signal !== null
  const ok = !hung && run.status === 0
  results.push({ name, ok, ms: run.ms, output })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name.padEnd(14)} ${String(run.ms).padStart(5)} ms`)
  if (!ok) {
    if (run.timedOut) console.log(`       killed at the ${SUITE_TIMEOUT_MS / 1000}s deadline — the live output above is the last diagnostic from the suite`)
    else if (hung) console.log(`       never finished (${run.error?.message ?? `signal ${run.signal}`})`)
    const detail = output.filter(line => /^(FAIL|✗|Error|error:)/.test(line.trim())).slice(0, 6)
    for (const line of (detail.length > 0 ? detail : output.slice(-12))) console.log(`       ${line}`)
  }
}

const failed = results.filter(result => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} suites passed${failed.length > 0 ? ` — ${failed.map(f => f.name).join(', ')} failed` : ''}`)
process.exitCode = failed.length === 0 ? 0 : 1
