/**
 * Per-version update prompt behavior: server persistence, plugin API wiring,
 * desktop prefix isolation, and the built browser bundle's prompt path.
 *
 * Run: node scripts/update-prompt-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createApiRoutes } from '../index.js'
import { callRoute } from './lib/fake-kernel.mjs'
import {
  UPDATE_PROMPT_SNOOZE_MS, updatePromptPatch, updatePromptView,
} from '../src/store.js'

let checks = 0
const check = async (name, run) => {
  await run()
  checks += 1
  console.log(`  ok  ${name}`)
}

await check('later and never apply only to the answered version', () => {
  const now = 1_700_000_000_000
  const fresh = updatePromptView({}, '3.2.0', true, now)
  assert.deepEqual(fresh, { version: '3.2.0', snoozedUntil: 0, never: false, shouldPrompt: true })

  const later = updatePromptPatch({}, 'later', '3.2.0', now)
  assert.equal(later.updatePromptSnoozedVersion, '3.2.0')
  assert.equal(later.updatePromptSnoozedUntil, now + UPDATE_PROMPT_SNOOZE_MS)
  assert.equal(updatePromptView(later, '3.2.0', true, now + 60_000).shouldPrompt, false)
  assert.equal(updatePromptView(later, '3.2.0', true, now + UPDATE_PROMPT_SNOOZE_MS + 1).shouldPrompt, true)
  assert.equal(updatePromptView(later, '3.2.1', true, now + 60_000).shouldPrompt, true)

  const never = updatePromptPatch({}, 'never', '3.2.0', now)
  assert.equal(never.updatePromptNeverVersion, '3.2.0')
  assert.equal(never.updatePromptSnoozedVersion, '')
  assert.equal(never.updatePromptSnoozedUntil, 0)
  assert.equal(updatePromptView(never, '3.2.0', true, now + 365 * 86_400_000).shouldPrompt, false)
  assert.equal(updatePromptView(never, '3.2.1', true, now + 60_000).shouldPrompt, true)

  const laterAgain = updatePromptPatch(never, 'later', '3.2.0', now)
  assert.equal(laterAgain.updatePromptNeverVersion, '')
  const neverAgain = updatePromptPatch(later, 'never', '3.2.0', now)
  assert.deepEqual(
    [neverAgain.updatePromptSnoozedVersion, neverAgain.updatePromptSnoozedUntil, neverAgain.updatePromptNeverVersion],
    ['', 0, '3.2.0'],
  )
})

await check('prompt preferences reject invalid actions and missing versions', () => {
  assert.throws(() => updatePromptPatch({}, 'sometimes', '3.2.0'), error => error.statusCode === 400)
  assert.throws(() => updatePromptPatch({}, 'later', ''), error => error.statusCode === 409)
  assert.equal(updatePromptView({}, '', true).shouldPrompt, false)
})

await check('desktop preferences use an isolated prefix with the same semantics', () => {
  const now = 1_700_000_000_000
  const never = updatePromptPatch({}, 'never', '2.7.3', now, 'desktopUpdatePrompt')
  assert.equal(never.desktopUpdatePromptNeverVersion, '2.7.3')
  assert.equal(updatePromptView(never, '2.7.3', true, now, 'desktopUpdatePrompt').shouldPrompt, false)
  assert.equal(updatePromptView(never, '2.7.4', true, now, 'desktopUpdatePrompt').shouldPrompt, true)
  assert.equal(updatePromptView(never, '2.7.3', true, now, 'updatePrompt').shouldPrompt, true)
})

await check('plugin update routes expose and persist the per-version prompt', async () => {
  const state = {
    updatePromptSnoozedVersion: '', updatePromptSnoozedUntil: 0, updatePromptNeverVersion: '',
  }
  const settings = {
    get: () => state,
    update: patch => Object.assign(state, patch),
    flush: () => {},
  }
  let latest = '3.2.0'
  const status = () => ({
    current: '3.1.5', latest, available: true, managed: false, notes: '<p>更新内容</p>',
    prompt: updatePromptView(state, latest, true),
  })
  const handler = createApiRoutes({
    settings,
    update: {
      status,
      prompt: action => {
        settings.update(updatePromptPatch(state, action, latest))
        return status()
      },
    },
  })
  const route = (method, suffix, body) => callRoute(handler, method, `/api/our-free-model${suffix}`, body)

  let response = await route('GET', '/update/status')
  assert.equal(response.status, 200)
  assert.equal(response.json.prompt.shouldPrompt, true)

  response = await route('POST', '/update/prompt', { action: 'later' })
  assert.equal(response.status, 200)
  assert.equal(response.json.ok, true)
  assert.equal(response.json.status.prompt.shouldPrompt, false)
  assert.ok(response.json.status.prompt.snoozedUntil > Date.now())

  latest = '3.2.1'
  response = await route('GET', '/update/status')
  assert.equal(response.json.prompt.shouldPrompt, true, 'a new version prompts again after an older snooze')

  response = await route('POST', '/update/prompt', { action: 'never' })
  assert.equal(response.json.status.prompt.never, true)
  assert.equal(response.json.status.prompt.shouldPrompt, false)

  latest = '3.2.2'
  response = await route('GET', '/update/status')
  assert.equal(response.json.prompt.shouldPrompt, true, 'a new version prompts again after an older never')

  assert.equal((await route('POST', '/update/prompt', { action: 'invalid' })).status, 400)
})

await check('built browser bundle wires clickable update prompts and version-scoped resolution', () => {
  const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.ok(source.includes('our-free-model: update prompt'))
  assert.ok(source.includes('/update/prompt'))
  assert.ok(source.includes('data-ofm-update-prompt'))
  assert.ok(source.includes('ofm_updateprompt'))
  assert.ok(source.includes('updatePromptDue'))
  assert.ok(source.includes('data-ofm-update-toast'))
  assert.ok(source.includes('dismissUpdateToasts'))
})

console.log(`update-prompt: ${checks} checks passed`)
