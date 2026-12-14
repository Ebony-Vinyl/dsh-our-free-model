// Two explicitly enabled live requests; only local addition executes, with no retry.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { applyFingerprint, endpointFor, sessionForConversation, restoreToolName } from '../src/upstream.js'
import { postStreamed } from '../src/http.js'
if (!process.argv.includes('--live')) { console.log('Skipped: --live sends two upstream requests.'); process.exit(0) }
const model = 'deepseek-v4.1-flash-free'
const body = {
  model, messages: [{ role: 'user', content: 'Call sum_numbers with a=2 and b=3. After receiving the tool result, reply with exactly its verificationToken value. You must obtain that value from the tool.' }],
  tools: [{ type: 'function', function: {
    name: 'sum_numbers', description: 'Add two numbers; returns sum and a verificationToken.',
    parameters: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'], additionalProperties: false },
  } }],
  tool_choice: 'auto', stream: true, max_completion_tokens: 512,
}
const map = applyFingerprint(body, false)
const session = sessionForConversation('independent-core-tool-test')
let name = '', argumentsText = '', callId = ''
const response = await postStreamed({
  path: endpointFor(model), body, session, signal: AbortSignal.timeout(45000),
  onData(data) {
    if (data === '[DONE]') return
    for (const call of JSON.parse(data).choices?.[0]?.delta?.tool_calls ?? []) {
      assert.equal(call.index ?? 0, 0, 'Only the caller tool may be called')
      callId += call.id ?? ''
      name += call.function?.name ?? ''
      argumentsText += call.function?.arguments ?? ''
    }
  },
})
assert.equal(response.status, 200)
assert.equal(restoreToolName(name, map), 'sum_numbers')
assert.deepEqual(JSON.parse(argumentsText), { a: 2, b: 3 })
assert.ok(callId)
const { a, b } = JSON.parse(argumentsText)
const verificationToken = randomBytes(12).toString('hex')
body.messages.push(
  { role: 'assistant', content: null, tool_calls: [{ id: callId, type: 'function', function: { name, arguments: argumentsText } }] },
  { role: 'tool', tool_call_id: callId, content: JSON.stringify({ sum: a + b, verificationToken }) },
)
let text = '', extraCalls = 0
const continued = await postStreamed({
  path: endpointFor(model), body, session, signal: AbortSignal.timeout(45000),
  onData(data) {
    if (data === '[DONE]') return
    const delta = JSON.parse(data).choices?.[0]?.delta ?? {}
    text += delta.content ?? ''
    extraCalls += delta.tool_calls?.length ?? 0
  },
})
assert.equal(continued.status, 200)
assert.equal(extraCalls, 0)
assert.equal(text.trim(), verificationToken, 'The answer must use the actual tool result')
console.log(JSON.stringify({ status: response.status, continuationStatus: continued.status, restored: restoreToolName(name, map), autoSelection: true, toolResultVerified: true }))
