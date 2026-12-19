import { createBM25Index, tokenize } from '../../local-hub/retrieval/bm25.mjs'
import { chatPath } from './entities.mjs'
import { inflateRawSync, inflateSync } from 'node:zlib'

const MAX_PROMPT_BYTES = 512 * 1024
const MAX_PROMPT_WITH_MEDIA_BYTES = 12 * 1024 * 1024
const MAX_ATTACHMENT_TEXT_CHARS = 18000
export const MAX_ATTACHMENT_TOTAL_CHARS = 48000

function readZipEntry(buffer, wanted) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) return null
  let end = buffer.length - 22
  while (end >= 0 && buffer.readUInt32LE(end) !== 0x06054b50) end--
  if (end < 0) return null
  const count = buffer.readUInt16LE(end + 10)
  let offset = buffer.readUInt32LE(end + 16)
  for (let index = 0; index < count && offset + 46 <= buffer.length; index++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break
    const method = buffer.readUInt16LE(offset + 10)
    const compressedSize = buffer.readUInt32LE(offset + 20)
    const uncompressedSize = buffer.readUInt32LE(offset + 24)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const localOffset = buffer.readUInt32LE(offset + 42)
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8')
    if (name === wanted) {
      if ((method !== 0 && method !== 8) || uncompressedSize > 2 * 1024 * 1024 || localOffset + 30 > buffer.length) return null
      const localNameLength = buffer.readUInt16LE(localOffset + 26)
      const localExtraLength = buffer.readUInt16LE(localOffset + 28)
      const dataStart = localOffset + 30 + localNameLength + localExtraLength
      if (dataStart + compressedSize > buffer.length) return null
      const data = buffer.subarray(dataStart, dataStart + compressedSize)
      try {
        const bytes = method === 0 ? data : inflateRawSync(data, { maxOutputLength: 2 * 1024 * 1024 })
        return bytes.toString('utf8')
      } catch { return null }
    }
    offset += 46 + nameLength + extraLength + commentLength
  }
  return null
}

function officeText(buffer) {
  const entries = []
  const document = readZipEntry(buffer, 'word/document.xml')
  const strings = readZipEntry(buffer, 'xl/sharedStrings.xml')
  if (document) entries.push(document)
  if (strings) entries.push(strings)
  for (let index = 1; index <= 64; index++) {
    const slide = readZipEntry(buffer, `ppt/slides/slide${index}.xml`)
    if (!slide) break
    entries.push(slide)
  }
  if (!entries.length) return ''
  return entries.join('\n')
    .replace(/<w:tab\/>/g, '\t')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<\/a:p>/g, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/[^\S\n]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function cleanAttachmentText(value) {
  return String(value ?? '')
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .trim()
}

function truncateAttachmentText(value, limit = MAX_ATTACHMENT_TEXT_CHARS) {
  const text = cleanAttachmentText(value)
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n[Attachment truncated]`
}

function pdfLiteralText(source) {
  let output = ''
  for (let index = 0; index < source.length; index++) {
    const character = source[index]
    if (character === '\\') {
      const next = source[++index]
      if (next === 'n') output += '\n'
      else if (next === 'r') output += '\r'
      else if (next === 't') output += '\t'
      else if (next === 'b') output += '\b'
      else if (next === 'f') output += '\f'
      else if (next === '(' || next === ')' || next === '\\') output += next
      else if (next === '\n') { /* line continuation */ }
      else if (next === '\r') {
        if (source[index + 1] === '\n') index++
      } else if (next !== undefined) output += next
      continue
    }
    output += character
  }
  return output
}

export function extractPdfText(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  const raw = buffer.toString('latin1')
  if (!raw.startsWith('%PDF-')) return ''
  const chunks = [raw]
  const streamPattern = /stream\r?\n([\s\S]*?)\r?\nendstream/g
  let streamCount = 0
  let decodedBytes = 0
  for (const match of raw.matchAll(streamPattern)) {
    if (++streamCount > 128 || decodedBytes >= 2 * 1024 * 1024) break
    try {
      const inflated = inflateSync(Buffer.from(match[1], 'latin1'), { maxOutputLength: Math.max(1024, 2 * 1024 * 1024 - decodedBytes) })
      decodedBytes += inflated.length
      chunks.push(inflated.toString('latin1'))
    } catch { /* uncompressed or non-zlib stream */ }
  }
  const searchable = chunks.join('\n')
  const parts = []
  const textOperator = /\((?:\\.|[^\\()])*\)\s*Tj|\[((?:[^\][]|\\.)*)\]\s*TJ/g
  for (const match of searchable.matchAll(textOperator)) {
    if (match[1] !== undefined) {
      const pieces = []
      for (const literal of match[1].matchAll(/\((?:\\.|[^\\()])*\)/g)) {
        pieces.push(pdfLiteralText(literal[0].slice(1, -1)))
      }
      if (pieces.length) parts.push(pieces.join(''))
    } else {
      parts.push(pdfLiteralText(match[0].replace(/\)\s*Tj$/, '').slice(1)))
    }
  }
  const printable = parts.join(' ')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/[^\x09\x0A\x0D\x20-\x7E\u00A0-\uFFFF]/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return printable
}

export function attachmentContent(attachment, bytes, remaining = MAX_ATTACHMENT_TOTAL_CHARS) {
  if (!attachment || !Number.isFinite(remaining) || remaining <= 0) return ''
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  const mime = String(attachment.mime ?? '').toLowerCase()
  const limit = Math.min(MAX_ATTACHMENT_TEXT_CHARS, remaining)
  if (mime === 'text/plain' || mime === 'text/markdown' || mime === 'text/csv' || mime === 'application/json') {
    return truncateAttachmentText(buffer.toString('utf8'), limit)
  }
  if (mime === 'application/pdf') {
    return truncateAttachmentText(extractPdfText(buffer), limit)
  }
  if (/\.(?:docx|xlsx|pptx)$/i.test(String(attachment.name ?? ''))) {
    return truncateAttachmentText(officeText(buffer), limit)
  }
  return ''
}

function safeRegex(script) {
  if (!script?.enabled || script.scope !== 'output') return null
  try { return new RegExp(script.pattern, script.flags.includes('g') ? script.flags : `${script.flags}g`) } catch { return null }
}

export function applyOutputRegex(text, scripts) {
  let value = String(text ?? '')
  const ordered = (Array.isArray(scripts) ? scripts : [])
    .filter(script => script?.enabled !== false && script?.scope === 'output')
    .sort((left, right) => (left.order ?? 0) - (right.order ?? 0))
  for (const script of ordered) {
    const regex = safeRegex(script)
    if (!regex) continue
    let replacement = String(script.replacement ?? '')
    if (replacement.length > 4000) replacement = replacement.slice(0, 4000)
    try {
      let count = 0
      value = value.replace(regex, (...args) => {
        if (++count > 5000) return ''
        const match = args[0]
        let expanded = replacement
        for (let index = 1; index < args.length - 2; index++) {
          expanded = expanded.split(`$${index}`).join(String(args[index] ?? ''))
        }
        return expanded
      })
    } catch { /* a malformed replacement must not break the response */ }
    if (value.length > 256000) value = value.slice(0, 256000)
  }
  return value
}

export function applyPromptRegex(text, scripts) {
  let value = String(text ?? '')
  const ordered = (Array.isArray(scripts) ? scripts : [])
    .filter(script => script?.enabled !== false && script?.scope === 'prompt')
    .sort((left, right) => (left.order ?? 0) - (right.order ?? 0))
  for (const script of ordered) {
    try {
      const regex = new RegExp(script.pattern, script.flags)
      value = value.replace(regex, String(script.replacement ?? '').slice(0, 4000))
    } catch { /* invalid scripts are validated on write; ignore stale entries */ }
  }
  return value
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function matchesKey(text, key, caseSensitive) {
  if (!key) return false
  if (caseSensitive) return text.includes(key)
  return text.toLowerCase().includes(key.toLowerCase())
}

function loreEntryActive(entry, text) {
  if (entry.enabled === false || !entry.content.trim()) return false
  if (entry.constant) return true
  const keys = Array.isArray(entry.keys) ? entry.keys.filter(Boolean) : []
  if (keys.length === 0) return false
  const primary = keys.some(key => matchesKey(text, key, entry.caseSensitive))
  if (!primary) return false
  const secondary = Array.isArray(entry.secondaryKeys) ? entry.secondaryKeys.filter(Boolean) : []
  if (secondary.length === 0) return true
  const hits = secondary.map(key => matchesKey(text, key, entry.caseSensitive))
  if (entry.selectiveLogic === 'and_all') return hits.every(Boolean)
  if (entry.selectiveLogic === 'not_all') return !hits.every(Boolean)
  if (entry.selectiveLogic === 'not_any') return !hits.some(Boolean)
  return hits.some(Boolean)
}

function selectLore(lorebooks, path, scanDepth) {
  const recent = path.slice(-Math.max(1, scanDepth))
  const text = recent.map(node => node.content ?? '').join('\n')
  const selected = []
  for (const lorebook of lorebooks) {
    for (const entry of lorebook.entries ?? []) {
      const depth = entry.scanDepth ?? scanDepth
      const windowText = path.slice(-Math.max(1, depth)).map(node => node.content ?? '').join('\n')
      if (!loreEntryActive(entry, windowText || text)) continue
      const probability = Number.isFinite(entry.probability) ? entry.probability : 100
      if (probability < 100 && Math.random() * 100 >= probability) continue
      selected.push({ ...entry, lorebookName: lorebook.name })
    }
  }
  const ordered = selected.sort((left, right) => (right.order ?? 0) - (left.order ?? 0))
  const groups = new Set()
  return ordered.filter(entry => {
    const group = typeof entry.group === 'string' ? entry.group.trim() : ''
    if (!group) return true
    const key = group.toLocaleLowerCase()
    if (groups.has(key)) return false
    groups.add(key)
    return true
  })
}

function selectMemories(memories, path, settings, characterId) {
  if (settings?.memoryEnabled === false) return []
  const topK = Math.max(0, Math.min(32, settings?.memoryTopK ?? 6))
  const budget = Math.max(0, Math.min(64000, settings?.memoryBudget ?? 4000))
  if (topK === 0 || budget === 0) return []
  const recentUser = path.filter(node => node.role === 'user').slice(-4).map(node => node.content ?? '').join('\n')
  const tokens = tokenize(recentUser)
  const tokenSet = new Set(tokens)
  const now = Date.now()
  const candidates = memories.filter(memory => memory.archived !== true
    && (memory.characterId === null || memory.characterId === undefined || memory.characterId === characterId))
  if (!candidates.length) return []
  let keywordScores = new Map()
  if (tokenSet.size > 0) {
    try {
      const index = createBM25Index(candidates.map(memory => ({ chunkId: memory.id, text: memory.content })))
      keywordScores = new Map(index.search(recentUser).map(hit => [hit.chunkId, hit.score]))
    } catch { /* fall back to explicit keyword matches */ }
  }
  const scored = candidates.map(memory => {
    const explicit = (memory.keywords ?? []).some(keyword => tokenSet.has(String(keyword).toLowerCase()) || recentUser.toLowerCase().includes(String(keyword).toLowerCase()))
    const ageDays = Math.max(0, (now - Date.parse(memory.updatedAt ?? memory.createdAt ?? now)) / 86_400_000)
    const recency = 1 / (1 + ageDays / 14)
    const score = (memory.pinned ? 100 : 0) + (memory.importance ?? 50) * 0.6 + (keywordScores.get(memory.id) ?? 0) * 12
      + (explicit ? 12 : 0) + recency * 10
    return { memory, score }
  }).sort((left, right) => right.score - left.score || (right.memory.importance ?? 0) - (left.memory.importance ?? 0))
  const selected = []
  let used = 0
  for (const { memory } of scored) {
    if (selected.length >= topK) break
    const cost = memory.content.length + 16
    if (used + cost > budget) continue
    selected.push(memory)
    used += cost
  }
  return selected
}

function presetMessages(preset, marker, context) {
  if (!preset || !Array.isArray(preset.prompts)) return []
  return preset.prompts
    .filter(module => module.enabled !== false && module.marker === marker)
    .sort((left, right) => (left.order ?? 0) - (right.order ?? 0))
    .map(module => ({
      role: module.role,
      content: module.content
        .replaceAll('{{char}}', context.characterName)
        .replaceAll('{{user}}', context.userName)
        .replaceAll('{{summary}}', context.summary ?? '')
        .replaceAll('{{lorebook}}', context.lorebookText ?? '')
        .replaceAll('{{memory}}', context.memoryText ?? ''),
    }))
}

export function assemblePrompt({
  chat, path, characters, persona, lorebooks, memories, preset, regexScripts = [], settings, reasoningEffort, searchContext,
  attachments = [], images = [], now = Date.now(),
}) {
  const activeCharacters = characters.length ? characters : [null]
  const character = activeCharacters[0]
  const characterName = character?.name ?? 'Assistant'
  const userName = persona?.name ?? 'User'
  const historyDepth = Math.max(0, Math.min(200, preset?.historyDepth ?? settings?.historyDepth ?? 30))
  const contextBudget = Number.isFinite(preset?.maxContext) && preset.maxContext > 0
    ? Math.min(400000, Math.trunc(preset.maxContext))
    : null
  const recent = []
  if (historyDepth > 0) {
    let used = 0
    for (let index = path.length - 1; index >= 0 && recent.length < historyDepth; index--) {
      const node = path[index]
      const cost = Math.ceil(String(node.content ?? '').length / 4) + 16
      if (contextBudget !== null && recent.length > 0 && used + cost > contextBudget) break
      recent.unshift(node)
      used += cost
    }
  }
  const scanDepth = Math.max(1, Math.min(100, recent.length || 8))
  const selectedLore = selectLore(lorebooks, recent, scanDepth)
  const selectedMemory = selectMemories(memories, recent, settings, character?.id ?? null)
  const lorebookText = selectedLore.map(entry => entry.content).join('\n\n')
  const loreAt = position => selectedLore
    .filter(entry => entry.position === position)
    .map(entry => entry.content.trim())
    .filter(Boolean)
    .join('\n\n')
  const memoryText = selectedMemory.map(memory => `- ${memory.content}`).join('\n')
  const context = { characterName, userName, summary: chat.summary ?? '', lorebookText, memoryText }
  const messages = []
  const push = (role, content) => {
    const cleaned = applyPromptRegex(String(content ?? '').trim(), regexScripts)
    if (cleaned) messages.push({ role, content: cleaned })
  }
  const replacePlaceholders = text => text
    .replaceAll('{{char}}', characterName)
    .replaceAll('{{user}}', userName)
    .replaceAll('{{summary}}', chat.summary ?? '')
    .replaceAll('{{lorebook}}', lorebookText)
    .replaceAll('{{memory}}', memoryText)
  const pushLore = position => {
    const text = loreAt(position)
    if (text) push('system', `World information:\n${text}`)
  }
  pushLore('before_char')
  if (characters.length > 1) {
    const cast = characters.map((member, index) => {
      const asMember = text => String(text).replaceAll('{{char}}', member.name).replaceAll('{{user}}', userName)
      const parts = [
        `## ${member.name ?? 'Character'}${index === 0 ? ' (current speaker)' : ''}`,
        member.description && `Description: ${asMember(member.description)}`,
        member.personality && `Personality: ${asMember(member.personality)}`,
        member.scenario && `Scenario: ${asMember(member.scenario)}`,
        member.exampleDialogue && `Example dialogue:\n${asMember(member.exampleDialogue)}`,
      ].filter(Boolean)
      return parts.join('\n')
    }).join('\n\n')
    push('system', `Group conversation cast. Reply only as ${characterName}; other listed characters are present and may speak in later turns.\n\n${cast}`)
    for (const member of characters) {
      if (member.systemPrompt) {
        push('system', String(member.systemPrompt).replaceAll('{{char}}', member.name ?? characterName).replaceAll('{{user}}', userName))
      }
    }
  } else if (character) {
    const cardParts = [
      character.description && `Description: ${character.description}`,
      character.personality && `Personality: ${character.personality}`,
      character.scenario && `Scenario: ${character.scenario}`,
      character.exampleDialogue && `Example dialogue:\n${character.exampleDialogue}`,
    ].filter(Boolean)
    if (cardParts.length) push('system', replacePlaceholders(cardParts.join('\n\n')))
    if (character.systemPrompt) push('system', replacePlaceholders(character.systemPrompt))
  }
  if (persona?.description) push('system', replacePlaceholders(`User persona (${persona.name}): ${persona.description}`))
  pushLore('after_char')
  const authorNote = preset?.authorNote || settings?.authorNote || ''
  const authorNoteDepth = Number.isFinite(preset?.authorNoteDepth) ? Math.trunc(preset.authorNoteDepth) : 4
  if (chat.summary) {
    push('system', replacePlaceholders(`Conversation summary so far:\n${chat.summary}`))
    for (const module of presetMessages(preset, 'summary', context)) push(module.role, module.content)
  }
  pushLore('before_history')
  for (const module of presetMessages(preset, 'lorebook', context)) push(module.role, module.content)
  if (memoryText) {
    push('system', replacePlaceholders(`Relevant long-term memories:\n${memoryText}`))
    for (const module of presetMessages(preset, 'memory', context)) push(module.role, module.content)
  }
  for (const module of presetMessages(preset, 'chat_history', context)) push(module.role, module.content)
  if (searchContext?.length) {
    push('system', `Web search results (cite sources when relevant):\n${searchContext.map((source, index) =>
      `[${index + 1}] ${source.title}\n${source.url}\n${source.snippet ?? ''}`).join('\n\n')}`)
  }
  const historyRows = []
  let attachmentChars = 0
  for (const node of recent) {
    if (node.role === 'system') continue
    const cleaned = applyPromptRegex(String(node.content ?? '').trim(), regexScripts)
    const attachmentParts = []
    if (node.role === 'user') {
      for (const entry of attachments) {
        if (entry.nodeId !== node.id || !entry.text) continue
        const remaining = MAX_ATTACHMENT_TOTAL_CHARS - attachmentChars
        if (remaining <= 0) break
        const text = truncateAttachmentText(entry.text, Math.min(MAX_ATTACHMENT_TEXT_CHARS, remaining))
        attachmentChars += text.length
        attachmentParts.push(`### ${entry.name || 'Attachment'}\n${text}`)
      }
    }
    const content = [cleaned, attachmentParts.length ? `Attached file contents:\n\n${attachmentParts.join('\n\n')}` : '']
      .filter(Boolean).join('\n\n')
    const nodeImages = node.role === 'user'
      ? images.filter(entry => entry.nodeId === node.id && typeof entry.dataUrl === 'string' && /^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(entry.dataUrl))
      : []
    if (nodeImages.length) {
      const hasText = content.length > 0
      const last = historyRows[historyRows.length - 1]
      const compatible = last?.role === 'user' && Array.isArray(last.content)
      const imageParts = nodeImages.map(entry => ({ type: 'image_url', image_url: { url: entry.dataUrl } }))
      if (compatible && !hasText) {
        last.content.push(...imageParts)
      } else {
        historyRows.push({
          role: 'user',
          content: [
            ...(hasText ? [{ type: 'text', text: content }] : []),
            ...imageParts,
          ],
        })
      }
    } else if (content) historyRows.push({ role: node.role === 'assistant' ? 'assistant' : 'user', content })
  }
  const historyLore = new Map()
  for (const entry of selectedLore) {
    if (entry.position !== 'after_history') continue
    const text = String(entry.content ?? '').trim()
    if (!text) continue
    const depth = Math.max(0, Math.min(historyRows.length, Number.isFinite(entry.depth) ? Math.trunc(entry.depth) : 0))
    const index = historyRows.length - depth
    const rows = historyLore.get(index) ?? []
    rows.push(text)
    historyLore.set(index, rows)
  }
  for (let index = 0; index <= historyRows.length; index++) {
    const inserted = historyLore.get(index)
    if (inserted?.length) push('system', `World information:\n${inserted.join('\n\n')}`)
    if (authorNote && index === Math.max(0, historyRows.length - authorNoteDepth)) {
      push('system', replacePlaceholders(authorNote))
    }
    if (index < historyRows.length) {
      const row = historyRows[index]
      if (row.content) messages.push(row)
    }
  }
  if (character?.postHistoryInstructions) {
    push('system', replacePlaceholders(character.postHistoryInstructions))
  }
  if (!messages.length) messages.push({ role: 'user', content: replacePlaceholders('Hello') })
  let bytes = Buffer.byteLength(JSON.stringify(messages), 'utf8')
  const hasMedia = () => messages.some(message => Array.isArray(message.content))
  while (messages.length > 1) {
    const limit = hasMedia() ? MAX_PROMPT_WITH_MEDIA_BYTES : MAX_PROMPT_BYTES
    if (bytes <= limit) break
    let index = messages.findIndex(message => message.role !== 'system' && !Array.isArray(message.content))
    if (index === -1 && bytes > MAX_PROMPT_WITH_MEDIA_BYTES) index = messages.findIndex(message => message.role !== 'system')
    if (index === -1) break
    messages.splice(index, 1)
    bytes = Buffer.byteLength(JSON.stringify(messages), 'utf8')
  }
  if (bytes > (hasMedia() ? MAX_PROMPT_WITH_MEDIA_BYTES : MAX_PROMPT_BYTES)) {
    throw Object.assign(new Error('Prompt exceeds the mobile context limit'), { statusCode: 413, code: 'MOBILE_PROMPT_TOO_LARGE' })
  }
  return { messages, character, activeCharacters, selectedLore, selectedMemory, reasoningEffort }
}

export function branchMessages(chat, leafId) {
  return chatPath(chat, leafId)
}
