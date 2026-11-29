/**
 * A relayed body must survive byte-for-byte, including across chunk splits.
 *
 * `worker/gateway-node.mjs` used to relay with `chunk.toString('utf8')` and
 * write that string, decoding every TCP chunk in isolation. A multi-byte UTF-8
 * character straddling two chunks has its halves decoded separately, so both
 * become U+FFFD — every CJK and emoji reply served by the self-hosted gateway
 * was corrupted (`中文` arrived as `���文`). The same text fed the usage scanner,
 * so the token counts were read off damaged input as well.
 *
 * Producing a real frame boundary *inside* a character needs a stall: loopback
 * plus Node coalesce any number of back-to-back writes into a single chunk,
 * which is why a naive "write one byte at a time" relay still passes against
 * the unfixed code. The relay here sends the first byte of a 3-byte CJK
 * character, waits, then sends the rest, so the gateway genuinely receives a
 * chunk that ends mid-character and a second chunk that begins with its
 * continuation bytes.
 *
 * Run: node scripts/gateway-utf8-test.mjs
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

let checks = 0
let failures = 0
const check = (name, ok, detail = '') => {
  checks++
  if (!ok) failures++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === '' ? '' : ` — ${detail}`}`)
}

process.env.OUR_FREE_MODEL_BASE ??= 'http://127.0.0.1:9'
const { createGatewayServer } = await import('../worker/gateway-node.mjs')
const { signSealedRequest } = await import('../src/eac.js')

const SIGNING = 'gateway-utf8-signing-secret-0123456789abcdef'
const MODEL = 'deepseek-ai/deepseek-v4.1-flash'
const CHAT_PATH = '/eac/v1/chat/completions'

// A 3-byte CJK character first, so byte offset 1 lands inside it.
const GREETING = '中文回复 OK 你好世界 🎉 done'
const FRAME = `data: ${JSON.stringify({
  id: 'cmpl-utf8',
  model: MODEL,
  choices: [{ delta: { content: GREETING } }],
  usage: { prompt_tokens: 11, completion_tokens: 22 },
})}\n\ndata: [DONE]\n\n`
const PLAIN = Buffer.from(FRAME, 'utf8')
// The frame opens with `data: {"id":...` — find the first non-ASCII byte and
// cut one byte into it so the split is unambiguously mid-character.
const FIRST_NON_ASCII = PLAIN.findIndex(byte => byte > 0x7f)
const CUT = FIRST_NON_ASCII + 1
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const relayServer = http.createServer((req, res) => {
  req.resume()
  req.on('end', async () => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ data: [{ id: MODEL }] }))
    }
    if (!req.url.endsWith('/chat/completions')) {
      res.writeHead(404)
      return res.end('not found')
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(PLAIN.subarray(0, CUT))
    // Without the stall Node merges both writes into one chunk and the defect
    // stays hidden; this is what makes the test meaningful.
    await sleep(80)
    res.write(PLAIN.subarray(CUT))
    res.end()
  })
})
await new Promise(resolve => relayServer.listen(0, '127.0.0.1', resolve))
const relayPort = relayServer.address().port

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-utf8-'))
const server = createGatewayServer({
  UPSTREAM_URL: `http://127.0.0.1:${relayPort}/v1`,
  UPSTREAM_API_KEY: 'sk-relay-test',
  SIGNING_SECRETS: SIGNING,
  MOUNT_PREFIX: '/eac',
  POOL_SIZE: '10',
  USER_STORE_PATH: path.join(dir, 'users.json'),
  STATS_PATH: path.join(dir, 'stats.json'),
  RATE_LIMIT_PER_MINUTE: '0',
  RATE_LIMIT_PER_DAY: '0',
  SSE_PRELUDE_SECONDS: '0',
  LOG_SALT: 'utf8-test-salt',
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}/eac`

const chatBody = JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], stream: true })
const headers = {
  'content-type': 'application/json',
  accept: 'text/event-stream',
  ...signSealedRequest(SIGNING, { method: 'POST', path: CHAT_PATH, body: chatBody }),
}

try {
  check('the split really lands inside a multi-byte character', CUT > FIRST_NON_ASCII, `cut=${CUT}, first non-ascii=${FIRST_NON_ASCII}`)

  const response = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers, body: chatBody })
  check('the turn is served', response.status === 200, `got ${response.status}`)

  const relayedBytes = Buffer.from(await response.arrayBuffer())
  check(
    'the relayed body is byte-identical to the upstream body',
    relayedBytes.equals(PLAIN),
    `${relayedBytes.length} bytes vs ${PLAIN.length}`,
  )
  const relayed = relayedBytes.toString('utf8')
  check(
    'no replacement characters were introduced',
    !relayed.includes('\uFFFD'),
    JSON.stringify(relayed.slice(0, 120)),
  )
  check(
    'the CJK text and the emoji survive intact',
    relayed.includes(GREETING),
    JSON.stringify(relayed.split('\n')[0]?.slice(0, 160)),
  )
} finally {
  const closed = new Promise(resolve => server.close(resolve))
  server.closeAllConnections?.()
  await closed
  const relayClosed = new Promise(resolve => relayServer.close(resolve))
  relayServer.closeAllConnections?.()
  await relayClosed
  fs.rmSync(dir, { recursive: true, force: true })
}

console.log(`\n${failures === 0 ? 'ok' : 'FAIL'} ${checks - failures}/${checks} checks passed`)
process.exit(failures === 0 ? 0 : 1)
