/** Serialize short credential commits per store and ref, without locking network requests. */
const stores = new WeakMap<object, Map<string, Promise<void>>>()

export async function withCredentialWriteLock<T>(
  store: object,
  ref: string,
  action: () => Promise<T>,
): Promise<T> {
  let pending = stores.get(store)
  if (!pending) { pending = new Map(); stores.set(store, pending) }
  const previous = pending.get(ref)
  let release!: () => void
  const next = new Promise<void>(resolve => { release = resolve })
  pending.set(ref, next)
  try {
    if (previous) await previous
    return await action()
  } finally {
    release()
    if (pending.get(ref) === next) pending.delete(ref)
  }
}
