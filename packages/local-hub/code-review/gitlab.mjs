import { signals } from './signals.mjs'
import {
  invalid, notFound, notReady, rateLimited, reviewError,
} from './errors.mjs'
import {
  LIMITS, canonicalHost, cleanFinding, isLoopbackHost, oneLine, safeText,
} from './util.mjs'
import {
  buildReviewRecord, computeStats,
} from './reviews.mjs'

const REPO = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/
const HOST_RE = /^[a-z0-9][a-z0-9.-]*(?::\d+)?$/
const DISCUSSION_RE = /^[A-Za-z0-9_-]{8,100}$/

export function normalizeHost(raw) {
  const value = canonicalHost(String(raw ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, ''))
  if (!HOST_RE.test(value) || isLoopbackHost(value)) invalid('INVALID_GITLAB_HOST')
  return value
}

export function validateRepo(repo) {
  if (typeof repo !== 'string' || !REPO.test(repo) || repo.split('/').some(part => part === '.' || part === '..')) {
    invalid('INVALID_GITLAB_PROJECT')
  }
  return repo
}

export function encodeRepoToken(repo) {
  return Buffer.from(validateRepo(repo), 'utf8').toString('base64url')
}

export function decodeRepoToken(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{4,400}$/.test(token)) invalid('INVALID_GITLAB_PROJECT')
  let repo
  try { repo = Buffer.from(token, 'base64url').toString('utf8') } catch { invalid('INVALID_GITLAB_PROJECT') }
  return validateRepo(repo)
}

function validateIid(value) {
  const iid = typeof value === 'number' ? value : Number(value)
  if (!Number.isSafeInteger(iid) || iid < 1) invalid('INVALID_MERGE_REQUEST')
  return iid
}

export function projectPath(repo) {
  return `projects/${encodeURIComponent(validateRepo(repo))}`
}

export function mrPath(repo, iid) {
  return `${projectPath(repo)}/merge_requests/${validateIid(iid)}`
}

export function slugOfRemote(remote, host) {
  if (typeof remote !== 'string' || !remote.trim()) return null
  try {
    const parsed = new URL(remote.trim().replace(/^git@([^:]+):/, 'ssh://git@$1/'))
    if (!['https:', 'http:', 'ssh:'].includes(parsed.protocol) || canonicalHost(parsed.host) !== canonicalHost(host)) return null
    const slug = parsed.pathname.slice(1).replace(/\/$/, '').replace(/\.git$/, '')
    validateRepo(slug)
    return slug.toLowerCase()
  } catch {
    return null
  }
}

export function parseMrUrl(raw, host) {
  if (typeof raw !== 'string' || raw.length > 2000 || /[\u0000-\u001f\u007f]/.test(raw)) invalid('INVALID_MERGE_REQUEST_URL')
  let parsed
  try { parsed = new URL(raw) } catch { invalid('INVALID_MERGE_REQUEST_URL') }
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    invalid('INVALID_MERGE_REQUEST_URL')
  }
  const parsedHost = canonicalHost(parsed.host)
  if (isLoopbackHost(parsed.hostname) || parsedHost !== canonicalHost(host)) invalid('INVALID_MERGE_REQUEST_URL')
  const match = /^\/(.+)\/-\/merge_requests\/(\d+)\/?$/.exec(parsed.pathname)
  if (!match) invalid('INVALID_MERGE_REQUEST_URL')
  let repo
  try { repo = decodeURIComponent(match[1]) } catch { invalid('INVALID_MERGE_REQUEST_URL') }
  validateRepo(repo)
  return { repo, iid: validateIid(match[2]), url: `${parsed.protocol}//${parsedHost}/${repo}/-/merge_requests/${match[2]}` }
}

function stripMarkdown(value, max = 6000) {
  return safeText(String(value ?? '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<details\b[^>]*>[\s\S]*?<\/details>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\*\*/g, '')
    .trim(), max)
}

function labelOf(value) {
  return String(value ?? '').trim().replace(/^[^a-z0-9]+/i, '').replace(/\*+$/, '').trim()
}

export function parseNote(note, discussion, mrUrl) {
  const rawBody = String(note.body ?? '')
  const withoutComments = rawBody.replace(/<!--[\s\S]*?-->/g, '').trim()
  const clean = withoutComments.replace(/<details\b[^>]*>[\s\S]*?<\/details>/gi, '').trim()
  const header = clean.split('\n')[0] ?? ''
  const tags = header.split('|').map(labelOf).filter(Boolean)
  const content = tags.length > 1 ? clean.slice(header.length).trim() : clean
  const titleMatch = /^\*\*(.+?)\*\*\s*$/m.exec(content)
  const title = titleMatch?.[1] ?? labelOf(content.split('\n')[0] ?? '') ?? 'Review comment'
  const position = note.position ?? {}
  const rawId = typeof discussion?.id === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(discussion.id)
    ? discussion.id
    : `gl-${Number.isSafeInteger(Number(note.id)) ? Number(note.id) : 0}`
  const finding = cleanFinding({
    id: rawId,
    file: position.new_path ?? position.old_path ?? 'General',
    line: position.new_line ?? position.old_line ?? null,
    severity: tags.find(tag => /^(critical|major|minor|trivial|info|nitpick)$/i.test(tag)) ?? 'Info',
    category: tags.length > 1 ? (tags[0] ?? 'Potential Issue') : 'Potential Issue',
    title: title || 'Review comment',
    body: (content.replace(`**${title}**`, '').trim() || withoutComments).slice(0, LIMITS.findingBody),
    resolved: note.resolved === true,
    url: Number.isSafeInteger(Number(note.id)) ? `${mrUrl}#note_${Number(note.id)}` : undefined,
    replies: (Array.isArray(discussion?.notes) ? discussion.notes.slice(1) : []).map(reply =>
      `@${reply?.author?.username ?? 'unknown'} · ${safeText(String(reply?.body ?? '').slice(0, 1500), 1500)}`),
  })
  if (!finding) reviewError('OPERATION_FAILED', 'INVALID_GITLAB_NOTE')
  return finding
}

function mrFromApi(mr, host) {
  const parsed = parseMrUrl(String(mr?.web_url ?? ''), host)
  const author = mr?.author ?? {}
  return {
    repo: parsed.repo,
    iid: parsed.iid,
    title: oneLine(mr?.title ?? 'Merge request', 200),
    url: parsed.url,
    branch: oneLine(mr?.source_branch ?? '', 200),
    base: oneLine(mr?.target_branch ?? '', 200),
    author: oneLine(author.username ?? '', 120),
    name: oneLine(author.name ?? '', 200),
    mine: false,
    draft: mr?.draft === true || mr?.work_in_progress === true,
    updated: typeof mr?.updated_at === 'string' ? oneLine(mr.updated_at, 40) : null,
    description: oneLine(String(mr?.description ?? '').replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, '').replace(/^#+.*$/gm, '').replace(/[*`]/g, ''), 300),
  }
}

export function gitlabStats(notes, mr) {
  const objects = Array.isArray(notes) ? notes : []
  let open = 0, resolved = 0, security = 0
  let risk = '', changeStack = ''
  const checks = []
  const bySeverity = { critical: 0, major: 0, minor: 0, info: 0, nitpick: 0 }
  let total = 0
  for (const note of objects) {
    if (!note || note.author?.username !== 'coderabbitai' || note.system) continue
    const body = String(note.body ?? '')
    if (note.resolvable || note.position) {
      total += 1
      if (note.resolved) { resolved += 1; continue }
      open += 1
      const finding = parseNote(note, { id: `tmp-${total}`, notes: [note] }, 'https://example.invalid/mr')
      const key = finding.severity.toLowerCase()
      if (Object.hasOwn(bySeverity, key)) bySeverity[key] += 1
      if (/\bsecurity\b/i.test(body.split('\n').slice(0, 3).join(' '))) security += 1
    } else {
      if (!risk) {
        const match = /Merge Risk:\s*(?:<\/strong>\s*<strong>|\*+\s*\*+)[^a-z]*(very low|very high|moderate|medium|low|high|critical)\b/i.exec(body)
        risk = match?.[1] ?? ''
      }
      if (!changeStack) {
        const match = /https:\/\/app\.coderabbit\.ai\/change-stack\/[^\s"'<>)]+/.exec(body)
        changeStack = match ? safeText(match[0].replaceAll('&amp;', '&'), 1000) : ''
      }
      if (!checks.length) {
        for (const match of body.matchAll(/!\[(Error|Warning)\]\([^)]+\)(?:&nbsp;|\s)*([^|\n]+)/g)) {
          checks.push(`${match[1]} · ${oneLine(match[2], 100)}`)
          if (checks.length >= 16) break
        }
      }
    }
  }
  const tail = signals(objects)
  return {
    total, open, resolved, bySeverity, security, risk, checks, ...(changeStack ? { changeStack } : {}),
    ...(tail.limit ? { limit: tail.limit } : {}),
    ...(tail.lastCommand ? { lastCommand: tail.lastCommand } : {}),
    ...(mr?.web_url ? { mrUrl: safeText(mr.web_url, 2000) } : {}),
  }
}

export function createGitLab({ exec, options = {}, env = process.env } = {}) {
  let hostCache
  let viewerCache
  function unavailable(name, fallback) {
    let reason = null
    try { reason = typeof exec.unavailableReason === 'function' ? exec.unavailableReason(name) : null } catch { /* treat as missing */ }
    return notReady(reason === 'CLI_SHIM_UNSUPPORTED' ? reason : fallback)
  }
  const host = async ({ signal, refresh = false } = {}) => {
    if (!refresh && hostCache) return hostCache
    let raw = options.gitlabHost ?? env.GITLAB_HOST
    if (!raw) {
      if (!exec.available('glab')) unavailable('glab', 'GLAB_MISSING')
      try {
        raw = (await exec.run('glab', ['config', 'get', 'host'], { timeoutMs: 5000, signal })).trim()
      } catch (error) {
        if (error?.code === 'CLI_MISSING') unavailable('glab', 'GLAB_MISSING')
        if (error?.code === 'CLI_UNAVAILABLE' || error?.code === 'CANCELLED' || error?.code === 'TIMEOUT') throw error
        notReady('GITLAB_NOT_CONFIGURED')
      }
    }
    hostCache = normalizeHost(raw)
    return hostCache
  }

  function mapGlabFailure(error) {
    if (error?.code === 'CLI_MISSING') unavailable('glab', 'GLAB_MISSING')
    if (error?.code === 'CLI_UNAVAILABLE' || error?.code === 'CANCELLED' || error?.code === 'TIMEOUT') return error
    const text = `${error?.stderr ?? ''}\n${error?.detail ?? ''}\n${error?.message ?? ''}`
    if (/\b401\b|unauthorized|not logged/i.test(text)) notReady('GITLAB_AUTH_REQUIRED')
    if (/\b403\b|forbidden/i.test(text)) notReady('GITLAB_FORBIDDEN')
    if (/\b404\b|not found/i.test(text)) notFound('GITLAB_RESOURCE_NOT_FOUND')
    if (/\b429\b|rate limit/i.test(text)) rateLimited('GITLAB_RATE_LIMITED')
    reviewError('OPERATION_FAILED', 'GITLAB_API_FAILED')
  }

  async function request(pathName, method = 'GET', body, { signal } = {}) {
    const configured = await host({ signal })
    const args = ['api', '--hostname', configured, '-X', method, ...(body !== undefined ? ['--input', '-'] : []), pathName]
    let raw
    try {
      raw = await exec.run('glab', args, {
        input: body !== undefined ? JSON.stringify(body) : undefined,
        timeoutMs: 30_000, maxBuffer: LIMITS.outputBytes, signal,
      })
    } catch (error) {
      throw mapGlabFailure(error)
    }
    if (!raw.trim()) return {}
    try { return JSON.parse(raw) } catch { reviewError('OPERATION_FAILED', 'INVALID_GITLAB_RESPONSE') }
  }

  async function listPages(pathName, { size = 100, max = 500, signal } = {}) {
    const all = []
    for (let page = 1; all.length < max; page++) {
      const separator = pathName.includes('?') ? '&' : '?'
      const target = `${pathName}${separator}per_page=${size}&page=${page}`
      const rows = await request(target, 'GET', undefined, { signal })
      if (!Array.isArray(rows)) reviewError('OPERATION_FAILED', 'INVALID_GITLAB_RESPONSE')
      all.push(...rows)
      if (rows.length < size) return { rows: all.slice(0, max), more: false }
      if (all.length >= max) return { rows: all.slice(0, max), more: true }
    }
    return { rows: all.slice(0, max), more: true }
  }

  async function viewer({ signal, refresh = false } = {}) {
    if (!refresh && viewerCache) return viewerCache
    const user = await request('user', 'GET', undefined, { signal })
    if (!Number.isSafeInteger(user?.id) || user.id < 1) notReady('GITLAB_AUTH_REQUIRED')
    viewerCache = user
    return user
  }

  async function inbox({ repo = null, branch = '', signal } = {}) {
    const user = await viewer({ signal })
    const mine = (await listPages(
      `merge_requests?scope=all&state=opened&order_by=updated_at&author_id=${user.id}`,
      { size: 100, max: 40, signal },
    )).rows
    let own = []
    if (repo && branch) {
      const encoded = encodeURIComponent(branch)
      own = (await listPages(
        `${projectPath(repo)}/merge_requests?state=opened&scope=all&source_branch=${encoded}`,
        { size: 40, max: 10, signal },
      )).rows.filter(row => row?.target_project_id === row?.source_project_id)
    }
    const configured = await host({ signal })
    const seen = new Set()
    const result = []
    for (const raw of [...own, ...mine]) {
      if (!raw || seen.has(raw.id)) continue
      seen.add(raw.id)
      try {
        const mapped = mrFromApi(raw, configured)
        mapped.mine = raw.author?.id === user.id
        result.push(mapped)
      } catch { /* skip rows whose web_url is not this host */ }
    }
    return result.slice(0, 50)
  }

  async function diffs(repo, iid, { signal } = {}) {
    const rows = (await listPages(`${mrPath(repo, iid)}/diffs`, { size: 100, max: 100, signal })).rows
    let budget = LIMITS.totalDiff
    const mapped = []
    for (const row of rows) {
      const raw = String(row?.diff ?? '')
      const budgeted = raw.slice(0, Math.min(LIMITS.fileDiff, budget))
      budget -= budgeted.length
      mapped.push({
        file: oneLine(row?.new_path ?? row?.old_path ?? 'General', 400),
        status: row?.new_file ? 'A' : row?.deleted_file ? 'D' : row?.renamed_file ? 'R' : 'M',
        diff: safeText(budgeted, LIMITS.fileDiff),
        limited: budgeted.length < raw.length || row?.collapsed === true || row?.too_large === true,
      })
      if (budget <= 0) break
    }
    return { rows: mapped, more: rows.length >= 100 || budget <= 0 }
  }

  async function readMr(repo, iid, { signal } = {}) {
    const configured = await host({ signal })
    const mr = await request(mrPath(repo, iid), 'GET', undefined, { signal })
    const parsed = parseMrUrl(String(mr?.web_url ?? ''), configured)
    if (parsed.repo.toLowerCase() !== repo.toLowerCase() || parsed.iid !== validateIid(iid)) invalid('INVALID_MERGE_REQUEST_URL')
    const mrUrl = parsed.url
    const discussionPage = await listPages(`${mrPath(repo, iid)}/discussions`, { size: 100, max: 500, signal })
    const discussions = discussionPage.rows
    const findings = []
    let findingCount = 0
    let latestDate = ''
    let summary = ''
    for (const discussion of discussions) {
      const note = Array.isArray(discussion?.notes) ? discussion.notes[0] : null
      if (!note || note.author?.username !== 'coderabbitai' || note.system) continue
      const updated = String(note.updated_at ?? note.created_at ?? '')
      if (updated > latestDate) latestDate = updated
      if (note.resolvable || note.position) {
        findingCount += 1
        if (findings.length < LIMITS.findings) findings.push(parseNote(note, discussion, mrUrl))
      } else if (/summarize by coderabbit|## Summary by CodeRabbit|## Walkthrough/i.test(String(note.body ?? ''))) {
        const body = String(note.body ?? '')
        const match = /## (?:Summary by CodeRabbit|Walkthrough)/i.exec(body)
        summary = stripMarkdown((match ? body.slice(match.index + match[0].length) : body).split(/<details>|<!--|\n## /)[0], LIMITS.summary)
      }
    }
    const allNotes = discussions.flatMap(discussion => Array.isArray(discussion?.notes) ? discussion.notes : [])
      .sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))
      .slice(0, 2000)
    const activity = allNotes.slice(0, 100).map(note => ({
      who: note.author?.username === 'coderabbitai' ? 'CodeRabbit' : oneLine(note.author?.username ?? 'GitLab', 80),
      date: typeof note.created_at === 'string' ? oneLine(note.created_at, 40) : null,
      kind: note.system ? (/commit/i.test(String(note.body ?? '')) ? 'Commits' : 'Housekeeping')
        : note.author?.username === 'coderabbitai' ? 'CodeRabbit' : 'Comments',
      body: stripMarkdown(note.body, 300),
      url: Number.isSafeInteger(Number(note.id)) ? `${mrUrl}#note_${Number(note.id)}` : undefined,
    }))
    const normalizedFindings = findings.map((finding, index) => {
      const cleaned = cleanFinding({ ...finding, id: finding.id || `gl-${index}` }) ?? finding
      return cleaned
    }).filter(Boolean)
    const omittedFindings = Math.max(0, findingCount - normalizedFindings.length)
    const truncated = discussionPage.more || omittedFindings > 0
    const stats = gitlabStats(allNotes, mr)
    const base = buildReviewRecord({
      workspaceId: null,
      workspaceName: `${repo} !${validateIid(iid)}`,
      branch: mr.source_branch ?? 'unknown',
      scope: 'gitlab',
      base: mr.target_branch ?? null,
      engine: 'coderabbit',
      status: latestDate || summary || normalizedFindings.length ? 'complete' : 'no_changes',
      summary: summary || (latestDate ? '' : 'No CodeRabbit review yet'),
      findings: normalizedFindings,
      omittedFindings,
      truncated: discussionPage.more,
      date: latestDate || undefined,
    })
    return {
      ...base,
      stats: computeStats(normalizedFindings),
      mr: {
        repo, iid: validateIid(iid), title: oneLine(mr.title ?? 'Merge request', 200), url: mrUrl,
        state: oneLine(mr.state ?? '', 40), branch: oneLine(mr.source_branch ?? '', 200), base: oneLine(mr.target_branch ?? '', 200),
      },
      summaryText: base.summary,
      statusText: latestDate ? 'CodeRabbit activity' : 'No CodeRabbit review yet',
      activity,
      gitlabStats: stats,
      truncated,
      ...(omittedFindings > 0 ? { omittedFindings } : {}),
    }
  }

  async function thread(repo, iid, { discussionId, action, body, signal }) {
    if (typeof discussionId !== 'string' || !DISCUSSION_RE.test(discussionId)) invalid('INVALID_DISCUSSION')
    if (!['reply', 'resolve', 'reopen'].includes(action)) invalid('INVALID_THREAD_ACTION')
    const target = `${mrPath(repo, iid)}/discussions/${encodeURIComponent(discussionId)}`
    const discussion = await request(target, 'GET', undefined, { signal })
    if (!Array.isArray(discussion?.notes) || discussion.notes[0]?.author?.username !== 'coderabbitai') {
      invalid('NOT_CODERABBIT_DISCUSSION')
    }
    if (action === 'reply') {
      if (typeof body !== 'string' || !body.trim()) invalid('REPLY_REQUIRED')
      const text = body.trim()
      if (text.length > 8000) invalid('REPLY_TOO_LONG')
      await request(`${target}/notes`, 'POST', { body: text }, { signal })
    } else {
      await request(target, 'PUT', { resolved: action === 'resolve' }, { signal })
    }
    return { ok: true }
  }

  async function usage(workspacePath, { signal } = {}) {
    if (!exec.available('coderabbit')) unavailable('coderabbit', 'CODERABBIT_MISSING')
    try {
      return await exec.run('coderabbit', ['usage', '--agent'], {
        cwd: workspacePath, timeoutMs: 30_000, maxBuffer: 2 * 1024 * 1024, signal,
      })
    } catch (error) {
      if (error?.code === 'CLI_MISSING') unavailable('coderabbit', 'CODERABBIT_MISSING')
      if (error?.code === 'CLI_UNAVAILABLE') throw error
      if (error?.code === 'CANCELLED' || error?.code === 'TIMEOUT') throw error
      reviewError('OPERATION_FAILED', 'CODERABBIT_USAGE_FAILED')
    }
  }

  return {
    host, request, listPages, viewer, inbox, diffs, readMr, thread, usage,
    parseMrUrl, validateRepo, encodeRepoToken, decodeRepoToken, mrPath, slugOfRemote,
  }
}
