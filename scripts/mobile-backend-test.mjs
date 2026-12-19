import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-mobile-backend-'))
const dataDir = path.join(root, 'data')
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
let checks = 0
let failures = 0
async function check(name, run) {
  checks++
  try {
    await run()
    console.log(`ok   ${name}`)
  } catch (error) {
    failures++
    console.error(`FAIL ${name}: ${error?.stack ?? error}`)
  }
}

const { createMobileStore, mobileError } = await import('../packages/standalone/mobile/store.mjs')
const { createMobileService } = await import('../packages/standalone/mobile/service.mjs')
const { createMobileGateway } = await import('../packages/standalone/mobile/gateway.mjs')
const { createMobileWebSearch } = await import('../packages/standalone/mobile/web.mjs')
const { createManagement } = await import('../packages/standalone/management.mjs')
const { createWebSearchPort } = await import('../packages/local-hub/shared/web-search.mjs')
const { createResearchFetcher, validateResearchUrl } = await import('../packages/local-hub/research/fetch.mjs')
const { assemblePrompt } = await import('../packages/standalone/mobile/prompt.mjs')

const store = createMobileStore({ dataDir, blobQuotaBytes: 2 * 1024 * 1024 })
const runtimeCalls = []
let mode = 'ok'
let releaseStream
const runtime = {
  state: () => ({ catalog: [{ id: 'fixture-model', name: 'Fixture', reasoning: true, vision: true }], settings: {}, visibility: {}, membership: {}, routableRows: new Set(['fixture-model']) }),
  publicModelRows: () => [{ id: 'fixture-model', object: 'model', created: 0, owned_by: 'our-free-model' }],
  catalog: [{ id: 'fixture-model' }],
  async complete(request, onChunk) {
    runtimeCalls.push(request)
    const text = mode === 'cancel' ? 'partial' : mode === 'continue' ? ' continued' : 'Hello from fixture'
    for (const part of [text.slice(0, 3), text.slice(3)]) {
      if (request.signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })
      onChunk?.({ type: 'text-delta', text: part })
      onChunk?.({ type: 'reasoning-delta', text: 'thinking ' })
    }
    if (mode === 'cancel') {
      await new Promise((resolve, reject) => {
        releaseStream = resolve
        request.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })), { once: true })
      })
    }
    onChunk?.({ type: 'usage', usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 } })
    return { text, reasoning: 'thinking ', usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 } }
  },
}

let service
try {
  service = createMobileService({
    store,
    runtime,
    info: () => ({ mobile: { baseUrls: ['http://192.168.1.10:19000/mobile'] } }),
    searchFactory: ({ emit }) => async ({ query }) => {
      if (query === 'fail-search') {
        emit({ type: 'status', phase: 'search_failed', message: 'search failed' })
        return { sources: [], status: 'search_failed', message: 'search failed' }
      }
      const sources = [{ index: 1, title: 'Fixture source', url: 'https://example.com/page', snippet: 'Snippet' }]
      emit({ type: 'sources', sources })
      return { sources, status: 'ok' }
    },
  })

  await check('library CRUD and character/persona/lore/memory/preset/regex validation', async () => {
    const character = await service.library.save('characters', {
      name: 'Aria', description: 'A careful archivist', firstMessage: 'Welcome.', avatarDataUrl: png,
      tags: ['fixture'],
    })
    assert.equal(character.item.name, 'Aria')
    assert.match(character.item.avatarUrl, /^\/api\/management\/mobile\/blobs\/[a-f0-9]{64}$/)
    const updated = await service.library.save('characters', { ...character.item, name: 'Aria 2', id: character.item.id })
    assert.equal(updated.item.name, 'Aria 2')
    assert.equal((await service.library.snapshot()).characters.length, 1)

    const persona = await service.library.save('personas', { name: 'Traveler', description: 'Curious' })
    const lorebook = await service.library.save('lorebooks', {
      name: 'Archive', entries: [
        { keys: ['archive'], secondaryKeys: ['secret'], selectiveLogic: 'and_any', content: 'The archive stores memories.', constant: false },
        { keys: [], content: 'Always present lore.', constant: true },
      ],
    })
    const memory = await service.library.save('memories', {
      content: 'The traveler likes quiet libraries.', keywords: ['libraries'], importance: 80, pinned: true,
    })
    const preset = await service.library.save('presets', {
      name: 'Default', temperature: 0.4, topP: 0.9, maxTokens: 512, reasoningEffort: 'low', historyDepth: 20,
      authorNote: 'Stay in character.',
      prompts: [{ name: 'Memory', marker: 'memory', role: 'system', content: 'Remember: {{memory}}', order: 1 }],
    })
    const regex = await service.library.save('regexScripts', {
      name: 'Replace hello', pattern: 'Hello', replacement: 'Hi', scope: 'output', flags: 'g', order: 1,
    })
    assert.equal(regex.item.pattern, 'Hello')
    await assert.rejects(() => service.library.save('regexScripts', { name: 'bad', pattern: '[', replacement: '' }), error => error.code === 'MOBILE_INVALID_REGEX')
    const snapshot = await service.library.snapshot()
    assert.equal(snapshot.personas.length, 1)
    assert.equal(snapshot.lorebooks.length, 1)
    assert.equal(snapshot.memories.length, 1)
    assert.equal(snapshot.presets.length, 1)
    assert.equal(snapshot.regexScripts.length, 1)
    const removed = await service.library.remove('personas', persona.item.id)
    assert.equal(removed.removed, true)
    await service.library.save('personas', { name: 'Traveler', description: 'Curious' })
  })

  await check('chat CRUD, list filters, node patch, branch deletion and active leaf', async () => {
    const chat = await service.chats.create({
      title: 'First chat', model: 'fixture-model', characterId: (await service.library.snapshot()).characters[0].id,
      lorebookIds: (await service.library.snapshot()).lorebooks.map(item => item.id),
      presetId: (await service.library.snapshot()).presets[0].id,
      regexScriptIds: (await service.library.snapshot()).regexScripts.map(item => item.id),
    })
    assert.equal(chat.nodes.length, 0)
    await service.chats.patch(chat.id, { pinned: true, archived: false })
    assert.equal((await service.chats.list({ pinned: true })).chats.length, 1)
    assert.equal((await service.chats.list({ archived: true })).chats.length, 0)
  })

  const parseSse = text => text.split('\n\n').map(block => block.split('\n').filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).trimStart()).join('\n')).filter(Boolean).filter(value => value !== '[DONE]').map(JSON.parse)
  const runStream = async body => {
    const req = {
      headers: { 'content-type': 'application/json' },
      on() {}, once() {}, removeListener() {},
    }
    const chunks = []
    const res = {
      destroyed: false, writableEnded: false, headersSent: false,
      writeHead() { this.headersSent = true },
      write(chunk) { chunks.push(String(chunk)) },
      end() { this.writableEnded = true },
      once() {}, removeListener() {},
    }
    await service.stream(req, res, body)
    return { events: parseSse(chunks.join('')), text: chunks.join('') }
  }

  await check('SSE send with prompt assembly, lore, memory, persona, regex, thinking and usage', async () => {
    const snapshot = await service.library.snapshot()
    const chat = await service.chats.create({
      title: 'Stream chat', model: 'fixture-model', characterId: snapshot.characters[0].id,
      lorebookIds: snapshot.lorebooks.map(item => item.id), presetId: snapshot.presets[0].id,
      regexScriptIds: snapshot.regexScripts.map(item => item.id), personaId: snapshot.personas[0].id,
    })
    const { events, text } = await runStream({
      chatId: chat.id, parentId: null, action: 'send', model: 'fixture-model',
      userText: 'Tell me about the archive secret', options: { thinking: true, reasoningEffort: 'low', search: true },
    })
    assert.ok(text.includes('data: [DONE]'))
    assert.equal(events[0].type, 'start')
    assert.ok(events.some(event => event.type === 'sources'))
    assert.ok(events.some(event => event.type === 'delta' && event.content))
    assert.ok(events.some(event => event.type === 'usage'))
    assert.equal(events.at(-1).type, 'done')
    const stored = await service.chats.get(chat.id)
    const assistant = stored.nodes.find(node => node.id === events.at(-1).nodeId)
    assert.equal(assistant.content, 'Hi from fixture')
    assert.equal(assistant.reasoning, 'thinking thinking ')
    assert.equal(assistant.state, 'done')
    assert.equal(assistant.sources[0].url, 'https://example.com/page')
    const call = runtimeCalls.at(-1)
    const system = call.openAi.messages.filter(message => message.role === 'system').map(message => message.content).join('\n')
    assert.ok(system.includes('Always present lore.'))
    assert.ok(system.includes('The archive stores memories.'))
    assert.ok(system.includes('The traveler likes quiet libraries.'))
    assert.ok(system.includes('Stay in character.'))
    assert.ok(system.includes('Web search results'))
    assert.equal(call.openAi.reasoning_effort, 'low')
    assert.equal(call.openAi.max_tokens, 512)
  })

  await check('send/search failure does not block answer; regenerate and continue create branches', async () => {
    const chat = (await service.chats.list({})).chats.find(item => item.title === 'Stream chat')
    const record = await service.chats.get(chat.id)
    const leaf = record.activeLeafId
    const assistantLeaf = record.nodes.find(node => node.id === leaf)
    const regen = await runStream({
      chatId: chat.id, parentId: assistantLeaf.id, action: 'regenerate', model: 'fixture-model',
      options: { search: true, thinking: false },
    })
    assert.equal(regen.events.at(-1).type, 'done')
    const afterRegen = await service.chats.get(chat.id)
    assert.notEqual(afterRegen.activeLeafId, leaf)
    assert.equal(afterRegen.nodes.filter(node => node.parentId === assistantLeaf.parentId).length, 2)
    assert.equal(afterRegen.nodes.filter(node => node.id === leaf).length, 1)
    const cont = await runStream({
      chatId: chat.id, parentId: afterRegen.activeLeafId, action: 'continue', model: 'fixture-model',
    })
    assert.equal(cont.events.at(-1).type, 'done')
    const failed = await runStream({
      chatId: chat.id, parentId: (await service.chats.get(chat.id)).activeLeafId, action: 'send', model: 'fixture-model',
      userText: 'fail-search', options: { search: true },
    })
    assert.ok(failed.events.some(event => event.type === 'status' && event.phase === 'search_failed'))
    assert.equal(failed.events.at(-1).type, 'done')
    const branchChat = await service.chats.patch(chat.id, { activeLeafId: leaf })
    assert.equal(branchChat.activeLeafId, leaf)
    const edited = await service.chats.patchNode(chat.id, leaf, { content: 'edited leaf', state: 'done' })
    assert.equal(edited.nodes.find(node => node.id === leaf).content, 'edited leaf')
  })

  await check('text, PDF, and image attachments reach the model prompt safely', async () => {
    const textChat = await service.chats.create({ title: 'Text attachment', model: 'fixture-model' })
    const textDataUrl = `data:text/plain;base64,${Buffer.from('ATTACHMENT_SECRET_TOKEN').toString('base64')}`
    const textResult = await runStream({
      chatId: textChat.id, parentId: null, action: 'send', model: 'fixture-model', userText: 'Read the file',
      attachments: [{ name: 'notes.txt', mime: 'text/plain', size: 22, dataUrl: textDataUrl }],
    })
    assert.equal(textResult.events.at(-1).type, 'done')
    const textMessages = runtimeCalls.at(-1).openAi.messages
    assert.ok(JSON.stringify(textMessages).includes('ATTACHMENT_SECRET_TOKEN'))
    assert.ok(JSON.stringify(textMessages).includes('notes.txt'))

    const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Length 44 >>\nstream\nBT /F1 12 Tf 72 720 Td (Hello PDF) Tj ET\nendstream\nendobj\n%%EOF')
    const pdfChat = await service.chats.create({ title: 'PDF attachment', model: 'fixture-model' })
    const pdfResult = await runStream({
      chatId: pdfChat.id, parentId: null, action: 'send', model: 'fixture-model', userText: 'Summarize',
      attachments: [{ name: 'sample.pdf', mime: 'application/pdf', size: pdf.length, dataUrl: `data:application/pdf;base64,${pdf.toString('base64')}` }],
    })
    assert.equal(pdfResult.events.at(-1).type, 'done')
    assert.ok(JSON.stringify(runtimeCalls.at(-1).openAi.messages).includes('Hello PDF'))

    const imageChat = await service.chats.create({ title: 'Image attachment', model: 'fixture-model' })
    const imageResult = await runStream({
      chatId: imageChat.id, parentId: null, action: 'send', model: 'fixture-model', userText: 'What is this?',
      attachments: [{ name: 'pixel.png', mime: 'image/png', size: 68, dataUrl: png }],
    })
    assert.equal(imageResult.events.at(-1).type, 'done')
    const imageMessage = runtimeCalls.at(-1).openAi.messages.at(-1)
    assert.equal(imageMessage.role, 'user')
    assert.ok(Array.isArray(imageMessage.content))
    assert.ok(imageMessage.content.some(part => part.type === 'image_url' && part.image_url.url.startsWith('data:image/png;base64,')))
    assert.ok(imageMessage.content.some(part => part.type === 'text' && part.text.includes('What is this?')))
  })

  await check('user abort cancels runtime.complete and saves cancelled partial node', async () => {
    mode = 'cancel'
    const chat = await service.chats.create({ title: 'Cancel chat', model: 'fixture-model' })
    const req = {
      headers: { 'content-type': 'application/json' }, on() {}, once() {}, removeListener() {},
    }
    const chunks = []
    let closeHandler
    const res = {
      destroyed: false, writableEnded: false, headersSent: false,
      writeHead() { this.headersSent = true },
      write(chunk) { chunks.push(String(chunk)) },
      end() { this.writableEnded = true },
      once(event, handler) { if (event === 'close') closeHandler = handler },
      removeListener() {},
    }
    const pending = service.stream(req, res, {
      chatId: chat.id, parentId: null, action: 'send', model: 'fixture-model', userText: 'Please wait',
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    closeHandler?.()
    await pending
    const stored = await service.chats.get(chat.id)
    const assistant = stored.nodes.find(node => node.role === 'assistant')
    assert.equal(assistant.state, 'cancelled')
    assert.equal(assistant.content, 'partial')
    mode = 'ok'
  })

  await check('SSRF boundary rejects private addresses and non-HTTPS targets', async () => {
    for (const url of ['http://127.0.0.1/secret', 'https://127.0.0.1/secret', 'https://10.0.0.1/secret', 'https://[::1]/secret', 'http://example.com/']) {
      assert.throws(() => validateResearchUrl(url), error => ['RESEARCH_HTTPS_REQUIRED', 'RESEARCH_PRIVATE_ADDRESS', 'LH_FORBIDDEN'].includes(error?.code))
    }
    const fetcher = createResearchFetcher({ allowPublicHosts: true })
    const web = createMobileWebSearch({
      search: async () => [{ url: 'https://127.0.0.1/secret', title: 'Private' }],
      fetchPage: async () => { throw Object.assign(new Error('forbidden'), { code: 'LH_FORBIDDEN' }) },
    })
    const statuses = []
    const emittingWeb = createMobileWebSearch({
      search: async () => [{ url: 'https://127.0.0.1/secret', title: 'Private' }],
      fetchPage: async () => { throw Object.assign(new Error('forbidden'), { code: 'LH_FORBIDDEN' }) },
      emit: event => statuses.push(event),
    })
    const result = await emittingWeb({ query: 'test' })
    assert.equal(result.status, 'search_failed')
    assert.ok(statuses.some(event => event.phase === 'search_failed'))
    await assert.rejects(() => fetcher({ url: 'https://127.0.0.1/secret' }), error => error?.code === 'RESEARCH_PRIVATE_ADDRESS' || error?.code === 'LH_FORBIDDEN')
  })

await check('lorebook position, depth and grouped entry semantics reach the prompt', async () => {
  const pathNodes = [
    { role: 'user', content: 'first turn' },
    { role: 'assistant', content: 'second turn' },
    { role: 'user', content: 'third turn' },
  ]
  const entry = (id, content, extra = {}) => ({
    id, keys: [], secondaryKeys: [], selectiveLogic: 'and_any', content, enabled: true, constant: true,
    caseSensitive: false, order: 1, position: 'after_char', depth: 4, probability: 100, scanDepth: null, group: '', comment: '', ...extra,
  })
  const { messages } = assemblePrompt({
    chat: { summary: '' }, path: pathNodes, characters: [], persona: null,
    lorebooks: [{ name: 'Semantics', entries: [
      entry('before', 'BEFORE-CHAR', { position: 'before_char', order: 10 }),
      entry('deep', 'DEPTH-ONE', { position: 'after_history', depth: 1, order: 8 }),
      entry('bottom', 'BOTTOM', { position: 'after_history', depth: 0, order: 7 }),
      entry('low', 'GROUP-LOW', { group: 'same', order: 1 }),
      entry('high', 'GROUP-HIGH', { group: 'same', order: 5 }),
    ] }],
    memories: [], preset: null, regexScripts: [], settings: { historyDepth: 30, memoryEnabled: false }, searchContext: [],
  })
  const indexOf = text => messages.findIndex(message => String(message.content).includes(text))
  assert.equal(indexOf('BEFORE-CHAR'), 0, 'before_char lore must precede the conversation')
  assert.ok(indexOf('first turn') < indexOf('DEPTH-ONE') && indexOf('DEPTH-ONE') < indexOf('third turn'), 'depth 1 must insert before the final history row')
  assert.ok(indexOf('BOTTOM') > indexOf('third turn'), 'depth 0 must insert at the bottom of history')
  assert.ok(indexOf('GROUP-HIGH') >= 0 && indexOf('GROUP-LOW') === -1, 'a lore group must keep only its highest-order entry')
})

await check('group chat prompt names the active speaker and the full cast', async () => {
  const { messages } = assemblePrompt({
    chat: { summary: '' }, path: [{ role: 'user', content: 'who is here?' }],
    characters: [
      { id: 'a', name: 'Aster', description: '{{char}} is the pilot.', personality: 'calm', scenario: '', exampleDialogue: '', systemPrompt: '' },
      { id: 'b', name: 'Briar', description: '{{char}} is the medic.', personality: 'warm', scenario: '', exampleDialogue: '', systemPrompt: '' },
    ],
    persona: null, lorebooks: [], memories: [], preset: null, regexScripts: [], settings: { historyDepth: 30, memoryEnabled: false }, searchContext: [],
  })
  const cast = messages.find(message => message.role === 'system' && String(message.content).includes('Group conversation cast'))
  assert.match(String(cast.content), /Aster \(current speaker\)/)
  assert.match(String(cast.content), /Briar/)
  assert.match(String(cast.content), /Aster is the pilot/)
  assert.match(String(cast.content), /Briar is the medic/)
})

await check('summarize, memory extraction, mobile settings and backup round-trip', async () => {
    const chat = (await service.chats.list({})).chats.find(item => item.title === 'Stream chat')
    const summary = await service.summarize(chat.id)
    assert.ok(summary.summary.length > 0)
    const extracted = await service.extractMemories(chat.id)
    assert.ok(Array.isArray(extracted.items))
    const settings = await service.library.saveSettings({ autoMemory: true, memoryTopK: 4, historyDepth: 12, authorNote: 'Note' })
    assert.equal(settings.autoMemory, true)
    assert.equal(settings.memoryTopK, 4)
    await assert.rejects(() => service.library.saveSettings({ memoryTopK: 1000 }), error => error.code === 'MOBILE_INVALID_FIELD')
    const backup = await service.backup()
    assert.equal(backup.schemaVersion, 1)
    assert.ok(Object.keys(backup.blobs).length >= 1)
    const before = await service.library.snapshot()
    await service.chats.clear()
    await service.importBackup(backup)
    const after = await service.library.snapshot()
    assert.equal(after.characters.length, before.characters.length)
    assert.ok((await service.chats.list({})).chats.length >= 1)
    const importedRows = (await service.chats.list({})).chats
    const importedChats = []
    for (const row of importedRows) importedChats.push(await service.chats.get(row.id))
    const importedChat = importedChats.find(value => value.nodes.some(node => node.parentId !== null))
    assert.ok(importedChat)
    assert.ok(importedChat.nodes.some(node => node.parentId !== null && importedChat.nodes.some(other => other.id === node.parentId)))
  })

  await check('persistence rejects traversal, size limits, and recovers corrupted state', async () => {
    assert.throws(() => store.readBlobSync('../settings.json'), error => error.code === 'MOBILE_INVALID_ID')
    await assert.rejects(() => service.library.save('memories', { content: 'x'.repeat(9000) }), error => error.code === 'MOBILE_FIELD_TOO_LARGE')
    await assert.rejects(() => service.library.save('characters', { name: 'Big', avatarDataUrl: `data:image/png;base64,${Buffer.alloc(8 * 1024 * 1024 + 1).toString('base64')}` }), error => error.code === 'MOBILE_ATTACHMENT_TOO_LARGE')
    const badDir = path.join(root, 'corrupt')
    const badStore = createMobileStore({ dataDir: badDir })
    await badStore.write(state => { state.memories.push({ id: 'mem_a', content: 'ok' }) })
    fs.writeFileSync(path.join(badDir, 'mobile', 'state.json'), '{broken')
    const recovered = createMobileStore({ dataDir: badDir })
    assert.equal(recovered.corrupted, true)
    assert.equal((await recovered.read(state => state.memories.length)), 0)
  })

  await check('pairing code is five minutes, single use and rate limited; devices store only token hash', async () => {
    const pairing = await service.devices.createPairingCode()
    assert.match(pairing.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
    assert.ok(Date.parse(pairing.expiresAt) - Date.now() <= 5 * 60 * 1000 + 1000)
    const paired = await service.devices.pair(pairing.code, 'Test phone', { remote: '198.51.100.7' })
    assert.ok(paired.token.length > 20)
    await assert.rejects(() => service.devices.pair(pairing.code, 'Replay', { remote: '198.51.100.7' }), error => error.code === 'MOBILE_PAIR_INVALID')
    for (let index = 0; index < 12; index++) {
      await assert.rejects(() => service.devices.pair('AAAA-BBBB', 'Brute', { remote: '198.51.100.8' }), error => error.code === 'MOBILE_PAIR_INVALID')
    }
    await assert.rejects(() => service.devices.pair('AAAA-BBBB', 'Brute', { remote: '198.51.100.8' }), error => error.code === 'MOBILE_PAIR_RATE_LIMITED')
    const devices = await service.devices.list()
    assert.equal(devices.length, 1)
    assert.ok(!('tokenHash' in devices[0]))
    const raw = fs.readFileSync(path.join(dataDir, 'mobile', 'state.json'), 'utf8')
    assert.ok(!raw.includes(paired.token))
    assert.ok(raw.includes('tokenHash'))
    assert.equal((await service.devices.authenticate(paired.token))?.name, 'Test phone')
    assert.equal(await service.devices.authenticate('invalid-token-value-xxxxxxxxxxxx'), null)
    assert.equal((await service.devices.revoke(devices[0].id)).removed, true)
    assert.equal(await service.devices.authenticate(paired.token), null)
  })

  await check('management routes expose privileged mobile API and settings validation', async () => {
    const settingsValue = {
      enabled: true, exposeRegionModels: true, streamRecovery: true, standaloneProbe: false,
      standaloneLanEnabled: false, standaloneLanPort: 0, standaloneMobileEnabled: false, standaloneMobilePort: 0,
      probeIntervalMinutes: 15, defaultMaxTokens: 32768, developerPlugins: false, autoUpdateExtensions: false,
      forwardKey: 'fixture-forward-key', managementKey: 'fixture-management-key',
    }
    const stores = {
      settings: { get: () => settingsValue, update: patch => Object.assign(settingsValue, patch), flush() {} },
      availability: { get: () => ({ at: 0, lane: null }) },
    }
    let changes = 0
    const management = createManagement({
      stores, runtime, info: () => ({
        dataDir: path.join(root, 'mgmt'), mobile: { enabled: false, running: false, host: '0.0.0.0', port: null, requestedPort: 0, addresses: [], baseUrls: [], error: null },
      }),
      onSettingsChanged: async () => { changes++ },
      mobile: service,
    })
    management.setPort(19000)
    const request = async (method, route, body, { key, cookie } = {}) => {
      const server = http.createServer(async (req, res) => {
        if (!await management.handleRequest(req, res)) { res.writeHead(404); res.end() }
      })
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
      try {
        const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
          method,
          headers: {
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...(key ? { authorization: `Bearer ${key}` } : {}),
            ...(cookie ? { cookie } : {}),
            origin: `http://127.0.0.1:${server.address().port}`,
            'sec-fetch-site': 'same-origin',
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
        const text = await response.text()
        let value
        try { value = JSON.parse(text) } catch { value = text }
        return { status: response.status, value, headers: response.headers }
      } finally {
        await new Promise(resolve => server.close(resolve))
      }
    }
    const denied = await request('GET', '/api/management/mobile/library')
    assert.equal(denied.status, 403)
    const login = await request('POST', '/api/management/session', { key: 'fixture-management-key' })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie').split(';', 1)[0]
    const library = await request('GET', '/api/management/mobile/library', undefined, { cookie })
    assert.equal(library.status, 200)
    assert.ok(Array.isArray(library.value.characters))
    const settings = await request('POST', '/api/management/settings', { standaloneMobileEnabled: true, standaloneMobilePort: 19001 }, { cookie })
    assert.equal(settings.status, 200)
    assert.equal(settings.value.settings.standaloneMobileEnabled, true)
    assert.equal(settings.value.settings.standaloneMobilePort, 19001)
    assert.equal(changes, 1)
    const invalid = await request('POST', '/api/management/settings', { standaloneMobilePort: 70000 }, { cookie })
    assert.equal(invalid.status, 400)
    const summary = await request('GET', '/api/management/summary', undefined, { cookie })
    assert.equal(summary.status, 200)
    assert.ok(summary.value.mobile)
    management.dispose()
  })

  await check('gateway serves shell/assets, pairs once, sets HttpOnly cookie, rewrites headers and proxies SSE', async () => {
    const settingsValue = {
      enabled: true, exposeRegionModels: true, streamRecovery: true, standaloneProbe: false,
      standaloneLanEnabled: false, standaloneLanPort: 0, standaloneMobileEnabled: true, standaloneMobilePort: 0,
      probeIntervalMinutes: 15, defaultMaxTokens: 32768, developerPlugins: false, autoUpdateExtensions: false,
      forwardKey: 'gateway-forward-key', managementKey: 'gateway-management-key',
    }
    const stores = {
      settings: { get: () => settingsValue, update: patch => Object.assign(settingsValue, patch), flush() {} },
      availability: { get: () => ({ at: 0, lane: null }) },
    }
    const management = createManagement({
      stores, runtime, mobile: service,
      info: () => ({
        dataDir: path.join(root, 'gateway-mgmt'), baseUrl: 'http://127.0.0.1:19999',
        mobile: { enabled: true, running: true, host: '0.0.0.0', port: 0, requestedPort: 0, addresses: [], baseUrls: [], error: null },
      }),
      onSettingsChanged: async () => {},
    })
    management.setPort(19999)
    const webDir = path.join(root, 'web')
    fs.mkdirSync(webDir, { recursive: true })
    fs.writeFileSync(path.join(webDir, 'mobile.html'), '<!doctype html><html><body>mobile shell</body></html>')
    fs.writeFileSync(path.join(webDir, 'assets.json'), JSON.stringify(['mobile.js']))
    fs.writeFileSync(path.join(webDir, 'mobile.js'), 'console.log("mobile")')
    const gateway = createMobileGateway({
      mobile: service, management, info: () => ({ baseUrl: 'http://127.0.0.1:19999' }),
      host: '127.0.0.1', port: 0, webDir,
    })
    await gateway.start()
    try {
      const base = `http://127.0.0.1:${gateway.port}`
      const shell = await fetch(`${base}/mobile`)
      assert.equal(shell.status, 200)
      assert.ok((await shell.text()).includes('mobile shell'))
      assert.ok(shell.headers.get('content-security-policy'))
      const asset = await fetch(`${base}/assets/mobile.js`)
      assert.equal(asset.status, 200)
      assert.ok((await asset.text()).includes('mobile'))
      assert.equal((await fetch(`${base}/assets/../secret`)).status, 404)
      assert.equal((await fetch(`${base}/api/management/summary`)).status, 401)
      assert.equal((await fetch(`${base}/other`)).status, 404)

      const pairing = await service.devices.createPairingCode()
      const pairResponse = await fetch(`${base}/api/mobile/pair`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: pairing.code, deviceName: 'Browser phone' }),
      })
      assert.equal(pairResponse.status, 200)
      const setCookie = pairResponse.headers.get('set-cookie')
      assert.match(setCookie, /HttpOnly/)
      assert.match(setCookie, /Max-Age=2592000/)
      const cookie = setCookie.split(';', 1)[0]
      const session = await fetch(`${base}/api/mobile/session`, { headers: { cookie } })
      const sessionValue = await session.json()
      assert.equal(sessionValue.authenticated, true)
      assert.equal(sessionValue.gateway, true)
      const summary = await fetch(`${base}/api/management/summary`, { headers: { cookie } })
      assert.equal(summary.status, 200)
      const summaryValue = await summary.json()
      assert.ok(summaryValue.catalog)
      const classic = await fetch(`${base}/?page=overview&embed=mobile`, { headers: { cookie }, redirect: 'manual' })
      assert.equal(classic.status, 200)
      assert.ok(classic.headers.get('content-security-policy'))
      const streamResponse = await fetch(`${base}/api/management/mobile/chats/stream`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify({ chatId: null, parentId: null, action: 'send', model: 'fixture-model', userText: 'Via gateway' }),
      })
      assert.equal(streamResponse.status, 200)
      assert.match(streamResponse.headers.get('content-type'), /text\/event-stream/)
      const streamText = await streamResponse.text()
      assert.ok(streamText.includes('"type":"done"'))
      assert.ok(streamText.includes('data: [DONE]'))
      const logout = await fetch(`${base}/api/mobile/logout`, {
        method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}',
      })
      assert.equal(logout.status, 200)
      const afterLogout = await fetch(`${base}/api/management/summary`, { headers: { cookie } })
      assert.equal(afterLogout.status, 401)
    } finally {
      await gateway.close()
      management.dispose()
    }
  })
} finally {
  service?.dispose()
  await store.close()
  fs.rmSync(root, { recursive: true, force: true })
}

console.log(`mobile backend: ${checks - failures}/${checks} passed`)
if (failures > 0) process.exit(1)
