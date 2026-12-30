/**
 * Regression: a long transcript must stay under the size TRAE refuses.
 *
 * TRAE answers `403 {"code":4011,"message":"access_rejected [U002]"}` once the
 * agent-v3 prompt grows past roughly 120 KB. Measured on 2026-12-30:
 *
 *   prompt 116,785 B -> 200 OK
 *   prompt 127,372 B -> 403 access_rejected [U002]
 *
 * The refusal wording is identical to a real permission denial, so a budget
 * above that boundary turns an ordinary long session into what looks like a
 * banned account: re-login, token refresh and account rotation all fail to
 * clear it.
 *
 * The limit is on the prompt, not on the request body. A 55-byte prompt with a
 * 967 KB body (tools padded) still returns 200.
 *
 * Run: node scripts/trae-agent-v3-body-limit-test.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const source = readFileSync(
  fileURLToPath(new URL('../vendor/channel-pack/src/trae-agent-v3.ts', import.meta.url)),
  'utf8',
)

// The boundary the service refuses above, measured rather than documented.
// The old comment recorded ~500.8 KB, which no longer holds.
const REFUSED_AT = 127_372

/**
 * The budget itself, read out of the source. Asserting on the constant rather
 * than on a transpiled import keeps this test honest when the module grows
 * dependencies the test harness cannot mount.
 */
const limitMatch = /export const TRAE_AGENT_V3_PROMPT_MAX_BYTES\s*=\s*([\d_]+)\s*\*\s*([\d_]+)/.exec(source)
assert.ok(limitMatch, 'TRAE_AGENT_V3_PROMPT_MAX_BYTES must stay a readable multiple')
const budget = Number(limitMatch[1].replace(/_/g, '')) * Number(limitMatch[2].replace(/_/g, ''))

assert.ok(
  budget < REFUSED_AT,
  `the prompt budget (${budget} B) must stay under the size TRAE refuses (${REFUSED_AT} B)`,
)
// Headroom for sessions whose transcript carries multi-byte text and JSON
// escaping that the byte budget alone does not cover.
assert.ok(budget <= 110 * 1024, `the prompt budget (${budget} B) should keep real headroom under the refusal`)

// ── the transcript actually respects the budget ────────────────────────────
// The channel-pack sources import each other with a `.js` suffix, so they are
// loaded through the same hooks the other adapter tests use.
const { registerHooks } = await import('node:module')
const ts = (await import('typescript')).default
const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(sourceRoot) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith(sourceRoot) && url.endsWith('.ts')) {
      return {
        format: 'module',
        source: ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
          fileName: fileURLToPath(url),
        }).outputText,
        shortCircuit: true,
      }
    }
    return nextLoad(url, context)
  },
})

const { buildAgentV3Body, fitAgentV3Transcript } = await import(
  '../vendor/channel-pack/src/trae-agent-v3.ts'
)

const identity = {
  userId: '7300000000000000001', deviceId: '730000000000000',
  machineId: 'a'.repeat(64), accessToken: 'fixture-token',
}
const options = {
  conversationId: 'a'.repeat(24),
  identity,
  toolSpecs: { servers: [], names: {}, available: [], known: [] },
}

// A transcript the size of a long session: many messages, mixed ASCII and CJK
// so the byte counts behave like real text.
const messages = []
for (let i = 0; i < 400; i += 1) {
  const text = i % 2 === 0
    ? `Assistant turn ${i}: ${'the quick brown fox jumps over the lazy dog. '.repeat(12)}`
    : `用户第 ${i} 轮：这是一段用于验证字节预算的中文内容，重复若干次以撑大转录。`.repeat(8)
  messages.push({ role: 'user', content: text })
  messages.push({ role: 'assistant', content: `reply ${i}: ${'x'.repeat(400)}` })
}

const body = buildAgentV3Body(messages, 'deepseek-v4.1-flash-1214', options)
const query = JSON.parse(body.query)
const prompt = query[0].data.content
const promptBytes = Buffer.byteLength(prompt, 'utf8')

assert.ok(promptBytes > 60 * 1024, 'the fixture must actually be a long session worth trimming')
assert.ok(
  promptBytes < REFUSED_AT,
  `a long session must be trimmed under the refusal (${promptBytes} B >= ${REFUSED_AT} B)`,
)

// The prompt is carried three times, so the same budget has to hold for each
// copy the service reads.
assert.equal(JSON.parse(body.render_context.variables).raw_input, prompt)
assert.equal(body.user_input.messages[0].text_content, prompt)
for (const [label, text] of [
  ['query', prompt],
  ['user_input', body.user_input.messages[0].text_content],
  ['render_context.variables.raw_input', JSON.parse(body.render_context.variables).raw_input],
]) {
  assert.ok(Buffer.byteLength(text, 'utf8') < REFUSED_AT, `${label} must stay under the refusal`)
}

// The omission marker is what tells the model its history was trimmed.
assert.match(prompt, /earlier message\(s\) omitted/, 'a trimmed transcript must say so')

// fitAgentV3Transcript honours the budget directly.
const parts = messages.map(m => String(m.content))
const fitted = fitAgentV3Transcript(parts, budget)
assert.ok(Buffer.byteLength(fitted, 'utf8') <= budget, 'fitAgentV3Transcript respects the budget')

console.log('trae-agent-v3-body-limit-test: all checks passed')
