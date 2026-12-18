/**
 * EAC co-paid lane gateway — Cloudflare Worker (single file, no dependencies).
 *
 * Sits in front of the upstream relay. The plugin ships no relay credential:
 * its sealed store carries THIS gateway's URL plus a shared signing secret,
 * and every request arrives signed —
 *
 *     x-ofm-timestamp:  <unix ms>
 *     x-ofm-signature:  hex(HMAC-SHA256(secret, ts \n METHOD \n path \n sha256(body)))
 *
 * — which this Worker verifies (replay window, constant-time compare, any of
 * the accepted secrets) before forwarding with the real credential, which lives
 * only here, in the Worker's environment. A seal extracted from the plugin is
 * therefore an indirect entry that revoking SIGNING_SECRETS kills instantly,
 * not the relay key.
 *
 * Environment:
 *   UPSTREAM_URL        secret. The relay base, e.g. https://relay.example/v1
 *   UPSTREAM_API_KEY    secret. The relay credential, forwarded as Bearer.
 *   SIGNING_SECRETS     secret. Comma-separated; all are accepted, so rotation
 *                       is: append the new one → deploy → ship a plugin release
 *                       sealed with it → drop the old one → deploy.
 *   MODELS              var (optional). Comma-separated allowlist of model ids
 *                       for /chat/completions; empty accepts everything.
 *   MOUNT_PREFIX        var (optional). Serve under a sub-path of an existing
 *                       site (e.g. "/eac" so the lane sits at /eac/v1/... on a
 *                       domain the relay already uses). The signature always
 *                       covers the FULL pathname the client sent, prefix
 *                       included; the prefix is stripped only for routing and
 *                       forwarding. Empty (default) serves at the root.
 *   CLOCK_SKEW_SECONDS  var (optional). Replay window, default 600.
 *   MAX_BODY_BYTES      var (optional). Request body cap, default 8 MiB.
 *   RATE_LIMITER        optional ratelimit binding; when present, per-IP.
 *
 * Responses never mention the upstream. Logs carry path/status/duration only.
 *
 * Deploy: see worker/README.md (dashboard paste or `wrangler deploy`).
 */

const JSON_ERROR = (status, message) =>
  new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })

const PASS_HEADERS = ['content-type', 'retry-after']

/** The relay must be https — except the fixed internal service or a loopback relay, which is how the suite
 * (and a self-hosted dev rig) drives this same handler without TLS — and its
 * base must carry the /v1 the route suffixes hang off. A base without /v1
 * would forward /models to the relay's front page and answer HTML for the
 * lane, so it is refused at configure time instead. */
function relayUrl(raw) {
  const cleaned = String(raw ?? '').replace(/\/+$/, '')
  if (!/\/v1$/.test(cleaned)) return null
  const url = new URL(cleaned)
  if (url.username || url.password || url.search || url.hash) return null
  if (url.protocol === 'https:' || url.origin === 'http://new-api:3000') return url
  if (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname)) return url
  return null
}

function bytesToHex(buffer) {
  const view = new Uint8Array(buffer)
  let out = ''
  for (const byte of view) out += byte.toString(16).padStart(2, '0')
  return out
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

const encoder = new TextEncoder()

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(message))
  return bytesToHex(mac)
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', typeof text === 'string' ? encoder.encode(text) : text)
  return bytesToHex(digest)
}

/** The routes the lane actually speaks; everything else is a 404, not a relay. */
const ROUTES = {
  'GET /v1/models': { upstream: '/models', body: false },
  'POST /v1/chat/completions': { upstream: '/chat/completions', body: true },
}

// These paths describe our wire protocol only. The deployment owns the
// allowlist, the external model identifiers and the enabled operations.
const modelRoutes = {
  'GET /v1/eac/models': 'models',
  'POST /v1/eac/chat/completions': 'chat',
  'POST /v1/eac/embeddings': 'embeddings',
  'POST /v1/eac/audio/speech': 'speech',
  'GET /v1/eac/audio/voices': 'voices',
  'POST /v1/eac/audio/transcriptions': 'transcription',
  'HEAD /v1/eac/audio/transcriptions': 'transcription',
  'POST /v1/eac/structured/predictions': 'structured',
}

// Only the deployment's existing relay receives the key. Capability
// switches never supply URLs. The internal HTTP hop is limited to Docker DNS.
const relayPaths = Object.freeze({
  chat: '/chat/completions', embeddings: '/embeddings', speech: '/audio/speech',
  voices: '/audio/voices', transcription: '/audio/transcriptions', structured: '/structured/predictions',
})

// Project complete OpenAI SSE frames only. Never echo upstream diagnostics,
// model IDs or non-protocol lines. A truncated response is not a successful EOF.
function publicChat(body, alias) {
  let pending = '', done = false
  return body.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream({
    transform(chunk, controller) {
      const lines = (pending + chunk).split('\n')
      pending = lines.pop()
      if (pending.length > 2 ** 22) throw new Error('invalid EAC stream')
      for (const line of lines) {
        if (done || !line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (!data) continue
        if (data === '[DONE]') {
          done = true
          controller.enqueue('data: [DONE]\n\n')
          continue
        }
        const frame = JSON.parse(data)
        if (frame.error || !Array.isArray(frame.choices)) throw new Error('invalid EAC frame')
        const { id, object, created, choices, usage } = frame
        controller.enqueue('data: ' + JSON.stringify({ id, object, created, choices, usage, model: alias }) + '\n\n')
      }
    },
    flush() { if (!done) throw new Error('incomplete EAC stream') },
  })).pipeThrough(new TextEncoderStream())
}

async function forwardModel(action, request, bytes, env, ctx) {
  const unavailable = () => JSON_ERROR(503, 'EAC 模型服务升级中，暂时不可用')
  if (ctx?.verifiedEac !== true) return JSON_ERROR(403, 'EAC authorization required')
  let routes
  try { routes = JSON.parse(env.EAC_UPSTREAM_ROUTES) } catch { return unavailable() }
  if (!routes?.models || Array.isArray(routes.models) || typeof routes.models !== 'object'
    || !String(env.UPSTREAM_API_KEY ?? '').trim()) return unavailable()
  const allowed = Object.entries(routes.models).filter(([id, row]) =>
    /^[a-z0-9][a-z0-9._:/-]{0,199}$/i.test(id) && typeof row?.model === 'string' && row.model
    && ['embedding', 'vision', 'safety', 'chat'].includes(row.kind)
    && routes[row.kind === 'embedding' ? 'embeddings' : 'chat'] === true)
  if (action === 'models') {
    return Response.json({ data: allowed.map(([id, row]) => ({ id, kind: row.kind })) },
      { headers: { 'cache-control': 'no-store' } })
  }
  const base = relayUrl(env.UPSTREAM_URL)
  if (!base || routes[action] !== true) return unavailable()
  const target = base.href.replace(/\/+$/, '') + relayPaths[action]
  const headers = new Headers({ accept: 'application/json', authorization: 'Bearer ' + env.UPSTREAM_API_KEY })
  let payload, alias
  let stream = false
  if (request.method === 'POST') {
    const type = request.headers.get('content-type') ?? ''
    if (action === 'speech' || action === 'transcription') {
      if (!/^multipart\/form-data;\s*boundary=[\w.-]{1,100}$/i.test(type)) return JSON_ERROR(415, 'multipart body required')
      headers.set('content-type', type)
      if (action === 'speech') headers.set('accept', 'audio/wav')
      payload = bytes
    } else {
      if (!/^application\/json(?:;|$)/i.test(type)) return JSON_ERROR(415, 'JSON body required')
      let input
      try { input = JSON.parse(new TextDecoder().decode(bytes)) } catch { return JSON_ERROR(400, 'invalid JSON') }
      if (typeof input?.model !== 'string') return JSON_ERROR(400, 'model required')
      if (action === 'structured') {
        if (!Array.isArray(routes.tables) || !routes.tables.includes(input.model)) return JSON_ERROR(403, 'model unavailable')
      } else {
        const model = allowed.find(([id]) => id === input.model)?.[1]
        if (!model || (model.kind === 'embedding') !== (action === 'embeddings')) return JSON_ERROR(403, 'model unavailable')
        alias = input.model
        input.model = model.model
      }
      headers.set('content-type', 'application/json')
      stream = action === 'chat' && input.stream === true
      if (action === 'chat' && !stream) return JSON_ERROR(400, 'stream required')
      if (stream) headers.set('accept', 'text/event-stream')
      payload = JSON.stringify(input)
    }
  }
  if (stream) ctx.onUpstreamPending?.()
  // Never forward client credentials or follow a provider redirect with the
  // server's credential. Keep URL, provider diagnostics and transport errors private.
  try {
    const response = await fetch(target, { method: request.method, headers, body: payload,
      redirect: 'error', signal: request.signal })
    if (!response.ok) {
      try { await response.body?.cancel() } catch {}
      const error = JSON_ERROR(response.status, 'EAC request declined')
      const retry = response.headers.get('retry-after')
      if (/^\d{1,8}$/.test(retry ?? '')) error.headers.set('retry-after', retry)
      return error
    }
    const result = new Headers({ 'cache-control': 'no-store' })
    const type = response.headers.get('content-type')
    if (stream) {
      if (!response.body || !/^text\/event-stream(?:;|$)/i.test(type ?? '')) {
        await response.body?.cancel()
        return JSON_ERROR(502, 'EAC stream unavailable')
      }
      result.set('content-type', 'text/event-stream')
      return new Response(publicChat(response.body, alias), { headers: result })
    }
    if (type) result.set('content-type', type)
    return new Response(response.body, { status: response.status, headers: result })
  } catch {
    return JSON_ERROR(request.signal.aborted ? 499 : 502, 'EAC service unavailable')
  }
}

export default {
  async fetch(request, env, ctx) {
    const started = Date.now()
    const url = new URL(request.url)
    // Mount prefix (e.g. "/eac"): the signature covers the full pathname the
    // client signed — prefix included, since that is what new URL(base +
    // '/models').pathname produced on its side — and only routing/forwarding
    // look past the prefix. An empty prefix serves at the root as before.
    const prefix = String(env.MOUNT_PREFIX ?? '').replace(/\/+$/, '')
    let routePath = url.pathname
    if (prefix !== '') {
      if (routePath === prefix) return JSON_ERROR(404, 'not found')
      if (!routePath.startsWith(prefix + '/')) return JSON_ERROR(404, 'not found')
      routePath = routePath.slice(prefix.length)
    }
    const key = `${request.method} ${routePath}`
    const action = modelRoutes[key]
    const route = action ? { body: request.method === 'POST' } : ROUTES[key]
    try {
      if (route === undefined) return JSON_ERROR(404, 'not found')

      const skew = Number.parseInt(env.CLOCK_SKEW_SECONDS ?? '600', 10) || 600
      const maxBody = Number.parseInt(env.MAX_BODY_BYTES ?? '8388608', 10) || 8388608
      // MAX_BODY_BYTES is a byte cap, and the self-hosted host enforces it on the
      // bytes it received (gateway-node.mjs sums `chunk.length`). Measuring the
      // decoded string's `.length` here measured UTF-16 code units instead, so a
      // multibyte body slipped past at up to three times the configured cap and
      // the two hosts disagreed about the same variable. Measure the bytes that
      // actually arrived — before any decoding, and before the signature work.
      const received = route.body === true ? await request.arrayBuffer() : null
      if (received !== null && received.byteLength > maxBody) return JSON_ERROR(413, 'request body too large')
      const body = received === null ? '' : action ? received : new TextDecoder().decode(received)

      const secrets = String(env.SIGNING_SECRETS ?? '').split(',').map(s => s.trim()).filter(s => s.length >= 32)
      if (secrets.length === 0) return JSON_ERROR(500, 'gateway is not configured')

      const timestamp = request.headers.get('x-ofm-timestamp') ?? ''
      const signature = request.headers.get('x-ofm-signature') ?? ''
      const ts = Number.parseInt(timestamp, 10)
      if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > skew * 1000) {
        return JSON_ERROR(401, 'request signature rejected')
      }
      const expectedMessage = `${timestamp}\n${request.method}\n${url.pathname}\n${await sha256Hex(body)}`
      let admitted = false
      for (const secret of secrets) {
        if (timingSafeEqual(signature, await hmacHex(secret, expectedMessage))) { admitted = true; break }
      }
      if (!admitted) return JSON_ERROR(401, 'request signature rejected')

      if (!action && route.body === true && String(env.MODELS ?? '').trim() !== '') {
        const allowed = String(env.MODELS).split(',').map(s => s.trim()).filter(Boolean)
        let requested = ''
        try { requested = String(JSON.parse(body).model ?? '') } catch { /* a malformed body is the caller's error downstream */ }
        if (!allowed.includes(requested)) return JSON_ERROR(403, 'model is not available on this lane')
      }

      if (env.RATE_LIMITER && typeof env.RATE_LIMITER.limit === 'function') {
        const ip = request.headers.get('cf-connecting-ip') ?? 'unknown'
        const verdict = await env.RATE_LIMITER.limit({ key: ip })
        if (verdict.success === false) return JSON_ERROR(429, 'too many requests; retry later')
      }

      if (action) return await forwardModel(action, request, received, env, ctx)
      // Validate the relay BASE (it must end in /v1 — a base without it would
      // forward /models into the relay's front page and answer HTML for the
      // lane), then append the route suffix onto the validated base. Appending
      // first and validating the result would be wrong: /v1/models never ends
      // in /v1.
      const base = relayUrl(String(env.UPSTREAM_URL ?? ''))
      if (base === null) return JSON_ERROR(500, 'gateway is not configured')
      const upstream = new URL(base.origin + base.pathname.replace(/\/+$/, '') + route.upstream)
      // A reasoning model can hold the relay's first byte for minutes, and a
      // proxy in front of this gateway (Cloudflare's ~100s origin timeout,
      // nginx's 60s default) would kill the lane before the answer starts.
      // The self-hosted host implements this hook by flushing an SSE head plus
      // keepalive comments the moment admission passes, so the response has
      // already begun while the upstream thinks; the Worker host cannot flush
      // early and leaves the hook unset. Chat turns only — listings are fast.
      if (route.body === true) ctx?.onUpstreamPending?.()
      const relayed = await fetch(upstream, {
        method: request.method,
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          'accept': request.headers.get('accept') ?? (route.body === true ? 'text/event-stream' : 'application/json'),
          'authorization': `Bearer ${env.UPSTREAM_API_KEY ?? ''}`,
          'user-agent': 'dsh-our-free-model-gateway',
        },
        body: route.body === true ? body : undefined,
        // Carry the caller's cancellation into the relay connection. Without
        // it a client that hangs up while the relay is still thinking leaves
        // the upstream request running: the relay keeps billing capacity for an
        // answer nobody will read, and on the self-hosted node host the
        // concurrency slot stays held until the process restarts (#680).
        signal: request.signal,
      })
      const headers = new Headers({ 'cache-control': 'no-store' })
      if (ctx?.verifiedEac && env.EAC_UPSTREAM_ROUTES && routePath === '/v1/models' && relayed.ok) {
        headers.set('x-ofm-model-directory', '1')
      }
      for (const name of PASS_HEADERS) {
        const value = relayed.headers.get(name)
        if (value !== null) headers.set(name, value)
      }
      console.log(JSON.stringify({ lane: 'eac', path: url.pathname, status: relayed.status, ms: Date.now() - started }))
      return new Response(relayed.body, { status: relayed.status, headers })
    } catch (error) {
      // A cancellation is the expected way out when the caller hangs up, not a
      // gateway fault: logging it as a 500 makes an operator chase a server
      // error that never happened.
      if (request.signal.aborted) return new Response(null, { status: 499 })
      console.log(JSON.stringify({ lane: 'eac', path: url.pathname, status: 500, ms: Date.now() - started, fault: 'upstream request failed' }))
      return JSON_ERROR(500, 'gateway request failed')
    }
  },
}
