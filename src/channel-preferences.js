const MAX = 500
const KEY = /^(?:classic:[a-z][a-z0-9._-]{0,63}|native:[a-z][a-z0-9._-]{1,47}\/[a-z][a-z0-9._-]{1,47})$/

const clean = value => {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const output = []
  for (const item of value.slice(0, MAX)) {
    if (typeof item !== 'string' || !KEY.test(item) || seen.has(item)) continue
    seen.add(item)
    output.push(item)
  }
  return output
}

export function normalizeChannelPreferences(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  return { order: clean(source.order), hidden: clean(source.hidden) }
}

export function channelPreferenceKey(source, id) {
  return source === 'native' ? `native:${id}` : `classic:${id}`
}
