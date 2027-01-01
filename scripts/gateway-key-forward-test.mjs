/**
 * Scoped gateway keys at the HTTP boundary: operation scopes, model
 * allowlists, revocation, encoded model ids, and the unchanged full-access
 * key and LAN relay. The completion lane, embeddings and audio adapters are
 * fixtures, so this needs no network, provider or credential.
 */
import assert from 'node:assert/strict'
import { startForwardServer, startLanRelay } from '../src/forward.js'
import {
  GATEWAY_KEY_SCOPES,
  authenticateGatewayKey,
  createGatewayKey,
  revokeGatewayKey,
} from '../src/gateway-keys.js'

const catalog = [
  { id: 'vendor/model-a', created: 1, owned_by: 'ofm' },
  { id: 'vendor/model-b', created: 2, owned_by: 'ofm' },
]
const rootKey = 'root-test-key'
const lanKey = 'lan-test-key'

// `records` is the live store: every key is issued from it and revocations
// rewrite it, so the authenticate hook observes revocations exactly as the
// production entry point will.
let records = []
const issue = input => {
  const issued = createGatewayKey(records, input)
  records = issued.records
  return issued
}
const scoped = issue({ label: 'read and chat', scopes: ['models:read', 'chat:write'], models: ['vendor/model-a'] })
const encoded = issue({ label: 'encoded model', scopes: ['models:read', 'chat:write'], models: ['vendor%2Fmodel-b'] })
const responsesOnly = issue({ label: 'responses only', scopes: ['responses:write'] })
const responsesRestricted = issue({ label: 'responses model', scopes: ['responses:write'], models: ['vendor/model-b'] })
const messagesOnly = issue({ label: 'messages only', scopes: ['messages:write'], models: ['vendor/model-a'] })
const openKey = issue({ label: 'all scopes', scopes: [...GATEWAY_KEY_SCOPES] })

let completions = 0
let embeddingsCalls = 0
let audioCalls = 0

const server = await startForwardServer({
  config: () => ({ host: '127.0.0.1', port: 0, enabled: true, key: rootKey }),
  authenticate: key => authenticateGatewayKey(records, key),
  modelRows: () => catalog,
  complete: async request => {
    completions += 1
    return { text: String(request.model ?? ''), toolCalls: [], usage: { inputTokens: 2, outputTokens: 2 } }
  },
  embeddings: async body => {
    embeddingsCalls += 1
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      text: JSON.stringify({
        object: 'list',
        data: [{ object: 'embedding', index: 0, embedding: [0.5] }],
        model: body.model,
        usage: { prompt_tokens: 1, total_tokens: 1 },
      }),
    }
  },
  media: {
    audio: {
      speech: async () => {
        audioCalls += 1
        return { mediaType: 'audio/wav', bytes: Buffer.alloc(16) }
      },
      transcriptions: async () => {
        audioCalls += 1
        return { text: 'transcribed' }
      },
    },
  },
})
const root = `http://127.0.0.1:${server.port}`
const call = (path, key, body, method = 'POST', headers = {}) => fetch(root + path, {
  method,
  headers: {
    ...(key === undefined ? {} : { authorization: `Bearer ${key}` }),
    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    ...headers,
  },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})
const chatTurn = model => ({ model, messages: [{ role: 'user', content: 'hello' }] })

let relay
try {
  // Discovery: a scoped key sees its allowlist; the full-access key sees all.
  const scopedList = await call('/v1/models', scoped.key, undefined, 'GET')
  assert.equal(scopedList.status, 200)
  assert.deepEqual((await scopedList.json()).data.map(row => row.id), ['vendor/model-a'])

  const encodedList = await call('/v1/models', encoded.key, undefined, 'GET')
  assert.equal(encodedList.status, 200)
  assert.deepEqual((await encodedList.json()).data.map(row => row.id), ['vendor/model-b'],
    'a vendor%2Fmodel allowlist filters against the decoded catalog row')

  const rootList = await call('/v1/models', rootKey, undefined, 'GET')
  assert.equal(rootList.status, 200)
  assert.equal((await rootList.json()).data.length, catalog.length)

  assert.equal((await call('/v1/models', undefined, undefined, 'GET')).status, 401, 'no credential is not a key')
  assert.equal((await call('/v1/models', 'ofm_sk_not-a-real-key', undefined, 'GET')).status, 401)
  assert.equal((await call('/v1/models', messagesOnly.key, undefined, 'GET')).status, 403, 'models:read is its own scope')

  // Chat: scope and allowlist both gate dispatch.
  let before = completions
  const chat = await call('/v1/chat/completions', scoped.key, chatTurn('vendor/model-a'))
  assert.equal(chat.status, 200)
  assert.equal((await chat.json()).choices[0].message.content, 'vendor/model-a')
  assert.equal(completions, before + 1)

  before = completions
  const chatBlocked = await call('/v1/chat/completions', scoped.key, chatTurn('vendor/model-b'))
  assert.equal(chatBlocked.status, 403)
  assert.equal(completions, before, 'a model outside the allowlist must never dispatch')

  before = completions
  const encodedChat = await call('/v1/chat/completions', encoded.key, chatTurn('vendor/model-b'))
  assert.equal(encodedChat.status, 200, 'a vendor%2Fmodel allowlist authorizes vendor/model requests')
  assert.equal(completions, before + 1)

  before = completions
  const encodedRequest = await call('/v1/chat/completions', scoped.key, chatTurn('vendor%2Fmodel-a'))
  assert.equal(encodedRequest.status, 200, 'an encoded request model matches the decoded allowlist')
  assert.equal(completions, before + 1)

  // Responses and Messages keep their own scopes.
  before = completions
  const deniedResponses = await call('/v1/responses', scoped.key, { model: 'vendor/model-a', input: 'hello' })
  assert.equal(deniedResponses.status, 403, 'chat:write does not grant responses:write')
  assert.equal(completions, before)

  before = completions
  const allowedResponses = await call('/v1/responses', responsesOnly.key, { model: 'vendor/model-b', input: 'hello' })
  assert.equal(allowedResponses.status, 200)
  assert.equal(completions, before + 1)

  before = completions
  const allowedMessages = await call('/v1/messages', messagesOnly.key, {
    model: 'vendor/model-a', max_tokens: 64, messages: [{ role: 'user', content: 'hello' }],
  })
  assert.equal(allowedMessages.status, 200)
  assert.equal(completions, before + 1)

  before = completions
  const blockedMessages = await call('/v1/messages', messagesOnly.key, {
    model: 'vendor/model-b', max_tokens: 64, messages: [{ role: 'user', content: 'hello' }],
  })
  assert.equal(blockedMessages.status, 403)
  assert.equal(completions, before, 'a messages allowlist miss must never dispatch')

  before = completions
  const scopedMessages = await call('/v1/messages', scoped.key, {
    model: 'vendor/model-a', max_tokens: 64, messages: [{ role: 'user', content: 'hello' }],
  })
  assert.equal(scopedMessages.status, 403, 'messages needs messages:write, not chat:write')
  assert.equal(completions, before)

  const counted = await call('/v1/messages/count_tokens', messagesOnly.key, {
    model: 'vendor/model-a', messages: [{ role: 'user', content: 'hello' }],
  })
  assert.equal(counted.status, 200)
  assert.equal(typeof (await counted.json()).input_tokens, 'number')
  assert.equal((await call('/v1/messages/count_tokens', scoped.key, { model: 'vendor/model-a', messages: [] })).status, 403)
  assert.equal((await call('/v1/messages/count_tokens', messagesOnly.key, { messages: [] })).status, 403,
    'a model-restricted key cannot count tokens without naming a permitted model')
  assert.equal((await call('/v1/messages/count_tokens', messagesOnly.key, { model: 'vendor/model-b', messages: [] })).status, 403)
  assert.equal((await call('/v1/messages/count_tokens', openKey.key, { messages: [] })).status, 200,
    'a key without a model allowlist may omit the model')

  // The Responses input counter follows the same allowlist.
  assert.equal((await call('/v1/responses/input_tokens', responsesRestricted.key, { model: 'vendor/model-b', input: 'hello' })).status, 200)
  assert.equal((await call('/v1/responses/input_tokens', responsesRestricted.key, { input: 'hello' })).status, 403,
    'an omitted model must not bypass a restricted key on input_tokens')
  assert.equal((await call('/v1/responses/input_tokens', responsesRestricted.key, { model: 'vendor/model-a', input: 'hello' })).status, 403)
  assert.equal((await call('/v1/responses/input_tokens', openKey.key, { input: 'hello' })).status, 200)

  // Embeddings are inference writes on the same scope as chat.
  before = embeddingsCalls
  const embedded = await call('/v1/embeddings', openKey.key, { model: 'vendor/model-b', input: 'hello' })
  assert.equal(embedded.status, 200)
  assert.equal(embeddingsCalls, before + 1)
  assert.equal((await call('/v1/embeddings', scoped.key, { model: 'vendor/model-b', input: 'hello' })).status, 403,
    'an embeddings model outside the allowlist is refused')
  assert.equal(embeddingsCalls, before + 1, 'a refused embedding must never reach the adapter')
  assert.equal((await call('/v1/embeddings', messagesOnly.key, { model: 'vendor/model-a', input: 'hello' })).status, 403)

  // Gemini: discovery reads the catalog, generation spends chat:write, and a
  // key may present its credential in the Google header or the query.
  const geminiList = await call('/v1beta/models', undefined, undefined, 'GET', { 'x-goog-api-key': openKey.key })
  assert.equal(geminiList.status, 200)
  assert.deepEqual((await geminiList.json()).models.map(row => row.name), ['models/vendor/model-a', 'models/vendor/model-b'])

  const scopedGeminiList = await fetch(`${root}/v1beta/models?key=${encodeURIComponent(scoped.key)}`)
  assert.equal(scopedGeminiList.status, 200)
  assert.deepEqual((await scopedGeminiList.json()).models.map(row => row.name), ['models/vendor/model-a'])
  assert.equal((await call('/v1beta/models', undefined, undefined, 'GET', { 'x-goog-api-key': messagesOnly.key })).status, 403)

  const geminiGet = await call(`/v1beta/models/${encodeURIComponent('vendor/model-b')}`, openKey.key, undefined, 'GET')
  assert.equal(geminiGet.status, 200)
  assert.equal((await geminiGet.json()).name, 'models/vendor/model-b')
  assert.equal((await call(`/v1beta/models/${encodeURIComponent('vendor/model-b')}`, scoped.key, undefined, 'GET')).status, 403)
  assert.equal((await call(`/v1beta/models/${encodeURIComponent('vendor/model-b')}:generateContent`, scoped.key, {
    contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
  })).status, 403, 'Gemini generation checks the same model allowlist')

  before = completions
  const gemini = await call(`/v1beta/models/${encodeURIComponent('vendor/model-b')}:generateContent`, openKey.key, {
    contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
  })
  assert.equal(gemini.status, 200)
  assert.equal((await gemini.json()).candidates[0].content.parts[0].text, 'vendor/model-b')
  assert.equal(completions, before + 1)

  // Audio spends chat:write; a key that restricts models cannot bypass that
  // allowlist through a body this layer does not parse.
  before = audioCalls
  const speech = await call('/v1/audio/speech', openKey.key, { model: 'tts-1', input: 'hello' })
  assert.equal(speech.status, 200)
  assert.equal(speech.headers.get('content-type'), 'audio/wav')
  assert.equal(audioCalls, before + 1)
  assert.equal((await call('/v1/audio/speech', scoped.key, { model: 'tts-1', input: 'hello' })).status, 403,
    'a model-restricted key is refused on audio rather than bypassing its allowlist')
  assert.equal(audioCalls, before + 1)
  assert.equal((await call('/v1/audio/speech', messagesOnly.key, { model: 'tts-1', input: 'hello' })).status, 403)

  // Revocation removes the key from the store; it is a 401, not a 403.
  records = revokeGatewayKey(records, encoded.metadata.id)
  assert.equal(authenticateGatewayKey(records, encoded.key), null)
  assert.equal((await call('/v1/models', encoded.key, undefined, 'GET')).status, 401)
  assert.equal((await call('/v1/chat/completions', encoded.key, chatTurn('vendor/model-b'))).status, 401)

  // The full-access key keeps every route and model.
  before = completions
  const rootChat = await call('/v1/chat/completions', rootKey, chatTurn('vendor/model-b'))
  assert.equal(rootChat.status, 200)
  assert.equal(completions, before + 1)
  assert.equal((await call('/v1/responses', rootKey, { model: 'vendor/model-b', input: 'hello' })).status, 200)

  // The LAN relay keeps its own key and never accepts a scoped gateway key.
  relay = await startLanRelay({
    config: () => ({ enabled: true, host: '127.0.0.1', port: 0, lanKey, localKey: rootKey, targetPort: server.port }),
  })
  const relayBase = `http://127.0.0.1:${relay.port}`
  const relayed = await fetch(`${relayBase}/v1/models`, { headers: { authorization: `Bearer ${lanKey}` } })
  assert.equal(relayed.status, 200)
  assert.equal((await relayed.json()).data.length, catalog.length)
  assert.equal((await fetch(`${relayBase}/v1/models`, { headers: { authorization: `Bearer ${scoped.key}` } })).status, 401)
  assert.equal((await call('/v1/models', lanKey, undefined, 'GET')).status, 401, 'the LAN key is not a local gateway key')

  assert.deepEqual(GATEWAY_KEY_SCOPES, ['models:read', 'chat:write', 'responses:write', 'messages:write'])
} finally {
  await relay?.close()
  await server.close()
}

// A product entry may replace the default policy through the authorize hook.
const policyKey = 'policy-key'
let policyCompletions = 0
const policyServer = await startForwardServer({
  config: () => ({ host: '127.0.0.1', port: 0, enabled: true, key: rootKey }),
  authenticate: key => key === policyKey ? { scopes: ['chat:write'] } : null,
  authorize: ({ scope, model }) => scope === 'chat:write' && (model === undefined || model === 'vendor/model-b'),
  modelRows: () => catalog,
  complete: async () => {
    policyCompletions += 1
    return { text: 'policy', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } }
  },
})
try {
  const policyRoot = `http://127.0.0.1:${policyServer.port}`
  const policyCall = model => fetch(`${policyRoot}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${policyKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(chatTurn(model)),
  })
  assert.equal((await policyCall('vendor/model-a')).status, 403)
  assert.equal(policyCompletions, 0)
  assert.equal((await policyCall('vendor/model-b')).status, 200)
  assert.equal(policyCompletions, 1)
} finally {
  await policyServer.close()
}

process.stdout.write('gateway-key-forward: scopes, model allowlists, encoded ids, revocation, master and LAN keys passed\n')
