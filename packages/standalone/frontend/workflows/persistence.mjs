export async function flushBeforeChange({ dirty, saving, save }) {
  if (!dirty && !saving) return true
  return Boolean(await save())
}

export function createRequestEpoch() {
  let sequence = 0
  let active
  return {
    begin() {
      const current = ++sequence
      active?.abort()
      const controller = new AbortController()
      active = controller
      return {
        signal: controller.signal,
        isCurrent: () => current === sequence && !controller.signal.aborted,
        finish: () => { if (active === controller) active = undefined },
      }
    },
    invalidate() {
      sequence++
      active?.abort()
      active = undefined
    },
  }
}

/**
 * Draft protection for edits that outlive the workflow page.
 *
 * Entries are keyed by workflow id so a later mount can wait for an in-flight
 * save and restore an unsaved draft instead of overwriting it with a stale GET.
 *
 * @typedef {{ workflow: any, viewport: any, conflict?: boolean, baseRevision?: number }} WorkflowDraft
 * @typedef {{ pending: Promise<boolean> | null, draft: WorkflowDraft | null, error: string }} WorkflowDraftEntry
 */
export function createWorkflowDraftStore() {
  /** @type {Map<string, WorkflowDraftEntry>} */
  const entries = new Map()
  /** @param {string} id */
  const ensure = id => {
    let entry = entries.get(id)
    if (!entry) {
      entry = { pending: null, draft: null, error: '' }
      entries.set(id, entry)
    }
    return entry
  }
  return {
    /**
     * @param {string} id
     * @param {WorkflowDraft | null | undefined} draft
     */
    remember(id, draft) {
      if (!id || !draft) return
      ensure(id).draft = draft
    },
    /**
     * @param {string} id
     * @param {WorkflowDraft | null | undefined} draft
     * @param {Promise<boolean> | null} pending
     */
    beginSave(id, draft, pending) {
      if (!id) return
      const entry = ensure(id)
      if (draft) entry.draft = draft
      entry.pending = pending ?? null
      entry.error = ''
    },
    /**
     * @param {string} id
     * @param {{ ok?: boolean, draft?: WorkflowDraft | null, error?: string }} [result]
     */
    finishSave(id, { ok = false, draft = null, error = '' } = {}) {
      if (!id) return
      if (ok && !draft) {
        entries.delete(id)
        return
      }
      const entry = ensure(id)
      entry.pending = null
      if (draft) entry.draft = draft
      entry.error = ok ? '' : String(error ?? '')
    },
    /**
     * @param {string} id
     * @returns {Promise<WorkflowDraftEntry | null>}
     */
    async wait(id) {
      let entry = entries.get(id)
      while (entry?.pending) {
        const pending = entry.pending
        try { await pending } catch { /* The save loop records failures on the draft entry. */ }
        const next = entries.get(id)
        if (!next) return null
        if (next.pending === pending) break
        entry = next
      }
      return entries.get(id) ?? null
    },
    /**
     * @param {string} id
     * @returns {WorkflowDraftEntry | null}
     */
    peek(id) {
      return entries.get(id) ?? null
    },
    /** @param {string} id */
    clear(id) {
      entries.delete(id)
    },
  }
}

export const workflowDrafts = createWorkflowDraftStore()

export function createWorkflowLoader() {
  const epoch = createRequestEpoch()
  let pending = null
  const releasePending = () => {
    const owned = pending
    pending = null
    owned?.settle()
  }
  return {
    async load({ flush, start, fetch, commit, fail, finish }) {
      const request = epoch.begin()
      const lifecycle = {
        started: false,
        settled: false,
        settle() {
          if (!lifecycle.started || lifecycle.settled) return
          lifecycle.settled = true
          if (pending === lifecycle) pending = null
          finish?.()
        },
      }
      try {
        if (!(await flush()) || !request.isCurrent()) return false
        releasePending()
        lifecycle.started = true
        pending = lifecycle
        start?.()
        const value = await fetch(request.signal)
        if (!request.isCurrent() || !(await flush()) || !request.isCurrent()) return false
        commit(value, request.isCurrent)
        return true
      } catch (reason) {
        if (request.isCurrent()) fail(reason)
        return false
      } finally {
        if (request.isCurrent()) {
          if (lifecycle.started) lifecycle.settle()
          else releasePending()
        }
        request.finish()
      }
    },
    invalidate() {
      epoch.invalidate()
      releasePending()
    },
  }
}
