import crypto from 'node:crypto'
import {
  assertChatTree, applyChatPatch, chatPath, createChatRecord, normalizeCharacter, normalizeLorebook, normalizeMemory,
  normalizeMobileSettings, normalizeNode, normalizePersona, normalizePreset, normalizeRegexScript, normalizeSources,
} from './entities.mjs'
import { applyOutputRegex, assemblePrompt, attachmentContent, MAX_ATTACHMENT_TOTAL_CHARS } from './prompt.mjs'
import { createMobileWebSearch } from './web.mjs'
import {
  assertId, boundedString, boundedStringArray, dataUrlToBlob, isPlainObject, mobileError, newId, MAX_BLOB_BYTES,
} from './store.mjs'

const STREAM_BODY_LIMIT = 24 * 1024 * 1024
const DEFAULT_STREAM_TIMEOUT_MS = 180_000

function normalizeBase64Image(bytes, mime) {
  return `data:${mime};base64,${bytes.toString('base64')}`
}

function cleanSearchQuery(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)
}

function localTitle(text, fallback = 'New Chat') {
  const cleaned = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!cleaned) return fallback
  const points = Array.from(cleaned)
  return points.length > 48 ? `${points.slice(0, 48).join('')}…` : cleaned
}

function localSummary(path) {
  const rows = (Array.isArray(path) ? path : []).filter(node => node.role === 'user' || node.role === 'assistant')
  if (!rows.length) return ''
  const userRows = rows.filter(node => node.role === 'user').slice(-8)
  const tail = rows.slice(-6)
  const parts = []
  if (userRows.length) {
    parts.push('User topics and preferences:')
    for (const node of userRows) {
      const value = String(node.content ?? '').replace(/\s+/g, ' ').trim()
      if (value) parts.push(`- ${Array.from(value).slice(0, 220).join('')}`)
    }
  }
  if (tail.length) {
    parts.push('Recent conversation:')
    for (const node of tail) {
      const value = String(node.content ?? '').replace(/\s+/g, ' ').trim()
      if (value) parts.push(`${node.role === 'assistant' ? 'Assistant' : 'User'}: ${Array.from(value).slice(0, 260).join('')}`)
    }
  }
  return Array.from(parts.join('\n')).slice(0, 4000).join('')
}

function memoryKeywords(text) {
  return [...new Set(String(text ?? '').toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])]
    .filter(token => token.length <= 40)
    .slice(0, 10)
}

function fallbackMemoryRows(chatId, path, characterId = null) {
  const userRows = (Array.isArray(path) ? path : []).filter(node => node.role === 'user').slice(-16)
  const durablePattern = /(?:记住|请记得|我叫|我是|我喜欢|我讨厌|我不喜欢|我的|remember|my name|i am|i'm|i like|i prefer|i hate|i dislike|my )/iu
  const rows = []
  for (const node of userRows) {
    const sentences = String(node.content ?? '')
      .split(/[\n。！？!?]+/u)
      .map(value => value.replace(/\s+/g, ' ').trim())
      .filter(value => value.length >= 8 && value.length <= 800)
    const preferred = sentences.filter(value => durablePattern.test(value))
    const selected = preferred.length ? preferred : sentences.slice(-2)
    for (const sentence of selected) {
      rows.push({
        content: sentence,
        type: durablePattern.test(sentence) ? 'preference' : 'event',
        keywords: memoryKeywords(sentence),
        importance: preferred.length ? 70 : 45,
        sourceChatId: chatId,
        sourceNodeIds: [node.id],
        characterId: node.characterId ?? characterId,
        pinned: false,
        archived: false,
      })
    }
  }
  if (!rows.length) {
    const last = [...(Array.isArray(path) ? path : [])].reverse().find(node => node.role === 'assistant')
    const content = String(last?.content ?? '').replace(/\s+/g, ' ').trim()
    if (content.length >= 8) {
      rows.push({
        content: Array.from(content).slice(0, 800).join(''),
        type: 'event', keywords: memoryKeywords(content), importance: 40,
        sourceChatId: chatId, sourceNodeIds: [last.id], characterId: last.characterId ?? characterId,
        pinned: false, archived: false,
      })
    }
  }
  return [...new Map(rows.map(row => [row.content, row])).values()].slice(0, 12)
}

function parseMemoryJson(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return []
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw)?.[1]?.trim()
  const candidate = fenced ?? (/\[[\s\S]*\]/.exec(raw)?.[0] ?? '')
  if (!candidate) return []
  try {
    const value = JSON.parse(candidate)
    return Array.isArray(value) ? value : []
  } catch { return [] }
}

function normalizeStreamInput(body) {
  if (!isPlainObject(body)) throw mobileError(400, 'MOBILE_INVALID_REQUEST', 'Request body must be an object')
  const action = ['send', 'regenerate', 'continue'].includes(body.action) ? body.action : 'send'
  if (typeof body.model !== 'string' || !body.model.trim() || body.model.length > 300) {
    throw mobileError(400, 'MOBILE_MODEL_REQUIRED', 'A model id is required')
  }
  const chatId = body.chatId === null || body.chatId === undefined ? null : assertId(body.chatId, 'chatId')
  const parentId = body.parentId === null || body.parentId === undefined ? null : assertId(body.parentId, 'parentId')
  const userText = body.userText === undefined ? '' : boundedString(body.userText, 'userText', 128000)
  if (action === 'send' && userText.trim() === '' && !(Array.isArray(body.attachments) && body.attachments.length > 0)) {
    throw mobileError(400, 'MOBILE_EMPTY_MESSAGE', 'A message or attachment is required')
  }
  if (body.attachments !== undefined && !Array.isArray(body.attachments)) throw mobileError(400, 'MOBILE_INVALID_ATTACHMENT', 'attachments must be an array')
  const attachments = (body.attachments ?? []).slice(0, 16).map((entry, index) => {
    if (!isPlainObject(entry)) throw mobileError(400, 'MOBILE_INVALID_ATTACHMENT', `attachments[${index}] must be an object`)
    return {
      name: boundedString(entry.name ?? `attachment-${index + 1}`, 'attachment.name', 240, { trim: true }),
      mime: boundedString(entry.mime ?? '', 'attachment.mime', 128, { optional: true }),
      size: Number.isFinite(entry.size) ? Math.trunc(entry.size) : 0,
      dataUrl: boundedString(entry.dataUrl, 'attachment.dataUrl', 24 * 1024 * 1024),
    }
  })
  const options = isPlainObject(body.options) ? body.options : {}
  const overrides = isPlainObject(body.overrides) ? body.overrides : {}
  return {
    chatId, parentId, action, model: body.model.trim(), userText, attachments,
    options: {
      thinking: options.thinking === true,
      search: options.search === true,
      reasoningEffort: typeof options.reasoningEffort === 'string' && options.reasoningEffort.length <= 32 ? options.reasoningEffort : undefined,
      temperature: Number.isFinite(options.temperature) ? Math.max(0, Math.min(2, options.temperature)) : undefined,
      maxTokens: Number.isFinite(options.maxTokens) ? Math.max(16, Math.min(131072, Math.trunc(options.maxTokens))) : undefined,
    },
    overrides,
  }
}

function writeSse(res, payload) {
  if (res.destroyed || res.writableEnded) return
  res.write(`data: ${JSON.stringify(payload)}\n\n`)
}

export function createMobileService({
  store, runtime, info, onPairingCode, now = () => Date.now(), searchFactory = createMobileWebSearch,
}) {
  if (!store) throw new TypeError('createMobileService requires a mobile store')
  const activeStreams = new Map()
  const timers = new Set()
  const pairingCodes = new Map()
  const pairingAttempts = new Map()
  const pairingLocks = new Set()
  const DEVICE_TTL_MS = 30 * 24 * 60 * 60 * 1000
  const PAIRING_TTL_MS = 5 * 60 * 1000
  const later = (fn, ms) => {
    const timer = setTimeout(() => { timers.delete(timer); fn() }, ms)
    timer.unref?.()
    timers.add(timer)
    return timer
  }
  const findIn = (state, collection, id) => {
    assertId(id)
    return state[collection].find(item => item.id === id)
  }
  const requireIn = (state, collection, id) => {
    const item = findIn(state, collection, id)
    if (!item) throw mobileError(404, 'MOBILE_NOT_FOUND', `${collection.slice(0, -1)} not found`)
    return item
  }
  const resolveBlobUrl = id => id ? `/api/management/mobile/blobs/${id}` : null
  const decorateCharacter = character => character
    ? { ...character, ...(character.avatarBlobId ? { avatarUrl: resolveBlobUrl(character.avatarBlobId) } : {}) } : character
  const decoratePersona = persona => persona
    ? { ...persona, ...(persona.avatarBlobId ? { avatarUrl: resolveBlobUrl(persona.avatarBlobId) } : {}) } : persona
  const storeAvatar = (store, dataUrl) => {
    const parsed = dataUrlToBlob(dataUrl, { maxBytes: MAX_BLOB_BYTES })
    if (!parsed.mime.startsWith('image/')) throw mobileError(415, 'MOBILE_UNSUPPORTED_ATTACHMENT', 'Avatar must be an image')
    return store.putBlobSync(parsed.bytes, { name: 'avatar', mime: parsed.mime })
  }
  const tokenHash = token => crypto.createHash('sha256').update(String(token)).digest('hex')
  const randomCode = () => {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
    let value = ''
    for (const byte of crypto.randomBytes(8)) value += alphabet[byte % alphabet.length]
    return `${value.slice(0, 4)}-${value.slice(4, 8)}`
  }
  const prunePairing = current => {
    for (const [code, record] of pairingCodes) {
      if (record.expiresAt <= current) pairingCodes.delete(code)
    }
    for (const [key, record] of pairingAttempts) {
      if (record.resetAt <= current) pairingAttempts.delete(key)
    }
  }
  const publicDevice = device => ({
    id: device.id, name: device.name, createdAt: device.createdAt,
    lastSeenAt: device.lastSeenAt, expiresAt: device.expiresAt,
  })
  const devices = {
    async list() {
      return store.read(state => state.devices.map(publicDevice))
    },
    async createPairingCode() {
      const current = now()
      prunePairing(current)
      if (pairingCodes.size >= 8) {
        const oldest = [...pairingCodes.entries()].sort((left, right) => left[1].expiresAt - right[1].expiresAt)[0]
        if (oldest) pairingCodes.delete(oldest[0])
      }
      const code = randomCode()
      const record = { codeHash: tokenHash(code), expiresAt: current + PAIRING_TTL_MS, used: false }
      pairingCodes.set(code, record)
      const urls = Array.isArray(info?.()?.mobile?.baseUrls) ? info().mobile.baseUrls : []
      onPairingCode?.(code, record.expiresAt)
      return { code, expiresAt: new Date(record.expiresAt).toISOString(), urls }
    },
    async pair(code, deviceName, { remote = 'unknown' } = {}) {
      const current = now()
      prunePairing(current)
      const key = String(remote).slice(0, 120)
      const attempts = pairingAttempts.get(key)
      if (attempts && attempts.count >= 12) {
        throw mobileError(429, 'MOBILE_PAIR_RATE_LIMITED', 'Too many pairing attempts; try again later', { 'retry-after': '300' })
      }
      const normalized = String(code ?? '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
      const supplied = [...pairingCodes.entries()].find(([raw, record]) =>
        raw.replace(/-/g, '') === normalized && !record.used && record.expiresAt > current)
      if (!supplied) {
        const next = attempts && attempts.resetAt > current ? attempts : { count: 0, resetAt: current + 300_000 }
        next.count++
        pairingAttempts.set(key, next)
        throw mobileError(401, 'MOBILE_PAIR_INVALID', 'Pairing code is invalid or expired')
      }
      const [raw, record] = supplied
      if (pairingLocks.has(raw)) throw mobileError(409, 'MOBILE_PAIR_IN_PROGRESS', 'Pairing code is already being redeemed')
      pairingLocks.add(raw)
      try {
        const latest = pairingCodes.get(raw)
        if (!latest || latest.used || latest.expiresAt <= now()) throw mobileError(401, 'MOBILE_PAIR_INVALID', 'Pairing code is invalid or expired')
        latest.used = true
        pairingCodes.delete(raw)
      } finally {
        pairingLocks.delete(raw)
      }
      const name = boundedString(deviceName ?? 'Mobile device', 'deviceName', 64, { optional: true, trim: true }).trim() || 'Mobile device'
      const token = crypto.randomBytes(32).toString('base64url')
      const timestamp = new Date(current).toISOString()
      const device = {
        id: newId('dev'),
        name,
        tokenHash: tokenHash(token),
        createdAt: timestamp,
        lastSeenAt: timestamp,
        expiresAt: new Date(current + DEVICE_TTL_MS).toISOString(),
      }
      await store.write(state => {
        state.devices = state.devices.filter(entry => Date.parse(entry.expiresAt) > current)
        state.devices.push(device)
        if (state.devices.length > 64) state.devices.splice(0, state.devices.length - 64)
      })
      return { device: publicDevice(device), token }
    },
    async authenticate(token, { touch = true } = {}) {
      if (typeof token !== 'string' || token.length < 20 || token.length > 200) return null
      const hash = tokenHash(token)
      return store.write(state => {
        const device = state.devices.find(entry => {
          if (typeof entry.tokenHash !== 'string' || entry.tokenHash.length !== hash.length) return false
          return crypto.timingSafeEqual(Buffer.from(entry.tokenHash), Buffer.from(hash))
        })
        if (!device) return null
        const current = now()
        if (Date.parse(device.expiresAt) <= current) {
          state.devices = state.devices.filter(entry => entry.id !== device.id)
          return null
        }
        if (touch) {
          const lastSeen = Date.parse(device.lastSeenAt)
          const expiry = Date.parse(device.expiresAt)
          if (!Number.isFinite(lastSeen) || current - lastSeen > 60_000 || expiry - current < DEVICE_TTL_MS - 60_000) {
            device.lastSeenAt = new Date(current).toISOString()
            device.expiresAt = new Date(current + DEVICE_TTL_MS).toISOString()
          }
        }
        return publicDevice(device)
      })
    },
    async revoke(id) {
      assertId(id)
      return store.write(state => {
        const before = state.devices.length
        state.devices = state.devices.filter(device => device.id !== id)
        return { removed: state.devices.length !== before }
      })
    },
  }

  const library = {
    async snapshot() {
      return store.read(state => {
        const stats = store.blobStats()
        return {
          characters: state.characters.map(item => decorateCharacter(item)),
          personas: state.personas.map(item => decoratePersona(item)),
          lorebooks: state.lorebooks,
          memories: state.memories,
          presets: state.presets,
          regexScripts: state.regexScripts,
          settings: state.settings,
          storage: { blobs: stats.count, bytes: stats.bytes, quotaBytes: store.blobQuotaBytes },
        }
      })
    },
    async settings() {
      return store.read(state => state.settings)
    },
    async saveSettings(patch) {
      return store.write(state => {
        state.settings = normalizeMobileSettings(patch, state.settings, new Date(now()).toISOString())
        return state.settings
      })
    },
    async save(collection, input) {
      if (!['characters', 'personas', 'lorebooks', 'memories', 'presets', 'regexScripts'].includes(collection)) {
        throw mobileError(404, 'MOBILE_NOT_FOUND', 'Unknown library collection')
      }
      const id = input?.id === undefined ? null : assertId(input.id, 'id')
      const body = isPlainObject(input) ? input : null
      if (!body) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'Library item must be an object')
      let avatar
      if ((collection === 'characters' || collection === 'personas') && typeof body.avatarDataUrl === 'string' && body.avatarDataUrl !== '') {
        avatar = storeAvatar(store, body.avatarDataUrl)
      }
      return store.write(state => {
        const existing = id ? findIn(state, collection, id) : undefined
        if (id && !existing) throw mobileError(404, 'MOBILE_NOT_FOUND', 'Library item not found')
        const source = { ...body }
        delete source.avatarDataUrl
        delete source.avatarUrl
        if (avatar !== undefined) source.avatarBlobId = avatar.id
        else if (body.avatarDataUrl === null) source.avatarBlobId = null
        const timestamp = new Date(now()).toISOString()
        let item
        if (collection === 'characters') item = normalizeCharacter(source, existing, timestamp)
        else if (collection === 'personas') item = normalizePersona(source, existing, timestamp)
        else if (collection === 'lorebooks') item = normalizeLorebook(source, existing, timestamp)
        else if (collection === 'memories') item = normalizeMemory(source, existing, timestamp)
        else if (collection === 'presets') item = normalizePreset(source, existing, timestamp)
        else item = normalizeRegexScript(source, existing, timestamp)
        if (!existing) state[collection].push(item)
        else state[collection][state[collection].findIndex(entry => entry.id === id)] = item
        if (collection === 'characters' && item.favorite === true) {
          for (const entry of state.characters) if (entry.id !== item.id && entry.favorite) entry.favorite = false
        }
        if ((collection === 'characters' || collection === 'personas' || collection === 'presets') && item.default === true) {
          for (const entry of state[collection]) if (entry.id !== item.id && entry.default) entry.default = false
        }
        if (collection === 'characters') return { item: decorateCharacter(item), value: decorateCharacter(item) }
        if (collection === 'personas') return { item: decoratePersona(item), value: decoratePersona(item) }
        return { item, value: item }
      })
    },
    async remove(collection, id) {
      if (!['characters', 'personas', 'lorebooks', 'memories', 'presets', 'regexScripts'].includes(collection)) {
        throw mobileError(404, 'MOBILE_NOT_FOUND', 'Unknown library collection')
      }
      return store.write(state => {
        const index = state[collection].findIndex(item => item.id === id)
        if (index === -1) return { removed: false }
        const removedItem = state[collection][index]
        state[collection].splice(index, 1)
        const blobId = collection === 'characters' || collection === 'personas' ? removedItem.avatarBlobId : null
        if (blobId && !state.characters.some(item => item.avatarBlobId === blobId)
          && !state.personas.some(item => item.avatarBlobId === blobId)
          && !state.chats.some(chat => chat.nodes.some(node => (node.attachments ?? []).some(attachment => attachment.id === blobId)))) {
          try { store.removeBlobSync(blobId) } catch { /* orphan cleanup is best effort */ }
        }
        return { removed: true }
      })
    },
  }

  const chats = {
    async list({ q = '', archived, pinned } = {}) {
      const query = String(q ?? '').trim().toLowerCase().slice(0, 200)
      return store.read(state => {
        const rows = state.chats
          .filter(chat => archived === undefined ? chat.archived !== true : chat.archived === archived)
          .filter(chat => pinned === undefined ? true : chat.pinned === pinned)
          .filter(chat => {
            if (!query) return true
            if (chat.title.toLowerCase().includes(query)) return true
            return chat.nodes.some(node => String(node.content ?? '').toLowerCase().includes(query))
          })
          .map(chat => {
            const leaf = chat.nodes.find(node => node.id === chat.activeLeafId) ?? chat.nodes.at(-1)
            const preview = String(leaf?.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 160)
            return {
              id: chat.id, title: chat.title, preview, updatedAt: chat.updatedAt, lastMessageAt: chat.lastMessageAt,
              model: chat.model, characterId: chat.characterId, characterIds: chat.characterIds,
              pinned: chat.pinned, archived: chat.archived, folderId: chat.folderId, tags: chat.tags,
              messageCount: chat.nodes.length,
            }
          })
          .sort((left, right) => Number(right.pinned) - Number(left.pinned) || Date.parse(right.lastMessageAt) - Date.parse(left.lastMessageAt))
        return { chats: rows }
      })
    },
    async create(input) {
      return store.write(state => {
        const chat = createChatRecord(input, store, new Date(now()).toISOString())
        if (input?.initialGreeting) {
          const character = chat.characterId ? state.characters.find(item => item.id === chat.characterId) : null
          const greeting = character?.firstMessage || state.characters.find(item => item.default)?.firstMessage || ''
          if (greeting) {
            const timestamp = new Date(now()).toISOString()
            const node = normalizeNode({
              parentId: null, role: 'assistant', content: greeting, characterId: character?.id ?? null,
              model: null, state: 'done',
            }, undefined, store, timestamp)
            chat.nodes.push(node)
            chat.activeLeafId = node.id
          }
        }
        state.chats.push(chat)
        return chat
      })
    },
    async get(id) {
      return store.read(state => structuredClone(requireIn(state, 'chats', id)))
    },
    async patch(id, patch) {
      return store.write(state => {
        const index = state.chats.findIndex(chat => chat.id === id)
        if (index === -1) throw mobileError(404, 'MOBILE_NOT_FOUND', 'Chat not found')
        const next = applyChatPatch(state.chats[index], patch, new Date(now()).toISOString())
        state.chats[index] = next
        return next
      })
    },
    async remove(id) {
      return store.write(state => {
        const index = state.chats.findIndex(chat => chat.id === id)
        if (index === -1) return { removed: false }
        state.chats.splice(index, 1)
        return { removed: true }
      })
    },
    async clear() {
      return store.write(state => {
        const removed = state.chats.length
        state.chats = []
        return { removed }
      })
    },
    async patchNode(chatId, nodeId, patch) {
      return store.write(state => {
        const chat = requireIn(state, 'chats', chatId)
        const index = chat.nodes.findIndex(node => node.id === nodeId)
        if (index === -1) throw mobileError(404, 'MOBILE_NOT_FOUND', 'Message node not found')
        if (!isPlainObject(patch)) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'Node patch must be an object')
        const source = {}
        for (const key of ['content', 'reasoning', 'state']) if (patch[key] !== undefined) source[key] = patch[key]
        const next = normalizeNode(source, chat.nodes[index], store, new Date(now()).toISOString())
        chat.nodes[index] = next
        chat.updatedAt = next.updatedAt
        return chat
      })
    },
    async deleteNode(chatId, nodeId) {
      return store.write(state => {
        const chat = requireIn(state, 'chats', chatId)
        if (!chat.nodes.some(node => node.id === nodeId)) throw mobileError(404, 'MOBILE_NOT_FOUND', 'Message node not found')
        const removed = new Set([nodeId])
        let changed = true
        while (changed) {
          changed = false
          for (const node of chat.nodes) {
            if (node.parentId !== null && removed.has(node.parentId) && !removed.has(node.id)) {
              removed.add(node.id)
              changed = true
            }
          }
        }
        chat.nodes = chat.nodes.filter(node => !removed.has(node.id))
        if (chat.activeLeafId !== null && removed.has(chat.activeLeafId)) {
          chat.activeLeafId = chat.nodes.filter(node => !removed.has(node.id)).at(-1)?.id ?? null
        }
        chat.updatedAt = new Date(now()).toISOString()
        return chat
      })
    },
  }

  function resolveBindings(state, chat, overrides) {
    const merged = { ...chat, ...Object.fromEntries(Object.entries(overrides ?? {}).filter(([, value]) => value !== undefined)) }
    const characterIds = Array.isArray(merged.characterIds) && merged.characterIds.length
      ? merged.characterIds
      : merged.characterId ? [merged.characterId] : []
    const characters = characterIds.map(id => state.characters.find(item => item.id === id)).filter(Boolean)
    if (!characters.length && merged.characterId) {
      const found = state.characters.find(item => item.id === merged.characterId)
      if (found) characters.push(found)
    }
    const persona = merged.personaId ? state.personas.find(item => item.id === merged.personaId) ?? null : null
    const lorebooks = (merged.lorebookIds ?? []).map(id => state.lorebooks.find(item => item.id === id)).filter(Boolean)
    const preset = merged.presetId ? state.presets.find(item => item.id === merged.presetId) ?? null : null
    const regexScripts = Array.isArray(merged.regexScriptIds) && merged.regexScriptIds.length
      ? merged.regexScriptIds.map(id => state.regexScripts.find(item => item.id === id)).filter(Boolean)
      : preset?.regexScripts ?? []
    return { characterIds, characters, persona, lorebooks, preset, regexScripts, merged }
  }

  async function runStream(req, res, body) {
    const input = normalizeStreamInput(body)
    const requestController = new AbortController()
    const streamHandle = { abort: () => requestController.abort() }
    activeStreams.set(streamHandle, streamHandle)
    const timeout = later(() => requestController.abort(mobileError(504, 'MOBILE_STREAM_TIMEOUT', 'Generation timed out')), DEFAULT_STREAM_TIMEOUT_MS)
    let aborted = false
    const abort = () => { aborted = true; requestController.abort() }
    req.once('aborted', abort)
    res.once('close', abort)
    const cleanup = () => {
      clearTimeout(timeout)
      activeStreams.delete(streamHandle)
      req.removeListener('aborted', abort)
      res.removeListener('close', abort)
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    const emit = payload => {
      if (!aborted) writeSse(res, payload)
    }
    let chatId = input.chatId
    let titleValue = ''
    let userNode = null
    let assistantNode = null
    let chat
    let parentPath = []
    let bindings
    let text = ''
    let reasoning = ''
    const attachments = []
    try {
      for (const attachment of input.attachments) {
        const parsed = dataUrlToBlob(attachment.dataUrl, { maxBytes: MAX_BLOB_BYTES })
        const ref = store.putBlobSync(parsed.bytes, { name: attachment.name, mime: parsed.mime })
        attachments.push(ref)
      }
      const timestamp = new Date(now()).toISOString()
      await store.write(state => {
        if (!chatId) {
          if (input.action !== 'send') throw mobileError(400, 'MOBILE_CHAT_REQUIRED', 'A chat is required for this action')
          const created = createChatRecord({ model: input.model, ...input.overrides }, store, timestamp)
          state.chats.push(created)
          chatId = created.id
        }
        const current = state.chats.find(entry => entry.id === chatId)
        if (!current) throw mobileError(404, 'MOBILE_NOT_FOUND', 'Chat not found')
        if (input.parentId !== null && !current.nodes.some(node => node.id === input.parentId)) {
          throw mobileError(404, 'MOBILE_NOT_FOUND', 'Parent message not found')
        }
        const bound = resolveBindings(state, current, input.overrides)
        const requestedParent = input.parentId !== null ? input.parentId : current.activeLeafId
        const requestedNode = requestedParent === null ? null : current.nodes.find(node => node.id === requestedParent)
        const regenerateFromAssistant = input.action === 'regenerate' && requestedNode?.role === 'assistant'
        const parentId = regenerateFromAssistant ? requestedNode.parentId : requestedParent
        if (input.action === 'send') {
          userNode = normalizeNode({
            parentId: requestedParent, role: 'user', content: input.userText, attachments, model: input.model, state: 'done',
          }, undefined, store, timestamp)
          current.nodes.push(userNode)
          parentPath = chatPath(current, userNode.id)
        } else {
          if (parentId === null) throw mobileError(400, 'MOBILE_EMPTY_CHAT', 'Chat has no message to continue from')
          if (input.action === 'continue' && input.userText.trim()) {
            userNode = normalizeNode({ parentId, role: 'user', content: input.userText, model: input.model, state: 'done' }, undefined, store, timestamp)
            current.nodes.push(userNode)
            parentPath = chatPath(current, userNode.id)
          } else {
            parentPath = chatPath(current, regenerateFromAssistant ? requestedNode.parentId : requestedParent)
          }
        }
        const activeCharacters = bound.characters.length ? bound.characters : [null]
        const assistantCount = current.nodes.filter(node => node.role === 'assistant' && node.id !== assistantNode?.id).length
        const character = activeCharacters[assistantCount % activeCharacters.length] ?? activeCharacters[0]
        assistantNode = normalizeNode({
          parentId: input.action === 'send' ? userNode.id
            : input.action === 'continue' ? parentPath.at(-1)?.id ?? null
              : parentId,
          role: 'assistant', content: '', reasoning: '', model: input.model, characterId: character?.id ?? null,
          reasoningEffort: input.options.reasoningEffort ?? current.reasoningEffort ?? null, state: 'streaming',
        }, undefined, store, timestamp)
        current.nodes.push(assistantNode)
        current.activeLeafId = assistantNode.id
        current.updatedAt = timestamp
        current.lastMessageAt = timestamp
        current.model = input.model
        chat = structuredClone(current)
        bindings = bound
        return { current, character }
      })
      const initialTitle = chat.title && chat.title !== 'New Chat' ? chat.title
        : localTitle(input.userText || parentPath.find(node => node.role === 'user')?.content || 'New Chat')
      titleValue = initialTitle
      if (chat.title === 'New Chat') {
        await store.write(state => {
          const current = state.chats.find(entry => entry.id === chatId)
          if (current && current.title === 'New Chat') current.title = initialTitle
        })
        chat.title = initialTitle
      }
      emit({ type: 'start', chatId, userNode, assistantNode, title: chat.title })
      let searchResult = { sources: [], status: 'ok' }
      if (input.options.search) {
        const query = cleanSearchQuery(input.userText || parentPath.at(-1)?.content || chat.title)
        try {
          const runSearch = searchFactory({ emit, signal: requestController.signal })
          searchResult = await runSearch({ query, signal: requestController.signal })
        } catch (error) {
          if (requestController.signal.aborted) throw error
          emit({ type: 'status', phase: 'search_failed', message: 'Web search was unavailable; answering without it' })
          searchResult = { sources: [], status: 'search_failed', message: 'Web search was unavailable; answering without it' }
        }
        if (aborted || requestController.signal.aborted) throw mobileError(499, 'MOBILE_CANCELLED', 'Generation was cancelled')
      }
      emit({ type: 'status', phase: 'thinking' })
      const activeCharacters = bindings.characters.length ? bindings.characters : [null]
      const character = activeCharacters[(chat.nodes.filter(node => node.role === 'assistant' && node.id !== assistantNode.id).length) % activeCharacters.length] ?? activeCharacters[0]
      if (character && assistantNode.characterId !== character.id) {
        await store.write(state => {
          const current = state.chats.find(entry => entry.id === chatId)
          const node = current?.nodes.find(entry => entry.id === assistantNode.id)
          if (node) node.characterId = character.id
        })
        assistantNode.characterId = character.id
      }
      const promptPath = input.action === 'regenerate' && parentPath.at(-1)?.role === 'assistant' ? parentPath.slice(0, -1) : parentPath
      const effectiveReasoning = input.options.reasoningEffort ?? chat?.reasoningEffort ?? bindings.preset?.reasoningEffort
      const promptAttachments = []
      let remainingAttachmentChars = MAX_ATTACHMENT_TOTAL_CHARS
      for (const node of promptPath) {
        if (node.role !== 'user' || !node.attachments?.length) continue
        for (const attachment of node.attachments) {
          const mime = String(attachment.mime ?? '').toLowerCase()
          const office = /\.(?:docx|xlsx|pptx)$/i.test(String(attachment.name ?? ''))
          if (!attachment?.id || !mime.startsWith('text') && mime !== 'application/pdf' && !office) continue
          try {
            const blob = store.readBlobSync(attachment.id)
            const text = attachmentContent(attachment, blob.bytes, remainingAttachmentChars)
            if (!text) continue
            remainingAttachmentChars = Math.max(0, remainingAttachmentChars - text.length)
            promptAttachments.push({ nodeId: node.id, name: attachment.name, text })
          } catch { /* missing attachments stay visible in the transcript */ }
        }
      }
      const promptImages = []
      const activeModel = runtime.state?.().catalog?.find?.(row => row.id === input.model)
        ?? runtime.publicModelRows?.().find?.(row => row.id === input.model)
      const supportsVision = activeModel?.vision === true
        || activeModel?.visionEvidence === true
        || activeModel?.capabilities?.includes?.('vision') === true
      if (supportsVision) {
        for (const node of promptPath) {
          if (node.role !== 'user' || !node.attachments?.length) continue
          for (const attachment of node.attachments) {
            if (!attachment?.id || !String(attachment.mime ?? '').startsWith('image/')) continue
            if (promptImages.length >= 4) break
            try {
              const blob = store.readBlobSync(attachment.id)
              promptImages.push({
                nodeId: node.id,
                name: attachment.name,
                dataUrl: normalizeBase64Image(blob.bytes, attachment.mime),
              })
            } catch { /* missing images do not break text replies */ }
          }
          if (promptImages.length >= 4) break
        }
      }
      const assembled = assemblePrompt({
        chat: { ...chat, activeLeafId: assistantNode.id },
        path: promptPath,
        characters: character ? [character, ...bindings.characters.filter(member => member.id !== character.id)] : bindings.characters,
        persona: bindings.persona,
        lorebooks: bindings.lorebooks,
        memories: (await store.read(state => state.memories)),
        preset: bindings.preset,
        regexScripts: bindings.regexScripts,
        settings: await store.read(state => state.settings),
        reasoningEffort: effectiveReasoning,
        searchContext: searchResult.sources,
        attachments: promptAttachments,
        images: promptImages,
      })
      const prompt = assembled.messages
      const maxTokens = input.options.maxTokens ?? bindings.preset?.maxTokens ?? 2048
      const temperature = input.options.temperature ?? bindings.preset?.temperature ?? 0.7
      const openAi = {
        model: input.model,
        messages: prompt,
        temperature,
        top_p: bindings.preset?.topP ?? 0.95,
        max_tokens: maxTokens,
        ...(assembled.reasoningEffort && assembled.reasoningEffort !== 'off' ? { reasoning_effort: assembled.reasoningEffort } : {}),
        stream: true,
      }
      const outcome = await runtime.complete({ model: input.model, openAi, chat: true, signal: requestController.signal }, chunk => {
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
          text += chunk.text
          emit({ type: 'delta', content: chunk.text })
        } else if (chunk?.type === 'reasoning-delta' && typeof chunk.text === 'string') {
          if (input.options.thinking) reasoning += chunk.text
          emit({ type: 'delta', reasoning: input.options.thinking ? chunk.text : undefined })
        } else if (chunk?.type === 'usage') {
          const usage = {
            input: chunk.usage?.input_tokens ?? chunk.usage?.prompt_tokens,
            output: chunk.usage?.output_tokens ?? chunk.usage?.completion_tokens,
            reasoning: chunk.usage?.reasoning_tokens,
            total: chunk.usage?.total_tokens,
          }
          emit({ type: 'usage', ...usage })
        }
      })
      if (aborted || requestController.signal.aborted) throw mobileError(499, 'MOBILE_CANCELLED', 'Generation was cancelled')
      if (outcome?.error !== undefined && !text.trim()) {
        throw mobileError(502, 'MOBILE_UPSTREAM_ERROR', String(outcome.error).slice(0, 500))
      }
      const finalText = applyOutputRegex(text || outcome?.text || '', bindings.regexScripts)
      const finalReasoning = input.options.thinking ? (reasoning || outcome?.reasoning || '') : ''
      const finishedAt = new Date(now()).toISOString()
      const finalNode = await store.write(state => {
        const current = requireIn(state, 'chats', chatId)
        const node = current.nodes.find(entry => entry.id === assistantNode.id)
        if (!node) throw mobileError(404, 'MOBILE_NOT_FOUND', 'Assistant node disappeared')
        node.content = finalText
        node.reasoning = finalReasoning
        node.sources = normalizeSources(searchResult.sources)
        node.state = 'done'
        node.updatedAt = finishedAt
        if (outcome?.usage) {
          const usage = {
            input: outcome.usage.input_tokens ?? outcome.usage.prompt_tokens,
            output: outcome.usage.output_tokens ?? outcome.usage.completion_tokens,
            reasoning: outcome.usage.reasoning_tokens,
            total: outcome.usage.total_tokens,
          }
          if (Object.values(usage).some(Number.isFinite)) node.usage = Object.fromEntries(Object.entries(usage).filter(([, value]) => Number.isFinite(value)))
        }
        current.updatedAt = finishedAt
        current.lastMessageAt = finishedAt
        current.activeLeafId = node.id
        if (current.title === 'New Chat') current.title = localTitle(finalText || input.userText || 'New Chat')
        titleValue = current.title
        return structuredClone(node)
      })
      emit({ type: 'done', nodeId: finalNode.id, chatId, title: titleValue, activeLeafId: finalNode.id, updatedAt: finishedAt })
      const autoMemory = (await store.read(state => state.settings)).autoMemory === true
      if (autoMemory) {
        const memorySource = userNode ? [userNode] : parentPath.filter(node => node.role === 'user').slice(-2)
        const candidates = fallbackMemoryRows(chatId, memorySource, assistantNode.characterId).slice(0, 3)
        void store.write(state => {
          for (const candidate of candidates) {
            if (state.memories.some(memory => memory.content === candidate.content)) continue
            state.memories.push(normalizeMemory(candidate, undefined, finishedAt))
          }
        }).catch(() => {})
      }
    } catch (error) {
      const code = error?.code === 'MOBILE_CANCELLED' || aborted || requestController.signal.aborted ? 'MOBILE_CANCELLED' : error?.code ?? 'MOBILE_STREAM_FAILED'
      const message = error?.message ?? 'Generation failed'
      try {
        if (chatId && assistantNode) {
          const status = code === 'MOBILE_CANCELLED' ? 'cancelled' : 'error'
          const partial = await store.write(state => {
            const current = state.chats.find(entry => entry.id === chatId)
            const node = current?.nodes.find(entry => entry.id === assistantNode.id)
            if (!node) return null
            node.state = status
            node.content = applyOutputRegex(text, bindings?.regexScripts ?? [])
            node.reasoning = input.options.thinking ? reasoning : ''
            node.error = status === 'error' ? { code: String(code).slice(0, 80), message: String(message).slice(0, 1000) } : null
            node.updatedAt = new Date(now()).toISOString()
            current.updatedAt = node.updatedAt
            current.activeLeafId = node.id
            return structuredClone(node)
          })
          if (partial) {
            emit({ type: 'error', code, message, nodeId: partial.id })
            if (status === 'cancelled') emit({ type: 'done', nodeId: partial.id, chatId, activeLeafId: partial.id, updatedAt: partial.updatedAt })
          }
        } else {
          emit({ type: 'error', code, message })
        }
      } catch { /* stream may already be closed */ }
    } finally {
      cleanup()
      if (!res.writableEnded && !res.destroyed) {
        res.write('data: [DONE]\n\n')
        res.end()
      }
    }
  }

  async function auxiliaryModel(preferred) {
    if (!runtime || typeof runtime.complete !== 'function') return ''
    const settings = await store.read(state => state.settings)
    let rows = []
    try {
      rows = typeof runtime.publicModelRows === 'function' ? runtime.publicModelRows() : []
    } catch { rows = [] }
    const ids = new Set(Array.isArray(rows) ? rows.map(row => row?.id).filter(Boolean) : [])
    for (const candidate of [preferred, settings.defaultModel, [...ids][0]]) {
      if (typeof candidate === 'string' && candidate && (!ids.size || ids.has(candidate))) return candidate
    }
    return ''
  }

  async function auxiliaryText(model, messages, { maxTokens = 800, signal } = {}) {
    if (!model || !runtime || typeof runtime.complete !== 'function') return ''
    const outcome = await runtime.complete({
      model,
      chat: true,
      signal,
      openAi: { model, messages, temperature: 0.2, max_tokens: maxTokens },
    })
    return typeof outcome?.text === 'string' ? outcome.text.trim() : ''
  }

  async function summarize(chatId, signal) {
    const chat = await chats.get(chatId)
    const path = chatPath(chat, chat.activeLeafId)
    const rows = path.filter(node => node.role !== 'system').slice(-60)
    const transcript = rows
      .map(node => `${node.role === 'assistant' ? 'Assistant' : 'User'}: ${String(node.content ?? '').slice(0, 2400)}`).join('\n')
    if (!transcript.trim()) throw mobileError(400, 'MOBILE_EMPTY_CHAT', 'Chat has no messages to summarize')
    let summary = ''
    try {
      const model = await auxiliaryModel(chat.model)
      const generated = await auxiliaryText(model, [
        {
          role: 'system',
          content: 'Summarize this conversation into a compact long-term memory. Preserve names, stable facts, user preferences, decisions, promises, and unresolved questions. Do not invent details. Output plain text, at most 1800 characters. Keep the conversation language.',
        },
        { role: 'user', content: transcript },
      ], { maxTokens: 900, signal })
      if (generated.length >= 8) summary = Array.from(generated).slice(0, 4000).join('')
    } catch (error) {
      if (signal?.aborted) throw mobileError(499, 'MOBILE_CANCELLED', 'Summary was cancelled')
    }
    if (!summary) summary = localSummary(path)
    return store.write(state => {
      const current = requireIn(state, 'chats', chatId)
      current.summary = summary
      current.summaryUpdatedAt = new Date(now()).toISOString()
      current.updatedAt = current.summaryUpdatedAt
      return { chat: structuredClone(current), summary }
    })
  }

  async function extractMemories(chatId) {
    const chat = await chats.get(chatId)
    const path = chatPath(chat, chat.activeLeafId)
    const sourceNodes = path.filter(node => node.role === 'user' || node.role === 'assistant').slice(-40)
    let rows = []
    try {
      const transcript = sourceNodes.map(node =>
        `${node.role === 'assistant' ? 'Assistant' : 'User'}: ${String(node.content ?? '').slice(0, 1800)}`).join('\n')
      const model = await auxiliaryModel(chat.model)
      const generated = await auxiliaryText(model, [
        {
          role: 'system',
          content: 'Extract only durable memories worth remembering across future chats: stable facts, preferences, relationships, goals, events, or decisions. Ignore transient chatter and assistant guesses. Return a JSON array only, max 12 items. Each item: {"type":"fact|preference|event|relation|other","content":"one concise statement","keywords":["2-8 keywords"],"importance":0-100}. Write memory content in the conversation language.',
        },
        { role: 'user', content: transcript },
      ], { maxTokens: 1400 })
      const allowedTypes = new Set(['fact', 'preference', 'event', 'relation', 'other'])
      rows = parseMemoryJson(generated).map(item => {
        if (!isPlainObject(item) || typeof item.content !== 'string') return null
        const content = item.content.replace(/\s+/g, ' ').trim().slice(0, 800)
        if (content.length < 6) return null
        const keywords = Array.isArray(item.keywords)
          ? [...new Set(item.keywords.map(value => String(value).trim().toLowerCase()).filter(Boolean))].slice(0, 10)
          : memoryKeywords(content)
        return {
          content,
          type: allowedTypes.has(item.type) ? item.type : 'fact',
          keywords,
          importance: Number.isFinite(Number(item.importance)) ? Math.max(0, Math.min(100, Math.trunc(Number(item.importance)))) : 60,
          sourceChatId: chatId,
          sourceNodeIds: sourceNodes.slice(-4).map(node => node.id),
          characterId: sourceNodes.at(-1)?.characterId ?? chat.characterId ?? null,
          pinned: false, archived: false,
        }
      }).filter(Boolean).slice(0, 12)
    } catch { rows = [] }
    if (!rows.length) {
      rows = fallbackMemoryRows(chatId, sourceNodes, chat.characterId ?? null).slice(0, 32)
    }
    const unique = [...new Map(rows.map(row => [row.content, row])).values()].slice(0, 32)
    return store.write(state => {
      const items = []
      for (const row of unique) {
        if (state.memories.some(memory => memory.content === row.content)) continue
        const item = normalizeMemory(row, undefined, new Date(now()).toISOString())
        state.memories.push(item)
        items.push(item)
      }
      return { items }
    })
  }

  async function backup() {
    const state = await store.read(value => value)
    const blobIds = new Set()
    for (const character of state.characters) if (character.avatarBlobId) blobIds.add(character.avatarBlobId)
    for (const persona of state.personas) if (persona.avatarBlobId) blobIds.add(persona.avatarBlobId)
    for (const chat of state.chats) for (const node of chat.nodes) for (const attachment of node.attachments ?? []) blobIds.add(attachment.id)
    const { devices, ...rest } = state
    return { schemaVersion: 1, exportedAt: new Date(now()).toISOString(), ...rest, blobs: store.exportBlobs(blobIds) }
  }

  async function importBackup(input) {
    if (!isPlainObject(input) || input.schemaVersion !== 1) throw mobileError(400, 'MOBILE_INVALID_BACKUP', 'Backup schemaVersion must be 1')
    const collections = ['characters', 'personas', 'lorebooks', 'memories', 'presets', 'regexScripts', 'chats']
    for (const key of collections) if (input[key] !== undefined && !Array.isArray(input[key])) throw mobileError(400, 'MOBILE_INVALID_BACKUP', `${key} must be an array`)
    if (input.blobs !== undefined && !isPlainObject(input.blobs)) throw mobileError(400, 'MOBILE_INVALID_BACKUP', 'blobs must be an object')
    for (const [id, blob] of Object.entries(input.blobs ?? {})) {
      if (!/^[a-f0-9]{64}$/.test(id) || !isPlainObject(blob) || typeof blob.dataBase64 !== 'string') {
        throw mobileError(400, 'MOBILE_INVALID_BACKUP', 'Invalid blob in backup')
      }
      const bytes = Buffer.from(blob.dataBase64, 'base64')
      if (bytes.length > MAX_BLOB_BYTES) throw mobileError(413, 'MOBILE_BLOB_TOO_LARGE', 'Backup blob is too large')
      const saved = store.putBlobSync(bytes, { name: blob.name, mime: blob.mime })
      if (saved.id !== id) throw mobileError(400, 'MOBILE_INVALID_BACKUP', 'Backup blob digest does not match its id')
    }
    const imported = {}
    await store.write(state => {
      const timestamp = new Date(now()).toISOString()
      const replace = (key, normalize) => {
        const rows = Array.isArray(input[key]) ? input[key] : []
        const existing = new Map(state[key].map(item => [item.id, item]))
        const next = []
        for (const row of rows) {
          if (!isPlainObject(row) || typeof row.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(row.id)) {
            throw mobileError(400, 'MOBILE_INVALID_BACKUP', `Invalid ${key} entry`)
          }
          if (next.some(item => item.id === row.id)) throw mobileError(400, 'MOBILE_DUPLICATE_ID', `Duplicate ${key} id`)
          const normalized = normalize(row, existing.get(row.id), timestamp)
          normalized.id = row.id
          next.push(normalized)
        }
        state[key] = next
        imported[key] = next.length
      }
      replace('characters', normalizeCharacter)
      replace('personas', normalizePersona)
      replace('lorebooks', normalizeLorebook)
      replace('memories', normalizeMemory)
      replace('presets', normalizePreset)
      replace('regexScripts', normalizeRegexScript)
      const existingChats = new Map(state.chats.map(chat => [chat.id, chat]))
      const nextChats = []
      for (const raw of input.chats ?? []) {
        if (!isPlainObject(raw) || typeof raw.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(raw.id)) {
          throw mobileError(400, 'MOBILE_INVALID_BACKUP', 'Invalid chat entry')
        }
        if (nextChats.some(chat => chat.id === raw.id)) throw mobileError(400, 'MOBILE_DUPLICATE_ID', 'Duplicate chat id')
        const existing = existingChats.get(raw.id)
        const nodes = Array.isArray(raw.nodes)
          ? raw.nodes.map(node => {
              const existingNode = isPlainObject(node) && typeof node.id === 'string'
                ? { id: node.id, createdAt: typeof node.createdAt === 'string' ? node.createdAt : timestamp }
                : undefined
              return normalizeNode(node, existingNode, store, timestamp)
            })
          : []
        if (nodes.length > 5000) throw mobileError(413, 'MOBILE_BACKUP_TOO_LARGE', 'Chat has too many nodes')
        const chat = createChatRecord({ ...raw, id: raw.id }, store, timestamp)
        chat.id = raw.id
        chat.nodes = nodes
        chat.activeLeafId = raw.activeLeafId ?? nodes.at(-1)?.id ?? null
        chat.title = typeof raw.title === 'string' && raw.title ? raw.title.slice(0, 200) : 'New Chat'
        chat.createdAt = existing?.createdAt ?? chat.createdAt
        chat.updatedAt = timestamp
        chat.summary = typeof raw.summary === 'string' ? raw.summary.slice(0, 4000) : ''
        chat.summaryUpdatedAt = typeof raw.summaryUpdatedAt === 'string' ? raw.summaryUpdatedAt : null
        chat.pinned = raw.pinned === true
        chat.archived = raw.archived === true
        assertChatTree(chat)
        nextChats.push(chat)
      }
      state.chats = nextChats
      imported.chats = nextChats.length
      if (input.settings !== undefined) {
        state.settings = normalizeMobileSettings(input.settings, state.settings, timestamp)
      }
    })
    return { ok: true, imported }
  }

  return {
    library, chats, devices,
    stream: runStream,
    summarize,
    extractMemories,
    backup,
    importBackup,
    blob(id) {
      const blob = store.readBlobSync(id)
      return { bytes: blob.bytes, size: blob.size, mime: store.readBlobMetaSync(id).mime ?? 'application/octet-stream' }
    },
    status() {
      const state = store.snapshot()
      return { store: { corrupted: store.corrupted, chats: state.chats.length, blobs: store.blobStats() }, activeStreams: activeStreams.size }
    },
    dispose() {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      for (const controller of activeStreams.values()) controller.abort?.()
      activeStreams.clear()
    },
  }
}
