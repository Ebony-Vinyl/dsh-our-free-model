/**
 * Model ids are the only place the local ledger records provenance. Public ids
 * are encoded (`ofm-native:pkg:provider:model`), so these helpers decode them
 * without guessing at a catalog that may have been uninstalled since.
 */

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
