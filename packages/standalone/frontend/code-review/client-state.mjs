export const COMMAND_POLL_MS = 15_000

export function createLatestGuard() {
  let current = 0
  return {
    begin() {
      current += 1
      return current
    },
    invalidate() {
      current += 1
    },
    isCurrent(token) {
      return token === current
    },
  }
}

export function shouldBootstrapCommandState(active) {
  return active === true
}

export function commandPollDelay(state) {
  return state?.timer ? COMMAND_POLL_MS : null
}

export function shouldClearReply(delivered, currentDraft, sentDraft) {
  return delivered === true && (sentDraft === undefined || currentDraft === sentDraft)
}

export function reviewTargetKey(review) {
  if (review?.mr?.repo && review?.mr?.iid) return `mr:${review.mr.repo}!${review.mr.iid}`
  return `review:${typeof review?.id === 'string' ? review.id : ''}`
}
