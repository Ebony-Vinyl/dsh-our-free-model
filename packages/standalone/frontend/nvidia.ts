import type { Summary } from './types'

// Only presentation changes. The wire and actions keep the original ID.
export const displayModelName = (value: string, catalog = false) =>
  (catalog || value.startsWith('nvidia_nim/') ? value.slice(value.lastIndexOf('/') + 1) : value)
  .replace(/(^|[\s/])(?:nvidia_nim\/)?nvidia(?:\/|:\s*)/gi, '$1').replace(/^nvidia_nim\//i, '').replace(/NVIDIA(?: NIM)?/gi, 'EAC')

// Match the host freshness window without polling for preview-only rows.
export const NVIDIA_STATUS_MAX_AGE_MS = 30_000
export const freshNvidiaCheck = (checkedAt?: number, now = Date.now()) => typeof checkedAt === 'number'
  && Number.isFinite(checkedAt) && now >= checkedAt && now - checkedAt <= NVIDIA_STATUS_MAX_AGE_MS

// A cached positive Star can survive a failed EAC check. It is not a new
// grant. The host independently checks authorization again at dispatch.
export const needsNvidiaNimAuth = (auth: Summary['eacAuth']) => auth?.available !== true || auth.mode !== 'worker'
  || auth.authorized !== true || auth.starred !== true || auth.unverified === true || auth.verificationFailure != null
  || auth.regionUnavailable === true || !freshNvidiaCheck(auth.checkedAt)

export const githubRepoUrl = (repo?: string) => {
  if (!repo) return 'https://github.com/Ebony-Vinyl/dsh-our-free-model'
  try {
    const url = new URL(repo.includes('://') ? repo : `https://github.com/${repo}`)
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com') return undefined
    const [owner, name, ...extra] = url.pathname.split('/').filter(Boolean)
    const normalizedName = name?.replace(/\.git$/i, '')
    if (!owner || !normalizedName || extra.length || !/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(normalizedName)) return undefined
    return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(normalizedName)}`
  } catch { return undefined }
}
