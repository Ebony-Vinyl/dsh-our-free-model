/**
 * Model ids are the only place the local ledger records provenance. Public ids
 * are encoded (`ofm-native:pkg:provider:model`), so these helpers decode them
 * without guessing at a catalog that may have been uninstalled since.
 */

import { isDay } from './time.mjs'

const NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@+%-]{0,199}$/

export function dimension(value, fallback = 'unknown') {
  if (typeof value !== 'string') return fallback
  const text = value.trim()
  return NAME.test(text) ? text : fallback
}

export function lowerDimension(value, fallback = 'unknown') {
  return dimension(value, fallback).toLocaleLowerCase('en-US')
}

function decode(value) {
  try { return decodeURIComponent(value) } catch { return value }
}

export function parseModelIdentity(model) {
  if (typeof model !== 'string' || model === '') return { model: 'unknown', provider: 'unknown', channel: 'unknown' }
  if (model.startsWith('ofm-native:')) {
    const [, , provider, ...rest] = model.split(':')
    const id = decode(rest.join(':') || model)
    return { model: dimension(id, id.slice(0, 200)), provider: dimension(decode(provider ?? '')), channel: 'extension' }
  }
  if (model.startsWith('subscription:')) {
    return { model: dimension(model), provider: 'subscription', channel: 'subscription' }
  }
  return { model: dimension(model), provider: 'unknown', channel: 'unknown' }
}

export function channelFor(model, requested) {
  const explicit = dimension(requested, '')
  if (explicit !== '') return explicit
  return parseModelIdentity(model).channel
}

export function providerFor(model, accountRef) {
  const owner = dimension(accountRef?.providerId, '')
  if (owner !== '') return owner
  return parseModelIdentity(model).provider
}

// Wire projections are independent of the local ledger above. Never infer a
// model or a channel from a local route, provider id or account.
const RESERVED_NAMES = new Set(['admin', 'administrator', 'moderator', 'official', 'system', 'support', 'ofm', 'root', 'staff'])

export function nicknameIssue(value) {
  if (typeof value !== 'string') return 'invalid nickname'
  if (value.length > 48) return 'invalid nickname length'
  const length = Array.from(value).length
  if (length < 2 || length > 24) return 'invalid nickname length'
  // ZWJ is meaningful inside emoji sequences. Reject invisible format and
  // direction controls elsewhere, including attempts to disguise a name.
  if (/(?<!\p{Extended_Pictographic}[\ufe0e\ufe0f\p{Emoji_Modifier}]?)\u200d|\u200d(?!\p{Extended_Pictographic})/u.test(value)) {
    return 'invalid nickname control character'
  }
  value = value.replace(/[\u200d\ufe0e\ufe0f]/g, '')
  if (/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(value)) return 'invalid nickname control character'
  if (!value) return 'invalid nickname'
  if (value !== value.trim()) return 'invalid nickname whitespace'
  if (/@|:\/\/|www\./i.test(value)) return 'invalid nickname'
  if (RESERVED_NAMES.has(value.toLowerCase())) return 'reserved nickname'
  return null
}

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null
const timestamp = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)$/.test(value)
  && Number.isFinite(Date.parse(value)) ? value : null
const list = value => Array.isArray(value) ? value : []
const channelName = value => value === 'eac' ? 'eac' : null

function modelName(value, sensitive) {
  if (typeof value !== 'string' || value.length > 192 || !/^[\p{L}\p{N}][\p{L}\p{N}._+ ()-]{0,95}$/u.test(value)) return null
  if (sensitive(value)) return null
  return value
}

export function publicBoard(value, period, limit, sensitive) {
  if (!Array.isArray(value?.entries) || (value.period !== undefined && value.period !== period)
      || (value.kind !== undefined && value.kind !== 'users')) return null
  const entries = value.entries.slice(0, limit).map(row => ({
    rank: count(row?.rank),
    nickname: !nicknameIssue(row?.nickname) && !sensitive(row.nickname) ? row.nickname : null,
    tokens: count(row?.tokens),
    requests: count(row?.requests),
    topModel: modelName(row?.topModel, sensitive),
    topChannel: channelName(row?.topChannel),
    trend: Number.isSafeInteger(row?.trend) ? row.trend : null,
  }))
  if (entries.some(row => !row.rank || row.tokens === null)) return null
  return { period, kind: 'users', generatedAt: timestamp(value.generatedAt), entries }
}

export function publicRank(value) {
  if (value?.public === false) return { public: false }
  if (value?.public !== true || !count(value.rank) || !count(value.participants)) return null
  return {
    public: true, rank: value.rank, tokens: count(value.tokens),
    requests: count(value.requests), participants: value.participants,
  }
}

export function publicOverview(value, sensitive) {
  if (count(value?.today?.tokens) === null) return null
  const days = (series, length) => list(series).filter(row => isDay(row?.day)).slice(-length)
  function shares(rows, key, normalize) {
    return list(rows).flatMap(row => {
      const name = normalize(row?.[key] ?? row?.name)
      if (!name) return []
      return [{
        name, tokens: count(row.tokens),
        share: Number.isFinite(row.share) && row.share >= 0 && row.share <= 1 ? row.share : null,
      }]
    })
  }
  return {
    generatedAt: timestamp(value.generatedAt),
    today: {
      tokens: value.today.tokens,
      publicContributors: count(value.today.publicContributors),
      anonymousContributors: count(value.today.anonymousContributors),
    },
    trend7d: days(value.trend7d, 7).map(row => ({ day: row.day, tokens: count(row.tokens) })),
    growth30d: days(value.growth30d, 30).map(row => ({ day: row.day, contributors: count(row.contributors), tokens: count(row.tokens) })),
    modelShare: shares(value.modelShare, 'model', name => modelName(name, sensitive)),
    channelShare: shares(value.channelShare, 'channel', channelName),
    split: { input: count(value.split?.input), output: count(value.split?.output) },
  }
}
