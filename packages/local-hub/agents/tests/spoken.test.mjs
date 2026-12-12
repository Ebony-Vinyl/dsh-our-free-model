import test from 'node:test'
import assert from 'node:assert/strict'
import { spokenLine, parseFinalEvent, createSpokenHandler } from '../spoken.mjs'

test('safe short sentence extraction excludes code, secrets, paths, links and reasoning', () => {
  assert.equal(spokenLine('<think>private plan</think>已经修复了配置问题。详细内容见下方。'), '已经修复了配置问题。')
  assert.equal(spokenLine('```js\nprivate code\n```\nThe configuration is ready.'), 'The configuration is ready.')
  assert.equal(spokenLine('Token: fixture-value-12345.\nThe configuration is ready.'), 'The configuration is ready.')
  for (const text of ['```only code', '{"answer":"secret"}', 'The endpoint is https://example.invalid/private?x=1.', 'Your path is D:\\private\\config.', 'Password: abcdef1234.', 'Key sk-1234567890abcdefghijklmnopqr.']) assert.equal(spokenLine(text), null)
  assert.equal(parseFinalEvent('claude', { hook_event_name: 'Stop', transcript_path: '/do-not-read' }).text, undefined)
})

test('final events dedupe by turn, cancel earlier speech, and gateway down is silent', async () => {
  const calls = [], stops = []
  const handler = createSpokenHandler({ voice: { speak: async input => { calls.push(input); return { utteranceId: 'one' } }, stop: async input => { stops.push(input) } } }, { instanceId: 'test', summaryConsent: true })
  const event = { hook_event_name: 'Stop', session_id: 'session', turn_id: 'turn-1', last_assistant_message: 'The test result is ready.' }
  assert.equal((await handler.handle('claude', event)).state, 'queued')
  assert.equal((await handler.handle('claude', { ...event, last_assistant_message: 'Different words for same turn.' })).reason, 'DUPLICATE')
  const previous = calls[0].signal
  await handler.handle('claude', { ...event, turn_id: 'turn-2' })
  assert.equal(previous.aborted, true); assert.ok(stops.length)
  assert.equal((await handler.handle('claude', { hook_event_name: 'UserPromptSubmit', session_id: 'session' })).state, 'cancelled')
  await handler.close()
  const down = createSpokenHandler({}, { instanceId: 'down', summaryConsent: true })
  assert.equal((await down.handle('claude', event)).reason, 'NOT_READY')
  assert.equal((await createSpokenHandler({}, { instanceId: 'muted' }).handle('claude', event)).reason, 'SUMMARY_DISABLED')
})
