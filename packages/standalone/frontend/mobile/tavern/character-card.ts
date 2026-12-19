import type { CharacterCard, CharacterInput } from '../types'

const MAX_FILE_BYTES = 16 * 1024 * 1024
const MAX_CARD_BYTES = 2 * 1024 * 1024
const MAX_BLOB_BYTES = 8 * 1024 * 1024
const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])

const LIMITS = {
  name: 200,
  tagline: 500,
  description: 32000,
  personality: 16000,
  scenario: 16000,
  firstMessage: 32000,
  systemPrompt: 32000,
  postHistoryInstructions: 16000,
  exampleDialogue: 32000,
  creatorNotes: 16000,
  creator: 200,
  characterVersion: 100,
} as const

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true })

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
  }
  return btoa(binary)
}

function base64ToBytes(value: string): Uint8Array {
  const normalized = value.replace(/\s+/g, '')
  if (!normalized || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized) || normalized.length % 4 !== 0) {
    throw new Error('角色卡 Base64 数据无效')
  }
  const binary = atob(normalized)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
  return bytes
}

function readText(value: unknown, field: keyof typeof LIMITS, required = false): string {
  if (value === undefined || value === null) {
    if (required) throw new Error(`角色卡缺少必填字段：${field}`)
    return ''
  }
  if (typeof value !== 'string') throw new Error(`角色卡字段 ${field} 必须是文本`)
  if (value.length > LIMITS[field]) throw new Error(`角色卡字段 ${field} 超出长度限制`)
  return value
}

function readStringArray(value: unknown, field: string, maxItems: number, maxLength: number): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error(`角色卡字段 ${field} 必须是数组`)
  if (value.length > maxItems) throw new Error(`角色卡字段 ${field} 条目过多`)
  return value.map((item, index) => {
    if (typeof item !== 'string') throw new Error(`角色卡字段 ${field}[${index}] 必须是文本`)
    if (item.length > maxLength) throw new Error(`角色卡字段 ${field}[${index}] 超出长度限制`)
    return item
  })
}

function sanitizeExtensions(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {}
  if (!isRecord(value)) throw new Error('角色卡 extensions 必须是对象')
  const seen = new WeakSet<object>()
  const walk = (input: unknown, depth: number): unknown => {
    if (depth > 8) throw new Error('角色卡 extensions 嵌套过深')
    if (input === null || typeof input !== 'object') {
      if (typeof input === 'string' && input.length > 16000) throw new Error('角色卡 extensions 文本过长')
      return input
    }
    if (seen.has(input)) throw new Error('角色卡 extensions 含有循环引用')
    seen.add(input)
    if (Array.isArray(input)) {
      if (input.length > 1024) throw new Error('角色卡 extensions 数组过大')
      return input.map(item => walk(item, depth + 1))
    }
    if (!isRecord(input)) throw new Error('角色卡 extensions 含有不支持的值')
    const result: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(input)) {
      if (key === '__proto__' || key === 'prototype' || key === 'constructor') {
        throw new Error('角色卡 extensions 含有禁用字段')
      }
      result[key] = walk(entry, depth + 1)
    }
    return result
  }
  const clean = walk(value, 0) as Record<string, unknown>
  if (JSON.stringify(clean).length > 64 * 1024) throw new Error('角色卡 extensions 过大')
  return clean
}

function pick(source: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (source[key] !== undefined) return source[key]
  }
  return undefined
}

export function parseCharacterCardObject(raw: unknown): CharacterInput {
  if (!isRecord(raw)) throw new Error('角色卡根节点必须是对象')
  const nested = isRecord(raw.data) ? raw.data : null
  const source = nested ?? raw
  const rawSpec = typeof raw.spec === 'string' ? raw.spec : ''
  const specVersion = typeof raw.spec_version === 'string' ? raw.spec_version : ''
  const hasV2Envelope = rawSpec === 'chara_card_v2' || rawSpec === 'chara_card_v3' || nested !== null
  const nestedSpec = nested && typeof nested.spec === 'string' ? nested.spec : ''
  const spec: CharacterInput['spec'] = rawSpec === 'chara_card_v2'
    ? 'chara_card_v2'
    : rawSpec === 'chara_card_v3' || nestedSpec === 'chara_card_v3' || specVersion.startsWith('3')
      ? 'chara_card_v3'
      : hasV2Envelope
        ? 'chara_card_v2'
        : 'ofm_mobile'
  const extensions = sanitizeExtensions(source.extensions ?? source.extension)
  const taglineFallback = typeof extensions.ofm_tagline === 'string' ? extensions.ofm_tagline : ''
  const name = readText(pick(source, 'name'), 'name', true).trim()
  if (!name) throw new Error('角色卡名称不能为空')
  const favorite = source.favorite === true
  return {
    spec,
    name,
    tagline: readText(pick(source, 'tagline') ?? taglineFallback, 'tagline'),
    description: readText(pick(source, 'description'), 'description'),
    personality: readText(pick(source, 'personality'), 'personality'),
    scenario: readText(pick(source, 'scenario'), 'scenario'),
    firstMessage: readText(pick(source, 'firstMessage', 'first_mes'), 'firstMessage'),
    alternateGreetings: readStringArray(
      pick(source, 'alternateGreetings', 'alternate_greetings'),
      'alternateGreetings',
      32,
      32000,
    ),
    systemPrompt: readText(pick(source, 'systemPrompt', 'system_prompt'), 'systemPrompt'),
    postHistoryInstructions: readText(
      pick(source, 'postHistoryInstructions', 'post_history_instructions'),
      'postHistoryInstructions',
    ),
    exampleDialogue: readText(pick(source, 'exampleDialogue', 'mes_example'), 'exampleDialogue'),
    creatorNotes: readText(pick(source, 'creatorNotes', 'creator_notes'), 'creatorNotes'),
    creator: readText(pick(source, 'creator'), 'creator'),
    characterVersion: readText(pick(source, 'characterVersion', 'character_version'), 'characterVersion'),
    tags: readStringArray(source.tags, 'tags', 64, 100),
    favorite,
    extensions,
  }
}

export function parseCharacterCardJson(text: string): CharacterInput {
  if (text.length > MAX_CARD_BYTES * 2) throw new Error('角色卡 JSON 过大')
  if (text.includes('\u0000')) throw new Error('角色卡 JSON 含有无效字符')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('无法解析角色卡 JSON')
  }
  return parseCharacterCardObject(parsed)
}

export function buildCharacterCardV3(card: CharacterCard | CharacterInput): Record<string, unknown> {
  const extensions = sanitizeExtensions(card.extensions ?? {})
  if ('tagline' in card && card.tagline) extensions.ofm_tagline = card.tagline
  const data: Record<string, unknown> = {
    name: card.name,
    description: card.description ?? '',
    personality: card.personality ?? '',
    scenario: card.scenario ?? '',
    first_mes: card.firstMessage ?? '',
    mes_example: card.exampleDialogue ?? '',
    creator_notes: card.creatorNotes ?? '',
    system_prompt: card.systemPrompt ?? '',
    post_history_instructions: card.postHistoryInstructions ?? '',
    alternate_greetings: card.alternateGreetings ?? [],
    tags: card.tags ?? [],
    creator: card.creator ?? '',
    character_version: card.characterVersion ?? '',
    extensions,
  }
  if (extensions.characterBook !== undefined) data.character_book = extensions.characterBook
  return {
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data,
  }
}

export function exportCharacterCardJson(card: CharacterCard | CharacterInput): string {
  return JSON.stringify(buildCharacterCardV3(card), null, 2)
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function adler32(bytes: Uint8Array): number {
  let a = 1
  let b = 0
  for (const byte of bytes) {
    a = (a + byte) % 65521
    b = (b + a) % 65521
  }
  return ((b << 16) | a) >>> 0
}

function u32(value: number): Uint8Array {
  return new Uint8Array([
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ])
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] * 0x1000000)
    + (bytes[offset + 1] << 16)
    + (bytes[offset + 2] << 8)
    + bytes[offset + 3]
  ) >>> 0
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const output = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    output.set(part, offset)
    offset += part.length
  }
  return output
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = textEncoder.encode(type)
  const crc = crc32(concatBytes([typeBytes, data]))
  return concatBytes([u32(data.length), typeBytes, data, u32(crc)])
}

function isPng(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_SIGNATURE.length) return false
  return PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)
}

function placeholderPng(): Uint8Array {
  const ihdr = concatBytes([u32(1), u32(1), new Uint8Array([8, 6, 0, 0, 0])])
  const raw = new Uint8Array([0, 77, 107, 254, 255])
  const deflate = concatBytes([
    new Uint8Array([0x78, 0x01, 0x01, raw.length & 0xff, (raw.length >>> 8) & 0xff, (~raw.length) & 0xff, ((~raw.length) >>> 8) & 0xff]),
    raw,
    u32(adler32(raw)),
  ])
  return concatBytes([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflate),
    pngChunk('IEND', new Uint8Array()),
  ])
}

function insertTextChunk(png: Uint8Array, keyword: string, value: string): Uint8Array {
  const iendOffset = findIendOffset(png)
  if (iendOffset < 0) throw new Error('PNG 缺少 IEND 块')
  const textData = concatBytes([textEncoder.encode(keyword), new Uint8Array([0]), textEncoder.encode(value)])
  return concatBytes([
    png.subarray(0, iendOffset),
    pngChunk('tEXt', textData),
    png.subarray(iendOffset),
  ])
}

function findIendOffset(bytes: Uint8Array): number {
  if (!isPng(bytes)) return -1
  let offset = 8
  while (offset + 12 <= bytes.length) {
    const length = readU32(bytes, offset)
    if (length > bytes.length - offset - 12) return -1
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7])
    if (type === 'IEND') return offset
    offset += 12 + length
  }
  return -1
}

export function exportCharacterCardPng(
  card: CharacterCard | CharacterInput,
  avatarPngBytes?: Uint8Array | null,
): Uint8Array {
  const base = avatarPngBytes && avatarPngBytes.length <= MAX_BLOB_BYTES && isPng(avatarPngBytes)
    ? avatarPngBytes
    : placeholderPng()
  const json = JSON.stringify(buildCharacterCardV3(card))
  const encoded = bytesToBase64(textEncoder.encode(json))
  return insertTextChunk(base, 'chara', encoded)
}

function readPngTextChunk(
  type: string,
  data: Uint8Array,
): { keyword: string; text: string; compressed: boolean; raw: Uint8Array } | null {
  if (type === 'tEXt') {
    const zero = data.indexOf(0)
    if (zero <= 0) return null
    const keyword = new TextDecoder('latin1').decode(data.subarray(0, zero))
    const text = new TextDecoder('latin1').decode(data.subarray(zero + 1))
    return { keyword, text, compressed: false, raw: new Uint8Array() }
  }
  if (type === 'iTXt') {
    const keywordEnd = data.indexOf(0)
    if (keywordEnd <= 0 || keywordEnd + 3 > data.length) return null
    const keyword = new TextDecoder('latin1').decode(data.subarray(0, keywordEnd))
    const compressed = data[keywordEnd + 1] === 1
    const method = data[keywordEnd + 2]
    if (compressed && method !== 0) return null
    const languageEnd = data.indexOf(0, keywordEnd + 3)
    if (languageEnd < 0) return null
    const translatedEnd = data.indexOf(0, languageEnd + 1)
    if (translatedEnd < 0) return null
    const textBytes = data.subarray(translatedEnd + 1)
    return {
      keyword,
      text: compressed ? '' : textDecoder.decode(textBytes),
      compressed,
      raw: new Uint8Array(textBytes),
    }
  }
  return null
}

async function inflateZlib(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') throw new Error('当前浏览器不支持压缩的 iTXt 角色卡')
  const stream = new Blob([bytes as unknown as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

function decodeCardText(text: string): CharacterInput {
  const trimmed = text.trim()
  let candidate = trimmed
  if (!trimmed.startsWith('{')) {
    if (trimmed.length > MAX_CARD_BYTES * 2) throw new Error('角色卡嵌入数据过大')
    try {
      candidate = textDecoder.decode(base64ToBytes(trimmed))
    } catch {
      throw new Error('角色卡嵌入数据不是有效的 Base64 JSON')
    }
  }
  return parseCharacterCardJson(candidate)
}

export async function parseCharacterCardPng(bytes: Uint8Array): Promise<CharacterInput> {
  if (bytes.length > MAX_FILE_BYTES) throw new Error('PNG 文件过大')
  if (!isPng(bytes)) throw new Error('不是有效的 PNG 文件')
  let offset = 8
  let sawIhdr = false
  let sawIend = false
  const candidates: { priority: number; text: string; compressed: boolean; raw: Uint8Array }[] = []
  while (offset + 12 <= bytes.length) {
    const length = readU32(bytes, offset)
    if (length > bytes.length - offset - 12) throw new Error('PNG 块长度无效')
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7])
    if (!/^[A-Za-z]{4}$/.test(type)) throw new Error('PNG 块类型无效')
    const data = bytes.subarray(offset + 8, offset + 8 + length)
    const expectedCrc = readU32(bytes, offset + 8 + length)
    if (crc32(bytes.subarray(offset + 4, offset + 8 + length)) !== expectedCrc) {
      throw new Error(`PNG ${type} 块校验失败`)
    }
    if (offset === 8 && type !== 'IHDR') throw new Error('PNG 缺少 IHDR')
    if (type === 'IHDR') sawIhdr = true
    if (type === 'IEND') {
      sawIend = true
      break
    }
    const chunk = readPngTextChunk(type, data)
    if (chunk && (chunk.keyword === 'chara' || chunk.keyword === 'ccv3')) {
      candidates.push({
        priority: chunk.keyword === 'ccv3' ? 2 : 1,
        text: chunk.text,
        compressed: chunk.compressed,
        raw: chunk.raw,
      })
    }
    offset += 12 + length
  }
  if (!sawIhdr || !sawIend) throw new Error('PNG 文件结构不完整')
  if (!candidates.length) throw new Error('PNG 中没有 chara 或 ccv3 角色卡数据')
  candidates.sort((left, right) => right.priority - left.priority)
  let lastError: unknown
  for (const candidate of candidates) {
    try {
      let text = candidate.text
      if (candidate.compressed) {
        const raw = await inflateZlib(candidate.raw)
        text = textDecoder.decode(raw)
      }
      return decodeCardText(text)
    } catch (reason) {
      lastError = reason
    }
  }
  throw lastError instanceof Error ? lastError : new Error('无法读取 PNG 中的角色卡')
}

export async function parseCharacterCardFile(bytes: Uint8Array): Promise<CharacterInput> {
  if (bytes.length === 0) throw new Error('文件为空')
  if (bytes.length > MAX_FILE_BYTES) throw new Error('角色卡文件过大')
  if (isPng(bytes)) return parseCharacterCardPng(bytes)
  let text: string
  try {
    text = textDecoder.decode(bytes)
  } catch {
    throw new Error('文件不是有效的 UTF-8 JSON 或 PNG')
  }
  return parseCharacterCardJson(text)
}
