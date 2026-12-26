import assert from 'node:assert/strict'
import { buildCatalog, buildEacCatalog, capabilitiesFor, freeListingRows, parseListing, upstreamCapabilities } from '../src/catalog.js'
import { defaultEffortFor, effortPatchFor, effortsFor } from '../src/effort.js'

let checks = 0
function test(name, fn) {
  fn()
  checks += 1
  console.log(`ok ${name}`)
}

test('free serving limits reach the host catalog and cannot be inflated by the listing (#744)', () => {
  for (const id of ['deepseek-v4.1-flash-free', 'glm-5.3-flash-free']) {
    const [plain] = buildCatalog([id])
    const [listed] = buildCatalog([{ id, context_length: 1048576, max_output: 393216 }])
    for (const row of [plain, listed]) {
      assert.equal(row.contextWindow, 200000)
      assert.equal(row.maxOutput, 32000)
      assert.ok(row.efforts.includes('high'))
    }
    const narrower = capabilitiesFor(id, { context_length: 180000, max_output: 16000 })
    assert.equal(narrower.contextWindow, 180000)
    assert.equal(narrower.maxOutput, 16000)
  }
})

test('other lanes retain their independently declared windows', () => {
  assert.equal(buildCatalog(['mimo-v2.6-flash-free'])[0].contextWindow, 1048576)
  assert.equal(buildEacCatalog(['deepseek-ai/deepseek-v4.1-flash'])[0].contextWindow, 1048576)
  assert.equal(buildEacCatalog(['opencode/deepseek-v4.1-flash-free'])[0].contextWindow, 409600)
})

test('EAC keeps complete metadata without mutating the listing or its local fallback (#825)', () => {
  const original = {
    id: 'opencode/mimo-v2.6-flash-free', context_length: 786432, max_output: 65536,
    modalities: { input: ['text', 'image'] }, reasoning: false,
  }
  const saved = structuredClone(original)
  const [entry] = buildEacCatalog(parseListing({ data: [original] }))
  assert.equal(entry.id, original.id)
  assert.equal(entry.contextWindow, 786432)
  assert.equal(entry.maxOutput, 65536)
  assert.equal(entry.vision, true)
  assert.equal(entry.reasoning, false)
  assert.deepEqual(original, saved)
  const [fallback] = buildEacCatalog([original.id])
  assert.equal(fallback.contextWindow, 1048576)
  assert.equal(fallback.maxOutput, 131072)
})

test('EAC old id-only cache uses a known family, and unknown ids stay conservative', () => {
  const entries = buildEacCatalog(['opencode/mimo-v2.6-flash-free', 'unknown/new-model', 'unknown/new-model'])
  assert.equal(entries.length, 2)
  assert.equal(entries[0].vision, true)
  assert.equal(entries[0].contextWindow, 1048576)
  assert.equal(entries[1].contextWindow, 131072)
  assert.equal(entries[1].maxOutput, 32768)
  assert.equal(entries[1].vision, false)
  assert.equal(entries[1].efforts, undefined)
})

test('modality-only and reasoning-only metadata are not discarded', () => {
  assert.deepEqual(upstreamCapabilities({ modalities: { input: ['image'] } }), { vision: true })
  assert.deepEqual(upstreamCapabilities({ reasoning: false }), { reasoning: false })
  assert.equal(buildEacCatalog([{ id: 'unknown/image-model', modalities: { input: ['image'] } }])[0].vision, true)
  assert.equal(upstreamCapabilities({ context_length: -1, max_output: Infinity }), null)
  assert.equal(upstreamCapabilities('old-id'), null)
})

test('image input listed as MIME types counts as vision (#1121)', () => {
  const mime = ['text', 'image/jpeg', 'image/png', 'image/gif', 'image/webp']
  assert.equal(upstreamCapabilities({ modalities: { input: mime } }).vision, true)
  assert.equal(upstreamCapabilities({ modalities: { input: ['text', 'application/pdf'] } }).vision, false)
  assert.equal(upstreamCapabilities({ modalities: { input: ['text', 'imagery'] } }).vision, false)
  // A MIME type needs a subtype; case does not matter, and vendor subtypes may use `_` / `+` / `.`.
  assert.equal(upstreamCapabilities({ modalities: { input: ['text', 'image/', 'image/  '] } }).vision, false)
  assert.equal(upstreamCapabilities({ modalities: { input: ['text', 'IMAGE/PNG'] } }).vision, true)
  assert.equal(upstreamCapabilities({ modalities: { input: ['text', 'image/svg+xml'] } }).vision, true)
  assert.equal(upstreamCapabilities({ modalities: { input: ['text', 'image/vnd.vendor_profile'] } }).vision, true)
  // The wire row outranks the local table, so a misread `false` used to
  // overwrite the override's own `vision: true`.
  const [entry] = buildCatalog([{ id: 'deepseek-v4.1-flash-free', modalities: { input: mime, output: ['text'] } }])
  assert.equal(entry.vision, true)
  assert.equal(buildCatalog([{ id: 'deepseek-v4.1-flash-free', modalities: { input: ['text'] } }])[0].vision, false)
  assert.equal(buildCatalog([{ id: 'big-pickle', modalities: { input: ['image', 'text'] } }])[0].vision, true)
})

test('models.dev-shaped limit and capabilities fields are read (#1122)', () => {
  // Trimmed from a live /inference/v1/models row (2026-12-05).
  const row = {
    id: 'subq-savant-1.4-free',
    limit: { context: 4194304, output: 4194304 },
    capabilities: { reasoning: { supported: true, effort: ['low', 'high', 'max'] } },
    modalities: { input: ['text', 'image/png', 'image/jpeg', 'image/webp', 'application/pdf'] },
  }
  const [entry] = buildCatalog([row])
  assert.equal(entry.contextWindow, 4194304)
  assert.equal(entry.maxOutput, 4194304)
  assert.deepEqual(entry.efforts, ['low', 'high', 'max'])
  assert.equal(entry.effortDefault, 'high')
  // The menu replaces the token ladder, so the level must reach the wire.
  assert.deepEqual(entry.effortPatch, { reasoning_effort: '$effort' })
  assert.equal(entry.vision, true)

  // `none` becomes the menu's Off rung, as in the local table, and travels
  // through the off patch.
  const [offable] = buildCatalog([{ id: 'hy4-flash-free', capabilities: { reasoning: { effort: ['none', 'high'] } } }])
  assert.deepEqual(offable.efforts, ['disabled', 'high'])
  assert.equal(offable.canDisableThinking, true)
  assert.deepEqual(effortPatchFor('disabled', offable), { reasoning_effort: 'none' })
  assert.deepEqual(effortPatchFor('high', offable), { reasoning_effort: 'high' })
  const pair = upstreamCapabilities({ capabilities: { reasoning: { effort: ['low', 'max'] } } })
  assert.equal(pair.effortDefault, undefined, 'no invented default when high is not offered')
  // Without `high`, the Off rung is still never the default turn.
  const [offFirst] = buildCatalog([{ id: 'hy4-flash-free', capabilities: { reasoning: { effort: ['none', 'low', 'max'] } } }])
  assert.equal(defaultEffortFor(offFirst), 'low')
  // A listing that spells the off-switch `disabled` still sends `none`.
  const [spelledOff] = buildCatalog([{ id: 'hy4-flash-free', capabilities: { reasoning: { effort: ['disabled', 'high'] } } }])
  assert.deepEqual(effortPatchFor('disabled', spelledOff), { reasoning_effort: 'none' })
  // A lone level is nothing to choose, and the live gateway rejects
  // tinsel-alpha-free's `max` when it is forwarded: no menu, nothing sent.
  const [single] = buildCatalog([{ id: 'tinsel-alpha-free', limit: { context: 1048576 }, capabilities: { reasoning: { effort: ['max'] } } }])
  assert.equal(single.contextWindow, 1048576)
  assert.equal(single.efforts, undefined)
  assert.equal(single.effortPatch, undefined)
  assert.equal(effortPatchFor('max', single), null)

  // `none` and `disabled` together are one Off rung, still sent as `none`.
  const both = upstreamCapabilities({ capabilities: { reasoning: { effort: ['none', 'disabled', 'high'] } } })
  assert.deepEqual(both.efforts, ['disabled', 'high'])
  assert.deepEqual(both.effortOffPatch, { reasoning_effort: 'none' })
  // An off-switch alone is no menu: the row keeps the token ladder rather
  // than defaulting every turn to Off.
  const [offOnly] = buildCatalog([{ id: 'hy4-flash-free', capabilities: { reasoning: { effort: ['none'] } } }])
  assert.equal(offOnly.efforts, undefined)
  assert.equal(offOnly.effortPatch, undefined)

  // An empty models.dev ladder does not hide a non-empty flat one.
  assert.deepEqual(upstreamCapabilities({ capabilities: { reasoning: { effort: [] } }, reasoning_efforts: ['low'] }).efforts, ['low'])

  // Levels become wire values: blanks and padding are dropped, and repeats
  // are folded before the eight-level cap so they cannot crowd out choices.
  assert.deepEqual(upstreamCapabilities({ capabilities: { reasoning: { effort: ['  ', ' low', 'low', 'high'] } } }).efforts, ['low', 'high'])
  assert.deepEqual(upstreamCapabilities({ capabilities: { reasoning: { effort: [...Array(8).fill('low'), 'high'] } } }).efforts, ['low', 'high'])
  assert.deepEqual(upstreamCapabilities({ capabilities: { reasoning: { effort: [...Array(8).fill('none'), 'high'] } } }).efforts, ['disabled', 'high'])
  // A prototype member name is still only a label, never a display function.
  const [odd] = buildCatalog([{ id: 'hy4-flash-free', capabilities: { reasoning: { effort: ['constructor', 'high'] } } }])
  assert.ok(effortsFor(odd).every(level => typeof level.name === 'string'))
  // The patch is a Chat Completions field: a Responses-wire row keeps the token ladder.
  const [responses] = buildCatalog([{ id: 'muse-spark-1.3-contributor-free', capabilities: { reasoning: { effort: ['low', 'high'] } } }])
  assert.equal(responses.efforts, undefined)
  assert.equal(responses.effortPatch, undefined)
  // EAC always speaks Chat, so an EAC id whose suffix resembles a free-lane
  // Responses model is not misclassified as Responses.
  const [eacMixed] = buildEacCatalog([{
    id: 'fixture/muse-spark',
    capabilities: { reasoning: { effort: ['none', 'high'] } },
    reasoning_efforts: ['low', 'high'],
  }])
  assert.deepEqual(eacMixed.efforts, ['disabled', 'high'])
  assert.deepEqual(eacMixed.effortPatch, { reasoning_effort: '$effort' })
  assert.deepEqual(eacMixed.effortOffPatch, { reasoning_effort: 'none' })

  // The new names win over the flat ones when a row carries both.
  assert.equal(upstreamCapabilities({ limit: { context: 64000 }, context_length: 1 }).contextWindow, 64000)
  assert.equal(upstreamCapabilities({ limit: { output: 4096 }, max_output: 8192 }).maxOutput, 4096)
  // Malformed values are ignored rather than read as zero.
  assert.equal(upstreamCapabilities({ limit: { context: -1, output: 'big' } }), null)
})

test('the local table keeps its precedence over models.dev-shaped rows (#744, #1122)', () => {
  // A larger local window is kept; the listing only fills what the table lacks.
  assert.equal(buildCatalog([{ id: 'big-pickle', limit: { context: 200000, output: 32000 } }])[0].contextWindow, 262144)
  assert.equal(buildCatalog([{ id: 'mimo-v2.6-flash-free', limit: { context: 200000 } }])[0].contextWindow, 1048576)
  // The free DeepSeek/GLM serving ceilings still cannot be inflated.
  for (const id of ['deepseek-v4.1-flash-free', 'glm-5.3-flash-free']) {
    const [entry] = buildCatalog([{ id, limit: { context: 1048576, output: 393216 } }])
    assert.equal(entry.contextWindow, 200000)
    assert.equal(entry.maxOutput, 32000)
  }
  // A curated local menu outranks the listing's own ladder.
  const [glm] = buildCatalog([{ id: 'glm-5.3-flash-free', capabilities: { reasoning: { effort: ['none', 'low', 'high', 'max'] } } }])
  assert.deepEqual(glm.efforts, ['low', 'high', 'max'])
  assert.equal(glm.effortOffPatch, undefined)
})

test('a listing preserves measured free capabilities and uses real smaller limits for new ids', () => {
  const [pickle, mimo, longcat, unknown, deepseek] = buildCatalog([
    { id: 'big-pickle', modalities: { input: ['text'] } },
    { id: 'mimo-v2.6-flash-free', capabilities: { reasoning: { effort: ['none', 'low', 'high'] } } },
    { id: 'longcat-2.5-preview-free', modalities: { input: ['text', 'image/png'] } },
    { id: 'small-new-free', limit: { context: 64000, output: 4096 } },
    { id: 'deepseek-v4.1-flash-free', limit: { context: 0.5 }, context_length: 64000, modalities: { input: [null, ''] } },
  ])
  assert.equal(pickle.vision, true)
  assert.deepEqual(mimo.efforts, ['low', 'high'])
  assert.equal(mimo.canDisableThinking, false)
  assert.equal(longcat.vision, false)
  assert.equal(unknown.contextWindow, 64000)
  assert.equal(unknown.maxOutput, 4096)
  assert.equal(deepseek.contextWindow, 64000, 'a token count that would truncate to zero cannot mask a valid fallback')
  assert.equal(deepseek.vision, true, 'an unusable modality list does not assert text-only')
})

test('cache rows keep the effective catalog and modalities readable by the older parser', () => {
  const rows = [
    { id: 'fixture-vl-free', limit: { context: 4194304, output: 131072 },
      modalities: { input: ['text', 'image/' + 'a'.repeat(127)] },
      capabilities: { reasoning: { effort: ['a'.repeat(129), 'none', 'high'] } },
      description: 'x'.repeat(4096) },
    { id: 'big-pickle', modalities: { input: ['text'] } },
    { id: 'fixture-paid', limit: { context: 65536 } },
  ]
  const cache = JSON.parse(JSON.stringify(freeListingRows(rows)))
  assert.deepEqual(cache, [
    { id: 'fixture-vl-free', context_length: 4194304, max_output: 131072,
      modalities: { input: ['image'] }, capabilities: { reasoning: { effort: ['disabled', 'high'] } } },
    { id: 'big-pickle', modalities: { input: ['image'] } },
  ])
  assert.deepEqual(buildCatalog(cache), buildCatalog(rows))
  assert.deepEqual(freeListingRows(cache), cache, 'projecting an already cached row preserves its exact fields')
})

test('free Chat accepts a flat effort menu and preserves the default through the cache (#1073)', () => {
  const row = { id: 'mystery-x-free', reasoning_efforts: ['none', 'disabled', 'minimal', 'low', 'high'], default_reasoning_effort: 'low' }
  const [entry] = buildCatalog([row])
  assert.deepEqual(entry.efforts, ['disabled', 'minimal', 'low', 'high'])
  assert.equal(entry.canDisableThinking, true)
  assert.equal(defaultEffortFor(entry), 'low')
  assert.deepEqual(buildCatalog(freeListingRows([row])), [entry])
  assert.equal(defaultEffortFor(buildCatalog([{ ...row, default_reasoning_effort: 'none' }])[0]), 'disabled')
  assert.equal(defaultEffortFor(buildCatalog([{ ...row, default_reasoning_effort: undefined }])[0]), 'minimal')
  assert.equal(buildCatalog([{ ...row, id: 'muse-spark-1.3-contributor-free' }])[0].efforts, undefined)
  assert.equal(buildCatalog([{ ...row, reasoning: false }])[0].efforts, undefined)
  assert.deepEqual(buildCatalog([{ ...row, id: 'deepseek-v4.1-flash-free' }])[0].efforts, ['disabled', 'low', 'high', 'max'])
})

test('a flat reasoning_efforts ladder is left as it was (EAC rows)', () => {
  const caps = upstreamCapabilities({ reasoning_efforts: ['none', 'low', 'high'] })
  assert.deepEqual(caps.efforts, ['none', 'low', 'high'])
  assert.equal(caps.effortPatch, undefined)
  assert.equal(caps.effortDefault, undefined)
  const [entry] = buildEacCatalog([{ id: 'unknown/flat-effort-model', reasoning_efforts: ['low', 'high'] }])
  assert.deepEqual(entry.efforts, ['low', 'high'])
  assert.equal(entry.effortPatch, undefined)
  assert.equal(effortPatchFor('high', entry), null)
})

test('wire fields override known EAC capacities and curated effort menus stay intact', () => {
  const [entry] = buildEacCatalog([{
    id: 'deepseek-ai/deepseek-v4.1-flash', context_window: 262144, max_output: 8192,
    reasoning_efforts: ['none', 'high'], metadata: { input_modalities: ['text'] },
  }])
  assert.equal(entry.contextWindow, 262144)
  assert.equal(entry.maxOutput, 8192)
  assert.equal(entry.vision, false)
  assert.deepEqual(entry.efforts, ['disabled', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
  entry.efforts.splice(0)
  assert.ok(buildEacCatalog(['deepseek-ai/deepseek-v4.1-flash'])[0].efforts.includes('high'))
})

test('MiniMax uses the relay-specific 256K window, not a vendor 1M fallback (#758)', () => {
  for (const raw of [
    'minimaxai/minimax-m3.1-flash',
    { id: 'minimaxai/minimax-m3.1-flash', context_length: 1048576, max_output: 131072 },
  ]) {
    const [entry] = buildEacCatalog([raw])
    assert.equal(entry.name, 'EAC MiniMax M3.1 Flash')
    assert.equal(entry.contextWindow, 262144)
    assert.equal(entry.maxOutput, 32768)
  }
})

console.log(`catalog-metadata-test: ${checks}/${checks} passed`)
