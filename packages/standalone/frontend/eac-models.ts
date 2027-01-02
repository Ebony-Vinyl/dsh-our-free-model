import type { Model, Summary } from './types'

// Older hosts can include the archived catalog even while the provider is
// unavailable. Hide these rows before the sidebar and other pages count them.
export const isEacModels = (model: Pick<Model, 'id' | 'providerId'>) => model.providerId === 'eac_models' || model.id.startsWith('eac_models/')

// Standalone EAC channel page lists only the live co-paid lane (`channel === 'eac'`),
// never the paused hosted `eac_models` provider.
export const isEacChannelModel = (model: Pick<Model, 'id' | 'providerId' | 'channel'>) =>
  model.channel === 'eac' && !isEacModels(model)

export const filterEacChannelModels = <T extends Pick<Model, 'id' | 'providerId' | 'channel'>>(catalog: readonly T[]) =>
  catalog.filter(isEacChannelModel)

// Only presentation changes. The wire and actions keep the original ID.
export const displayModelName = (value: string, catalog = false) =>
  catalog || value.startsWith('eac_models/') || value.startsWith('eac/') || /\/nemotron-/i.test(value)
    ? value.slice(value.lastIndexOf('/') + 1) : value

// Match the host freshness window without polling for preview-only rows.
export const EAC_STATUS_MAX_AGE_MS = 30_000
export const freshEacCheck = (checkedAt?: number, now = Date.now()) => typeof checkedAt === 'number'
  && Number.isFinite(checkedAt) && now >= checkedAt && now - checkedAt <= EAC_STATUS_MAX_AGE_MS

// A cached positive Star can survive a failed EAC check. It is not a new
// grant. The host independently checks authorization again at dispatch.
export const needsEacModelsAuth = (auth: Summary['eacAuth']) => auth?.available !== true || auth.mode !== 'worker'
  || auth.authorized !== true || auth.starred !== true || auth.unverified === true || auth.verificationFailure != null
  || auth.regionUnavailable === true || !freshEacCheck(auth.checkedAt)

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
