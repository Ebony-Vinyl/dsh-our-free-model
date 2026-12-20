// The same search order is used by release jobs, the plugin, and the desktop
// fallback. Release introductions are public product copy: model channels and
// upstream provider brands must never be shown in them.
export const RELEASE_REPOSITORY = 'Ebony-Vinyl/dsh-our-free-model'
const RELEASE_REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

const RELEASE_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?$/
// Public copy avoids naming model channels. Earlier releases were published
// before that rule existed; keep their immutable release notes readable while
// enforcing the rule for every release from 3.2.0 onward.
const PUBLIC_COPY_POLICY_SINCE = [3, 2, 0]
const MAX_NOTES_BYTES = 128 * 1024
const MAX_RELEASE_JSON_BYTES = 512 * 1024
// Public release introductions name product changes, never the channel or
// upstream provider serving a model. Keep this list in one authority so the
// release generator, plugin announcement store and desktop reader agree.
const FORBIDDEN_CHANNEL_NAMES = [
  'NVIDIA', 'Dahl Inference', 'Dahl', 'OpenCode', 'Kilo', 'TRAE', 'Qoder', 'ZCode',
  'Cline', 'Roo Code', 'Windsurf', 'Cursor', 'Kiro', 'Loomy', 'Raccoon', 'LobsterAI',
  'OpenRouter', 'Groq', 'Cerebras', 'SambaNova', 'SiliconFlow', 'Nebius', 'Chutes',
  'Hugging Face', 'Cloudflare', 'Bedrock', 'Vertex', 'Azure', 'Ollama', 'LM Studio',
  'llama.cpp', 'OpenAI', 'Anthropic', 'Gemini', 'Claude', 'Codex', 'MiniMax', 'EAC',
  'WorkBuddy', 'CodeBuddy', 'Huawei Cloud', 'CodeArts',
].sort((left, right) => right.length - left.length)
const FORBIDDEN_CHANNEL_NAME = new RegExp(
  `\\b(?:${FORBIDDEN_CHANNEL_NAMES.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`,
  'i',
)

export function releaseNotePaths(tag) {
  if (typeof tag !== 'string') return []
  const version = tag.trim().replace(/^v/, '')
  if (!RELEASE_VERSION.test(version)) return []
  return [`docs/releases/v${version}.md`, `docs/releases/${version}.md`]
}

export function hasReleaseBody(notes, tag) {
  if (typeof notes !== 'string') return false
  const body = notes.trim().replace(/^#+\s*/, '')
  return !!body && body !== tag && body !== tag.replace(/^v/, '')
}

function versionTuple(value) {
  const match = /^v?([0-9]+)\.([0-9]+)\.([0-9]+)(?:[-+].*)?$/.exec(String(value ?? '').trim())
  return match ? match.slice(1, 4).map(Number) : null
}

function publicCopyPolicyApplies(version) {
  const parsed = versionTuple(version)
  if (!parsed) return true
  for (let index = 0; index < PUBLIC_COPY_POLICY_SINCE.length; index++) {
    if (parsed[index] !== PUBLIC_COPY_POLICY_SINCE[index]) return parsed[index] > PUBLIC_COPY_POLICY_SINCE[index]
  }
  return true
}

/** True when release copy avoids naming a model's upstream channel/provider.
 *  Pass the release version to retain compatibility with notes published before
 *  3.2.0; omitting it keeps the strict policy. */
export function releaseNotesPubliclyAllowed(notes, version) {
  if (typeof notes !== 'string') return false
  if (version !== undefined && !publicCopyPolicyApplies(version)) return true
  return !FORBIDDEN_CHANNEL_NAME.test(notes)
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function inlineMarkdown(value) {
  let text = escapeHtml(value)
  text = text.replace(/`([^`]+)`/g, '<code>$1</code>')
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
  return text
}

/**
 * Conservative Markdown → HTML projection for announcement cards. Raw HTML in
 * the source is escaped, never trusted; the client applies its allowlist again.
 */
export function releaseNotesToHtml(markdown) {
  if (typeof markdown !== 'string' || markdown.trim() === '') return ''
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const out = []
  let paragraph = []
  let list = ''
  let code = null

  const flushParagraph = () => {
    if (paragraph.length === 0) return
    out.push(`<p>${paragraph.map(inlineMarkdown).join(' ')}</p>`)
    paragraph = []
  }
  const closeList = () => {
    if (list === '') return
    out.push(`</${list}>`)
    list = ''
  }
  const openList = type => {
    if (list === type) return
    closeList()
    list = type
    out.push(`<${type}>`)
  }

  for (const raw of lines) {
    if (raw.trim().startsWith('```')) {
      flushParagraph(); closeList()
      if (code === null) code = []
      else {
        out.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`)
        code = null
      }
      continue
    }
    if (code !== null) { code.push(raw); continue }
    const line = raw.trim()
    if (line === '') { flushParagraph(); closeList(); continue }
    if (/^#{1,6}\s+/.test(line)) {
      flushParagraph(); closeList()
      const level = Math.min(6, (line.match(/^#+/) ?? ['#'])[0].length + 1)
      out.push(`<h${level}>${inlineMarkdown(line.replace(/^#{1,6}\s+/, ''))}</h${level}>`)
      continue
    }
    if (/^(?:---+|\*\*\*+|___+)$/.test(line)) {
      flushParagraph(); closeList(); out.push('<hr>'); continue
    }
    if (/^[-*+]\s+/.test(line)) {
      flushParagraph(); openList('ul')
      out.push(`<li>${inlineMarkdown(line.replace(/^[-*+]\s+/, ''))}</li>`)
      continue
    }
    if (/^\d+[.)]\s+/.test(line)) {
      flushParagraph(); openList('ol')
      out.push(`<li>${inlineMarkdown(line.replace(/^\d+[.)]\s+/, ''))}</li>`)
      continue
    }
    if (list !== '' && /^\s{2,}/.test(raw)) {
      const previous = out.pop() ?? ''
      out.push(`${previous}<br>${inlineMarkdown(line)}`)
      continue
    }
    closeList()
    paragraph.push(line)
  }
  if (code !== null) out.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`)
  flushParagraph(); closeList()
  return out.join('')
}

function releaseVersion(tag) {
  const match = /^v?([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?)$/.exec(String(tag ?? '').trim())
  return match?.[1] ?? ''
}

function readBounded(response, limit) {
  const length = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(length) && length > limit) {
    response.body?.cancel?.().catch?.(() => {})
    return Promise.resolve('')
  }
  if (!response.body) return Promise.resolve('')
  const reader = response.body.getReader()
  const chunks = []
  let bytes = 0
  return (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        bytes += value.byteLength
        if (bytes > limit) {
          await reader.cancel().catch(() => {})
          return ''
        }
        chunks.push(Buffer.from(value))
      }
      return Buffer.concat(chunks, bytes).toString('utf8')
    } finally {
      reader.releaseLock()
    }
  })()
}

/**
 * Fetch a release introduction from the Git tag artifact, with GitHub mirrors
 * and the Release API as fallbacks. Returns null when no acceptable public
 * introduction exists; transport failures are also fail-soft for the caller.
 */
export async function fetchReleaseNotes(tag, {
  fetchImpl = fetch, timeoutMs = 8000, repo = RELEASE_REPOSITORY, signal,
} = {}) {
  if (typeof repo !== 'string' || !RELEASE_REPOSITORY_PATTERN.test(repo)) return null
  const normalizedTag = String(tag ?? '').trim().replace(/^v?/, 'v')
  const version = releaseVersion(normalizedTag)
  const paths = releaseNotePaths(normalizedTag)
  if (version === '' || paths.length === 0) return null
  const rawRoot = `https://raw.githubusercontent.com/${repo}/refs/tags/${normalizedTag}/`
  const cdnRoot = `https://cdn.jsdelivr.net/gh/${repo}@${normalizedTag}/`
  const proxyRoot = `https://gh-proxy.com/${rawRoot}`
  const sources = [
    ...paths.map(path => ({ url: rawRoot + path, kind: 'text' })),
    ...paths.map(path => ({ url: cdnRoot + path, kind: 'text' })),
    ...paths.map(path => ({ url: proxyRoot + path, kind: 'text' })),
    { url: `https://api.github.com/repos/${repo}/releases/tags/${normalizedTag}`, kind: 'release' },
  ]
  const deadline = Date.now() + Math.max(1000, Number(timeoutMs) || 8000)
  for (const source of sources) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    const timeout = AbortSignal.timeout(remaining)
    const requestSignal = signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([signal, timeout]) : (signal ?? timeout)
    try {
      const response = await fetchImpl(source.url, {
        redirect: 'error', signal: requestSignal,
        headers: {
          accept: source.kind === 'release' ? 'application/vnd.github+json' : 'text/plain, text/markdown;q=0.9, */*;q=0.1',
          'user-agent': 'our-free-model-release-notes',
        },
      })
      if (!response.ok) {
        response.body?.cancel?.().catch?.(() => {})
        continue
      }
      if (source.kind === 'release') {
        const text = await readBounded(response, MAX_RELEASE_JSON_BYTES)
        if (text === '') continue
        const release = JSON.parse(text)
        const releaseTag = String(release?.tag_name ?? '')
        if (release?.draft === true || release?.prerelease === true
          || releaseTag.replace(/^v/, '') !== version
          || !hasReleaseBody(release?.body, normalizedTag)
          || !releaseNotesPubliclyAllowed(release.body, version)) continue
        const publishedAt = Date.parse(release.published_at ?? '')
        return {
          tag: normalizedTag,
          version,
          notes: release.body.trim(),
          html: releaseNotesToHtml(release.body),
          source: source.url,
          publishedAt: Number.isFinite(publishedAt) ? publishedAt : 0,
          releaseURL: `https://github.com/${repo}/releases/tag/${normalizedTag}`,
        }
      }
      const notes = (await readBounded(response, MAX_NOTES_BYTES)).trim()
      if (!hasReleaseBody(notes, normalizedTag) || /^\s*</.test(notes)
        || !releaseNotesPubliclyAllowed(notes, version)) continue
      return {
        tag: normalizedTag,
        version,
        notes,
        html: releaseNotesToHtml(notes),
        source: source.url,
        publishedAt: 0,
        releaseURL: `https://github.com/${repo}/releases/tag/${normalizedTag}`,
      }
    } catch (error) {
      if (signal?.aborted) break
      continue
    }
  }
  return null
}
