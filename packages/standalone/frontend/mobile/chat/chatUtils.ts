import type { ChatRecord, MessageNode, SourceCitation } from '../types'

export const formatTime = (value: string) => {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
}

export const formatDateGroup = (value: string, locale: string) => {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const time = date.getTime()
  const day = 24 * 60 * 60 * 1000
  if (time >= startOfToday) return locale === 'en' ? 'Today' : '今天'
  if (time >= startOfToday - day) return locale === 'en' ? 'Yesterday' : '昨天'
  if (time >= startOfToday - 7 * day) return locale === 'en' ? 'Within 7 days' : '7 天内'
  if (time >= startOfToday - 30 * day) return locale === 'en' ? 'Within 30 days' : '30 天内'
  return date.toLocaleDateString(locale === 'en' ? 'en-US' : 'zh-CN', { year: 'numeric', month: 'long' })
}

export const nodeMap = (chat: ChatRecord) => new Map(chat.nodes.map(node => [node.id, node]))

export const activePath = (chat: ChatRecord, leafId = chat.activeLeafId) => {
  const nodes = nodeMap(chat)
  const path: MessageNode[] = []
  const seen = new Set<string>()
  let cursor = leafId
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor)
    const node = nodes.get(cursor)
    if (!node) break
    path.push(node)
    cursor = node.parentId
  }
  return path.reverse().filter(node => node.role !== 'system')
}

export interface BranchInfo {
  siblings: MessageNode[]
  index: number
}

export const branchMap = (chat: ChatRecord) => {
  const groups = new Map<string, MessageNode[]>()
  for (const node of chat.nodes) {
    if (node.role === 'system') continue
    const key = `${node.parentId ?? 'root'}:${node.role}`
    const rows = groups.get(key) ?? []
    rows.push(node)
    groups.set(key, rows)
  }
  const result = new Map<string, BranchInfo>()
  for (const node of chat.nodes) {
    if (node.role === 'system') continue
    const key = `${node.parentId ?? 'root'}:${node.role}`
    const siblings = groups.get(key) ?? [node]
    result.set(node.id, { siblings, index: Math.max(0, siblings.findIndex(item => item.id === node.id)) })
  }
  return result
}

export const deepestLeaf = (chat: ChatRecord, nodeId: string) => {
  const children = new Map<string | null, MessageNode[]>()
  for (const node of chat.nodes) {
    const list = children.get(node.parentId) ?? []
    list.push(node)
    children.set(node.parentId, list)
  }
  let cursor = nodeId
  const seen = new Set<string>()
  while (!seen.has(cursor)) {
    seen.add(cursor)
    const next = children.get(cursor)
    if (!next?.length) break
    cursor = next[next.length - 1].id
  }
  return cursor
}

export const copyText = async (text: string) => {
  if (!text) return false
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  }
}

export const exportChatText = (chat: ChatRecord, path: MessageNode[]) => {
  const lines = [
    `# ${chat.title || 'Chat'}`,
    '',
    ...path.flatMap(node => {
      const label = node.role === 'user' ? 'User' : 'Assistant'
      const body = node.role === 'assistant' && node.reasoning ? `> ${node.reasoning.replace(/\n/g, '\n> ')}\n\n${node.content}` : node.content
      const sources = node.sources?.length
        ? `\n\nSources:\n${node.sources.map(source => `- [${source.index}] ${source.title || source.url} (${source.url})`).join('\n')}`
        : ''
      return [`## ${label}`, '', body, sources, '']
    }),
  ]
  return lines.join('\n')
}

export const shareChat = async (chat: ChatRecord, path: MessageNode[], text: string) => {
  const title = chat.title || 'OFM Chat'
  if (typeof navigator.share === 'function') {
    await navigator.share({ title, text })
    return 'shared'
  }
  return (await copyText(text)) ? 'copied' : 'failed'
}

export const downloadText = (name: string, text: string, type = 'text/plain;charset=utf-8') => {
  const blob = new Blob([text], { type })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export const sourceList = (sources: SourceCitation[]) => sources.filter(source => source.url)

export const uniqueId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`

export const estimateTokens = (text: string) => Math.max(0, Math.ceil(text.length / 4))

export const stripMarkdown = (text: string) => text
  .replace(/```[\s\S]*?```/g, ' ')
  .replace(/`([^`]+)`/g, '$1')
  .replace(/!\[[^\]]*]\([^)]*\)/g, ' ')
  .replace(/\[([^\]]+)]\([^)]*\)/g, '$1')
  .replace(/[*_~>#-]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()

export const speakText = (text: string, onEnd?: () => void) => {
  if (typeof window === 'undefined' || !('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') {
    return false
  }
  try {
    window.speechSynthesis.cancel()
    const utterance = new SpeechSynthesisUtterance(stripMarkdown(text))
    utterance.lang = document.documentElement.lang || 'zh-CN'
    utterance.onend = () => onEnd?.()
    utterance.onerror = () => onEnd?.()
    window.speechSynthesis.speak(utterance)
    return true
  } catch {
    return false
  }
}

export const stopSpeaking = () => {
  try { window.speechSynthesis?.cancel() } catch { /* optional */ }
}

export const speechRecognitionAvailable = () => {
  if (typeof window === 'undefined') return false
  const candidate = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike
    webkitSpeechRecognition?: new () => SpeechRecognitionLike
  }
  return Boolean(candidate.SpeechRecognition || candidate.webkitSpeechRecognition)
}

export const speechSynthesisAvailable = () =>
  typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined'

export interface SpeechRecognitionLike {
  lang: string
  continuous: boolean
  interimResults: boolean
  maxAlternatives: number
  onresult: ((event: SpeechRecognitionEventLike) => void) | null
  onerror: ((event: { error?: string }) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}

export interface SpeechRecognitionEventLike {
  resultIndex: number
  results: ArrayLike<{
    isFinal: boolean
    0: { transcript: string }
  }>
}

export const createSpeechRecognition = (): SpeechRecognitionLike | null => {
  if (typeof window === 'undefined') return null
  const candidate = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike
    webkitSpeechRecognition?: new () => SpeechRecognitionLike
  }
  const Ctor = candidate.SpeechRecognition || candidate.webkitSpeechRecognition
  if (!Ctor) return null
  const recognition = new Ctor()
  recognition.lang = document.documentElement.lang?.startsWith('en') ? 'en-US' : 'zh-CN'
  recognition.continuous = true
  recognition.interimResults = true
  recognition.maxAlternatives = 1
  return recognition
}

export const acceptedFileTypes = 'image/*,application/pdf,text/plain,.txt,.md,.csv,.json,.log,.docx,.xlsx,.pptx'

export const isImageFile = (file: File) => file.type.startsWith('image/')

export const fileToDataUrl = (file: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => resolve(String(reader.result ?? ''))
  reader.onerror = () => reject(new Error('Unable to read file'))
  reader.readAsDataURL(file)
})

export const compressImage = async (file: File, maxEdge = 1600, quality = 0.82): Promise<{ dataUrl: string; size: number; mime: string }> => {
  const source = await fileToDataUrl(file)
  if (file.type === 'image/gif') return { dataUrl: source, size: file.size, mime: file.type }
  const image = new Image()
  image.src = source
  await image.decode().catch(() => undefined)
  if (!image.naturalWidth || !image.naturalHeight) return { dataUrl: source, size: file.size, mime: file.type }
  const scale = Math.min(1, maxEdge / Math.max(image.naturalWidth, image.naturalHeight))
  if (scale === 1 && file.size <= 700 * 1024) return { dataUrl: source, size: file.size, mime: file.type }
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
  const context = canvas.getContext('2d')
  if (!context) return { dataUrl: source, size: file.size, mime: file.type }
  context.drawImage(image, 0, 0, canvas.width, canvas.height)
  const mime = file.type === 'image/png' ? 'image/png' : 'image/jpeg'
  const dataUrl = canvas.toDataURL(mime, quality)
  canvas.width = canvas.height = 0
  return { dataUrl, size: Math.round((dataUrl.length - dataUrl.indexOf(',') - 1) * 0.75), mime }
}

export const textFileToDataUrl = async (file: File) => {
  const maxBytes = 512 * 1024
  const slice = file.slice(0, maxBytes)
  const text = await slice.text()
  return fileToDataUrl(new Blob([text], { type: 'text/plain' }))
}

export const modelAvailable = (model: { routable?: boolean; availability?: string }) =>
  model.routable !== false && !['unavailable', 'failed', 'down', 'offline'].includes(model.availability ?? '')

export const capabilityLabel = (value: number | undefined) => {
  if (!value || value <= 0) return ''
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value % 1_000_000 ? 1 : 0)}M`
  if (value >= 1000) return `${Math.round(value / 1000)}K`
  return String(value)
}
