/**
 * Proves the effort ladder is the budget the plugin really sends, and that the
 * rung it records is the rung it sent.
 *
 * Reported in issue #2: on `mimo-v2.6-flash-free` thinking cannot be switched
 * off, so the balanced rung's 8192 tokens were one ceiling shared by thinking
 * and the visible answer — 82% of one day's output tokens on that model were
 * reasoning, which left about 1500 tokens of answer and ended long turns with
 * finish `length` every few minutes. The live selftest reproduced it before the
 * change: `light` (2048) truncated on a two-sentence puzzle.
 *
 * Run: node scripts/effort-test.mjs
 */
import { chatFrames, stubUpstream } from './lib/fake-kernel.mjs'

let failures = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` — got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`}`)
}

/**
 * The gateway stand-in goes up before the plugin modules are imported, because
 * `src/upstream.js` reads `OUR_FREE_MODEL_BASE` once, at import time — a static
 * import of anything downstream of it would pin the real host.
 */
const stub = await stubUpstream({ listing: ['mimo-v2.6-flash-free'], answer: () => ({ body: chatFrames('done') }) })
process.env.OUR_FREE_MODEL_BASE = stub.base
const { MIN_BUDGET, budgetFor, budgetLadder, effortPatchFor, resolveLevel } = await import('../src/effort.js')
const { buildCatalog, freeListingRows } = await import('../src/catalog.js')
const { FreeModelAdapter, ROUTE_MAIN } = await import('../src/adapter.js')

const catalog = id => buildCatalog([id])[0]
const MIMO = catalog('mimo-v2.6-flash-free')
const MUSE = catalog('muse-spark-1.3-contributor-free')
const UNION = catalog('union-alpha')
const DEFAULTS = 32768

check('the catalog still records that mimo cannot think nothing', MIMO.canDisableThinking, false)
check('muse spark can', MUSE.canDisableThinking, true)

// ── the ladder as the settings page and the picker see it ────────────────────
check('mimo rungs double the shared ceiling', budgetLadder(MIMO, undefined, DEFAULTS).map(row => row.tokens), [4096, 16384, 32768])
check('muse spark keeps the published rungs', budgetLadder(MUSE, undefined, DEFAULTS).map(row => row.tokens), [2048, 8192, 32768])
check('a model with no effort menu spends its whole window on the answer',
  budgetLadder(UNION, undefined, DEFAULTS).map(row => row.tokens), [32768, 32768, 32768])
check('the default rung is marked, so the page cannot pick a different one',
  budgetLadder(MIMO, undefined, DEFAULTS).map(row => row.isDefault), [false, true, false])

const ladder = budgetLadder(MIMO, undefined, DEFAULTS).map(row => row.tokens)
check('the ladder climbs', ladder.every((value, index) => index === 0 || value >= ladder[index - 1]), true)
check('balanced really moved', ladder[1] > 8192, true)

// ── the terms that cap it ────────────────────────────────────────────────────
check('the session ceiling wins over the rung', budgetFor('deep', MIMO, 4000, DEFAULTS), 4000)
check('the plugin default wins over the model capacity', budgetFor('deep', MIMO, undefined, 12000), 12000)
check('a rung never rises above capacity', budgetFor('balanced', MIMO, undefined, 8192), 8192)
check('and never falls below what an answer needs', budgetFor('deep', { maxOutput: 256, reasoning: true }, undefined, undefined), MIN_BUDGET)

// The two ways a ceiling stops being a number. The settings page's own cleared
// input field posts `Number('') || 0`, and a 0 ceiling is not "no ceiling":
// `min(capacity, 0)` came out as the 512-token floor on every model, while the
// picker went on advertising the 4 K / 16 K / 32 K ladder above it.
check('a zero default ceiling reads as unset, not as the floor', budgetFor('balanced', MIMO, undefined, 0), 16384)
check('so does a negative one', budgetFor('balanced', MIMO, undefined, -1), 16384)
check('and one typed rather than chosen', budgetFor('balanced', MIMO, undefined, 'abc'), 16384)
check('while a ceiling that is a number still binds', budgetFor('balanced', MIMO, undefined, 6000), 6000)
check('the same holds for the session’s own maxTokens', budgetFor('balanced', MIMO, 0, DEFAULTS), 16384)
check('an unknown rung resolves to the menu default rather than to no ceiling',
  budgetFor('turbo', MIMO, undefined, DEFAULTS), budgetFor('balanced', MIMO, undefined, DEFAULTS))

// ── the rung in force, which is what gets recorded ───────────────────────────
check('no rung on a menu model means the default rung', resolveLevel(undefined, MIMO)?.id, 'balanced')
check('a rung on a model with no menu is not applied', resolveLevel('light', UNION), undefined)
check('a stale rung name still resolves to the default', resolveLevel('maximum', MIMO)?.id, 'balanced')

check('legacy low and off spellings select the smallest budget',
  ['minimal', 'low', 'none', 'off', 'disabled'].map(level => budgetFor(level, MIMO, undefined, DEFAULTS)),
  [4096, 4096, 4096, 4096, 4096])
check('legacy medium selects balanced', resolveLevel('medium', MIMO)?.id, 'balanced')
check('legacy high spellings select the full budget',
  ['high', 'xhigh', 'max'].map(level => budgetFor(level, MIMO, undefined, DEFAULTS)),
  [32768, 32768, 32768])
check('legacy aliases ignore surrounding whitespace and case', resolveLevel('  HIGH ', MIMO)?.id, 'deep')
check('invalid legacy values keep the default',
  [null, 42, {}, '', 'turbo'].map(level => resolveLevel(level, MIMO)?.id),
  ['balanced', 'balanced', 'balanced', 'balanced', 'balanced'])
check('aliases do not invent a menu for a model without one', resolveLevel('high', UNION), undefined)

// ── what goes on the wire, through the real adapter ─────────────────────────
const entry = MIMO
const records = []
const adapter = new FreeModelAdapter({
  state: () => ({ catalog: [entry], membership: { [ROUTE_MAIN]: [entry.id] }, settings: { enabled: true, defaultMaxTokens: DEFAULTS }, attributionUserAgent: 'test/1.0' }),
  recordUsage: record => records.push(record),
  warn: () => {},
})

/** Send one turn and report the `max_tokens` the adapter put on the request. */
async function sentBudget(options) {
  const before = stub.requests.length
  for await (const chunk of adapter.stream({ provider: ROUTE_MAIN, model: entry.id, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], ...options })) void chunk
  return stub.requests[before].body
}

check('balanced sends the doubled rung ceiling', (await sentBudget({ reasoningEffort: 'balanced' })).max_tokens, 16384)
check('light sends its doubled rung', (await sentBudget({ reasoningEffort: 'light' })).max_tokens, 4096)
check('deep sends the whole window', (await sentBudget({ reasoningEffort: 'deep' })).max_tokens, 32768)
check('legacy aliases reach the actual request budget',
  [(await sentBudget({ reasoningEffort: 'high' })).max_tokens,
    (await sentBudget({ reasoningEffort: 'medium' })).max_tokens,
    (await sentBudget({ reasoningEffort: 'minimal' })).max_tokens],
  [32768, 16384, 4096])
await sentBudget({ reasoningEffort: 'high' })
check('the recorded legacy alias is the rung that ran', records.at(-1).effort, 'deep')
check('a caller that names no rung gets the default one, not an unbounded call',
  (await sentBudget({})).max_tokens, 16384)
check('the recorded effort is the rung that ran', records.at(-1).effort, 'balanced')

await sentBudget({ reasoningEffort: 'light' })
check('a named rung is recorded as itself', records.at(-1).effort, 'light')
await sentBudget({ reasoningEffort: 'turbo' })
check('a rung the plugin does not declare is recorded as the default it became', records.at(-1).effort, 'balanced')

// ── the free lane's own ids that declare a real level menu ───────────────────
// Re-probed 2026-10-17: the gateway now validates `reasoning_effort` and the
// level moves the reasoning volume, so the ids that publish a level set carry
// it on the wire instead of the token ladder — the same shape the absorbed
// channels use. A model with no declared set keeps the ladder untouched.
const DS = catalog('deepseek-v4.1-flash-free')
const GLM = catalog('glm-5.3-flash-free')
check('the free lane advertises the safe session window for compaction', DS.contextWindow, 200000)
check('and the same for glm', GLM.contextWindow, 200000)
check('deepseek declares its own level menu', DS.efforts, ['disabled', 'low', 'high', 'max'])
check('glm declares only the levels it honours — no Off rung', GLM.efforts, ['low', 'high', 'max'])
check('glm therefore cannot be told to stop thinking', GLM.canDisableThinking, false)
check('declared menus retain their literal level ids',
  ['high', 'max', 'low', 'disabled'].map(level => resolveLevel(level, DS)?.id),
  ['high', 'max', 'low', 'disabled'])
check('legacy aliases do not change declared-menu fallback',
  ['light', 'deep', 'none', 'off', '  MAX '].map(level => resolveLevel(level, DS)?.id),
  ['high', 'high', 'high', 'high', 'high'])
check('a declared menu without Off keeps its own default', resolveLevel('disabled', GLM)?.id, GLM.effortDefault)
check('a declared level goes on the wire as reasoning_effort',
  effortPatchFor('max', DS), { reasoning_effort: 'max' })
check('the off rung maps to the wire value that switches thinking off',
  effortPatchFor('disabled', DS), { reasoning_effort: 'none' })
// A menu model's level is the wire control, so its ceiling is the capacity —
// bounded here only by the plugin default the test passes in (32768), never by
// a ladder rung (which would have cut it to 2048/8192).
check('a menu model is not cut to a ladder rung', budgetFor('low', DS, undefined, DEFAULTS), 32000)
check('and with no fallback it respects the free serving-lane ceiling', budgetFor('low', DS, undefined, undefined), 32000)

{
  const records2 = []
  const [flat] = buildCatalog(freeListingRows([{
    id: 'fixture-flat-free', reasoning_efforts: ['none', 'minimal', 'low', 'high'], default_reasoning_effort: 'low',
  }]))
  const adapter2 = new FreeModelAdapter({
    state: () => ({ catalog: [DS, flat], membership: { [ROUTE_MAIN]: [DS.id, flat.id] }, settings: { enabled: true, defaultMaxTokens: DEFAULTS }, attributionUserAgent: 'test/1.0' }),
    recordUsage: record => records2.push(record),
    warn: () => {},
  })
  const sent = async options => {
    const before = stub.requests.length
    for await (const chunk of adapter2.stream({ provider: ROUTE_MAIN, model: DS.id, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], ...options })) void chunk
    return stub.requests[before].body
  }
  check('the selected level rides the request body', (await sent({ reasoningEffort: 'high' })).reasoning_effort, 'high')
  check('and the recorded effort is that same level', records2.at(-1).effort, 'high')
  check('a declared max stays max on the wire', (await sent({ reasoningEffort: 'max' })).reasoning_effort, 'max')
  check('and is recorded without legacy normalization', records2.at(-1).effort, 'max')
  check('the off level sends the wire value, not the word disabled',
    (await sent({ reasoningEffort: 'disabled' })).reasoning_effort, 'none')
  for (const [level, expected] of [[undefined, 'low'], ['high', 'high'], ['disabled', 'none'], ['minimal', 'minimal']]) {
    const body = await sent({ model: flat.id, reasoningEffort: level })
    check('flat listing sends ' + (level ?? 'the default') + ' after caching', body.reasoning_effort, expected)
  }
}

// ── DSML leak scrubbing ──────────────────────────────────────────────────────
// DeepSeek v4 models sometimes stream their internal control markup as visible
// content at the reasoning→action boundary. The sink must strip it live, split
// across deltas or not, without touching the real answer or the tool calls.
{
  const { readStream } = await import('../src/stream.js')
  await (async () => {
    const frames = [
      '{"choices":[{"index":0,"delta":{"content":"\\n\\n<｜"}}]}',
      '{"choices":[{"index":0,"delta":{"content":"DSML｜ calls>\\n"}}]}',
      '{"choices":[{"index":0,"delta":{"content":"正式回答"}}]}',
      '{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      'data: [DONE]',
    ]
    const chunks = []
    for await (const chunk of readStream(frames, 'chat', new Map())) chunks.push(chunk)
    const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    check('no DSML fragment reaches the user', /DSML｜/.test(text), false)
    check('the real answer survives the scrub', text, '\n\n\n正式回答')
    const end = chunks.find(c => c.type === 'block-end' && c.block?.type === 'text')
    check('the closed block carries the same clean text', end?.block?.text, '\n\n\n正式回答')
  })()
  await (async () => {
    const frames = [
      '{"choices":[{"index":0,"delta":{"content":"完整标记<｜DSML｜ calls>一次到达"}}]}',
      '{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      'data: [DONE]',
    ]
    const chunks = []
    for await (const chunk of readStream(frames, 'chat', new Map())) chunks.push(chunk)
    const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    check('a tag arriving whole in one delta is stripped too', text, '完整标记一次到达')
  })()
  await (async () => {
    const frames = [
      '{"choices":[{"index":0,"delta":{"content":"普通 <div> 标签和结尾的孤立 < 保留"}}]}',
      '{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      'data: [DONE]',
    ]
    const chunks = []
    for await (const chunk of readStream(frames, 'chat', new Map())) chunks.push(chunk)
    const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    check('ordinary markup passes untouched', text, '普通 <div> 标签和结尾的孤立 < 保留')
  })()
  {
    const frames = [
      { type: 'response.output_text.delta', output_index: 0, delta: 'path <' },
      { type: 'response.output_text.delta', output_index: 1, delta: 'second answer<' },
      { type: 'response.output_text.delta', output_index: 0, delta: 'a > b done' },
      { type: 'response.output_text.delta', output_index: 2, delta: '<｜' },
      { type: 'response.completed', response: { status: 'completed' } },
    ]
    const chunks = []
    const states = []
    const stream = readStream(frames.map(frame => JSON.stringify(frame)), 'responses', new Map(), undefined, { onState: state => states.push(state) })
    for await (const chunk of stream) chunks.push(chunk)
    check('interleaved DSML prefixes resolve only in their own text block',
      chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => [chunk.index, chunk.text]),
      [[0, 'path '], [1, 'second answer'], [0, '<a > b done'], [1, '<'], [2, '<｜']])
    check('each closed block carries its own text including outstanding prefixes',
      chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block.text),
      ['path <a > b done', 'second answer<', '<｜'])
    check('the answer checkpoint includes all visible deltas', states.at(-1).answerText, 'path second answer<a > b done<<｜')
  }
  for (const prefix of ['<', '<｜', '<｜DS', '<｜DSML｜']) {
    for (const leading of ['', 'the answer is 5 ']) {
      for (const reasoning of ['', 'thinking first']) {
        const frames = [
          ...(reasoning ? [JSON.stringify({ choices: [{ delta: { reasoning_content: reasoning } }] })] : []),
          JSON.stringify({ choices: [{ delta: { content: leading + prefix } }] }),
          JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
        ]
        const chunks = []
        const states = []
        const stream = readStream(frames, 'chat', new Map(), undefined, { onState: state => states.push(state) })
        let terminal
        for (;;) {
          const next = await stream.next()
          if (next.done) { terminal = next.value; break }
          chunks.push(next.value)
        }
        const label = `EOF prefix ${JSON.stringify(prefix)} with text=${!!leading}, reasoning=${!!reasoning}`
        check(`${label}: visible deltas`, chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), leading + prefix)
        check(`${label}: assembled block`, chunks.find(chunk => chunk.type === 'block-end' && chunk.block?.type === 'text')?.block.text, leading + prefix)
        check(`${label}: sawText`, terminal.sawText, true)
        check(`${label}: answerText`, terminal.answerText, leading + prefix)
        check(`${label}: published sawText`, states.at(-1).sawText, true)
        check(`${label}: one text block`, chunks.filter(chunk => chunk.type === 'block-start' && chunk.blockType === 'text').length, 1)
      }
    }
  }
  for (const tail of ['<｜DSML｜ calls', '<｜DSML｜invoke name="tool"']) {
    const frames = [JSON.stringify({ choices: [{ delta: { content: tail } }] }), JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })]
    const chunks = []
    const states = []
    for await (const chunk of readStream(frames, 'chat', new Map(), undefined, { onState: state => states.push(state) })) chunks.push(chunk)
    check(`unfinished DSML control tail ${tail} is dropped`, chunks.length, 0)
    check(`unfinished DSML control tail ${tail} never marks sawText`, states.at(-1).sawText, false)
    check(`unfinished DSML control tail ${tail} never fills answerText`, states.at(-1).answerText, '')
  }
  {
    const frames = [JSON.stringify({ choices: [{ delta: { content: 'abc<' } }] }), JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })]
    const states = []
    for await (const chunk of readStream(frames, 'chat', new Map(), undefined, { checkpointLimit: 3, onState: state => states.push(state) })) void chunk
    check('EOF spill respects the answer checkpoint cap', states.at(-1).answerText, 'abc')
  }
  for (const [wire, frames] of [
    ['messages', [{ type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: '<' } }, { type: 'message_stop' }]],
    ['responses', [{ type: 'response.output_text.delta', output_index: 2, delta: '<' }, { type: 'response.completed' }]],
  ]) {
    const chunks = []
    const states = []
    for await (const chunk of readStream(frames.map(frame => JSON.stringify(frame)), wire, new Map(), undefined, { onState: state => states.push(state) })) chunks.push(chunk)
    check(`${wire} EOF prefix opens its original text slot`, chunks.filter(chunk => chunk.type === 'block-start' && chunk.blockType === 'text').length, 1)
    check(`${wire} EOF prefix closes intact`, chunks.find(chunk => chunk.type === 'block-end' && chunk.block?.type === 'text')?.block.text, '<')
    check(`${wire} EOF prefix marks sawText`, states.at(-1).sawText, true)
    check(`${wire} EOF prefix fills answerText`, states.at(-1).answerText, '<')
  }
}

await stub.close()
console.log(failures === 0 ? '\neffort: the ladder is the budget' : `\n${failures} check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1
