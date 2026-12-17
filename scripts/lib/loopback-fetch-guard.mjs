export function createLoopbackFetchGuard(fetchImpl = globalThis.fetch) {
  return async (input, init) => {
    const target = new URL(input instanceof Request ? input.url : String(input))
    if (!['http:', 'https:'].includes(target.protocol)
      || !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)
      || target.username || target.password) {
      throw new Error('test fetch only allows loopback HTTP URLs')
    }
    return fetchImpl(input, { ...init, redirect: 'error' })
  }
}
