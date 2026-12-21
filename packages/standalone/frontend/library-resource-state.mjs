export function isScopedResource(resource) {
  return Boolean(resource && typeof resource.clientId === 'string' && resource.clientId.length > 0)
}
