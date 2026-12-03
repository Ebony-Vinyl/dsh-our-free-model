/**
 * MiniMax Code's token renewal has to actually reach the credential in use.
 *
 * Two independent defects made "自动续期" a no-op, both fixed together:
 *
 * 1. `MinimaxAdapter.stream()` called `refresh()` with no account, so the host
 *    resolved "whichever account the pool would pick right now" instead of the
 *    one backing this request. A queued rotation has already moved the pool on,
 *    so the renewal landed on B while the turn used A — "续期成功却仍然认证失败".
 * 2. A 401/403 from the inference endpoint threw straight through. Every other
 *    adapter renews once and retries; MiniMax waited for the 30-minute timer,
 *    so a token revoked early meant every turn failed until then.
 *
 * Both are asserted here against a fake inference endpoint: the renewal must
 * name the account the credential belongs to, and a single 401 must be
 * recovered from without surfacing to the caller.
 *
 * The adapter is plain TypeScript with no host imports, so a load hook
 * transpiles it in place (same approach as `channel-pack-test.mjs --source`).
 *
 * Run: node scripts/minimax-refresh-test.mjs
 */
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import http from 'node:http'

const ts = (await import('typescript')).default
const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    // Sibling modules are written as `./x.js` (NodeNext style) but only `.ts`
    // exists in the source tree.
    if (context.parentURL?.startsWith(sourceRoot) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith(sourceRoot) && url.endsWith('.ts')) {
      const source = fs.readFileSync(fileURLToPath(url), 'utf8')
      return {
        format: 'module',
        source: ts.transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
          fileName: fileURLToPath(url),
        }).outputText,
        shortCircuit: true,
      }
    }
    return nextLoad(url, context)
  },
})

let failures = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n       got      ${JSON.stringify(actual)?.slice(0, 300)}\n       expected ${JSON.stringify(expected)?.slice(0, 300)}`}`)
}

const { MinimaxAdapter } = await import('../vendor/channel-pack/src/minimax-adapter.ts')
const { MINIMAX } = await import('../vendor/channel-pack/src/minimax-product.ts')

// ── a fake inference endpoint that only accepts a named token ────────────────
const SSE_OK = [
  'event: message_start',
  `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 3 } } })}`,
  '',
  'event: content_block_start',
  `data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}`,
  '',
  'event: content_block_delta',
  `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'renewed-ok' } })}`,
  '',
  'event: content_block_stop',
  `data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}`,
  '',
  'event: message_delta',
  `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } })}`,
  '',
  'event: message_stop',
  `data: ${JSON.stringify({ type: 'message_stop' })}`,
  '',
  '',
].join('\n')

const endpoint = {
  /** Tokens the endpoint still accepts; anything else is refused with 401. */
  validTokens: new Set(['mmoat-fresh']),
  /** Every Authorization header seen, in order. */
  seen: [],
  /** How many requests were refused before a token was accepted. */
  rejected: 0,
}

const server = http.createServer((req, res) => {
  req.resume()
  req.on('end', () => {
    const auth = String(req.headers.authorization ?? '')
    endpoint.seen.push(auth)
    const token = auth.replace(/^Bearer\s+/i, '')
    if (!endpoint.validTokens.has(token)) {
      endpoint.rejected += 1
      res.writeHead(401, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'token expired' } }))
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(SSE_OK)
  })
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const apiHost = `http://127.0.0.1:${server.address().port}`

const ACCOUNT = 'minimax-aaaa1111'
const expired = {
  access_token: 'mmoat-stale',
  refresh_token: 'mmort-1',
  expires_at: String(Date.now() - 60_000),
}
const fresh = {
  access_token: 'mmoat-fresh',
  refresh_token: 'mmort-2',
  expires_at: String(Date.now() + 3_600_000),
}

const refreshCalls = []
let stored = expired
const seenAccountLookups = []

const makeAdapter = () => new MinimaxAdapter({
  credentialRef: 'MINIMAX_ACCESS_TOKEN',
  resolveCredential: async () => stored,
  // The host contract: renew *this* account, then the store holds a new token.
  refresh: async (accountId, reason) => {
    refreshCalls.push({ accountId, reason })
    stored = fresh
  },
  // The pool reverse-lookup the adapter must use to name the account.
  accountIdForCredential: async (credential) => {
    seenAccountLookups.push(credential.access_token)
    return ACCOUNT
  },
  fetchRemoteModels: async () => [],
  fetchImpl: fetch,
  product: { ...MINIMAX, apiHost },
})

const runTurn = async (adapter) => {
  const chunks = []
  for await (const chunk of adapter.stream({
    model: 'MiniMax-M2.7',
    messages: [{ role: 'user', content: 'hello' }],
  })) chunks.push(chunk)
  return chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
}

try {
  console.log('=== 1. an expired token is renewed first, naming the right account ===')
  {
    const text = await runTurn(makeAdapter())
    check('the turn answered with the renewed token', text, 'renewed-ok')
    check('renewal named the account behind the credential', refreshCalls.map(call => call.accountId), [ACCOUNT])
    // The expiry was visible up front, so the stale token never left the process.
    check('the endpoint only ever saw the renewed token', endpoint.seen, ['Bearer mmoat-fresh'])
    check('the account lookup ran on the credential actually in hand', seenAccountLookups, ['mmoat-stale'])
  }

  console.log('\n=== 2. a 401 mid-flight is renewed and retried, not surfaced ===')
  {
    // The stored credential looks valid but the server revoked it — the case the
    // pre-flight expiry check cannot see.
    stored = { ...fresh, access_token: 'mmoat-revoked' }
    endpoint.seen = []
    endpoint.rejected = 0
    refreshCalls.length = 0
    const text = await runTurn(makeAdapter())
    check('the turn recovered from the 401 and answered', text, 'renewed-ok')
    check('the 401 was retried exactly once', endpoint.rejected, 1)
    check('renewal used the auth reason', refreshCalls.map(call => call.reason), ['auth'])
    check('the account named to the renewal is still the right one', refreshCalls.map(call => call.accountId), [ACCOUNT])
    check('the retry carried the renewed token', endpoint.seen.at(-1), 'Bearer mmoat-fresh')
  }

  console.log('\n=== 3. a second 401 is reported, not retried forever ===')
  {
    endpoint.validTokens = new Set(['never-matches'])
    endpoint.seen = []
    refreshCalls.length = 0
    stored = { ...fresh, access_token: 'mmoat-always-bad' }
    let thrown
    try {
      await runTurn(makeAdapter())
    } catch (error) {
      thrown = error
    }
    check('the failure is reported as an auth error', thrown?.code ?? thrown?.name, 'AUTH')
    check('the turn was attempted twice: original plus one retry', endpoint.seen.length, 2)
  }
} finally {
  const closed = new Promise(resolve => server.close(resolve))
  server.closeAllConnections?.()
  await closed
}

console.log('\n=== 4. every pool-backed channel names the account it is renewing ===')
{
  // The same defect the MiniMax adapter had is latent in any adapter whose
  // `refresh()` call omits the account: the host then re-asks the pool, and with
  // a queued rotation in flight the pool has already moved on. Catch the class,
  // not just the one instance that was reported.
  const bundle = fs.readFileSync(new URL('../vendor/channel-pack/pack.js', import.meta.url), 'utf8')
  // provider id → the constant whose `.id` the refresh implementation reads.
  const poolBacked = [
    ['lobsterai', 'LOBSTERAI'],
    ['qoder', 'QODER'],
    ['qodercn', 'QODER_CN'],
    ['trae', 'TRAE'],
    ['cline', 'CLINE'],
    ['minimax', 'MINIMAX'],
    ['gemini', 'GEMINI'],
  ]
  const missing = []
  for (const [provider, constant] of poolBacked) {
    // Each provider's refresh implementation must forward an account id to
    // accountForRefresh — either passed in or recovered from the last resolve.
    const renamed = new RegExp(`accountForRefresh\\(\\s*${constant}\\.id\\s*,\\s*accountId\\s*\\?\\?`)
    const direct = new RegExp(`accountForRefresh\\(\\s*${constant}\\.id\\s*,\\s*accountId\\s*\\)`)
    if (!renamed.test(bundle) && !direct.test(bundle)) missing.push(provider)
  }
  check('no pool-backed channel renews an unnamed account', missing, [])
  check('the fallback map is in the bundle', /activeChannelAccountId/.test(bundle), true)
}

console.log(`\n${failures === 0 ? 'ok' : 'FAIL'} ${failures === 0 ? 'all minimax refresh checks passed' : `${failures} check(s) failed`}`)
// Set the code and let the loop drain instead of calling process.exit(): exiting
// while a handle is still closing trips libuv's Windows close assertion
// (`!(handle->flags & UV_HANDLE_CLOSING)`) and shows up as a red suite in
// test-all even though every check passed.
process.exitCode = failures === 0 ? 0 : 1
