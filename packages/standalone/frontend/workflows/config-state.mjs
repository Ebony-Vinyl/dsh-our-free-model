export function usesForcedJson(config) {
  return Boolean(config && typeof config === 'object' && config.json === true)
}

export function removeForcedJson(config) {
  if (!usesForcedJson(config)) return config
  const next = { ...config }
  delete next.json
  return next
}
