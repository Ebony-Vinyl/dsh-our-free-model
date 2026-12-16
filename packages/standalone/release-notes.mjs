// The same search order is used by both release jobs and the desktop fallback.
export function releaseNotePaths(tag) {
  const version = tag.replace(/^v/, '')
  if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?$/.test(version)) return []
  return [`docs/releases/v${version}.md`, `docs/releases/${version}.md`]
}

export function hasReleaseBody(notes, tag) {
  if (typeof notes !== 'string') return false
  const body = notes.trim().replace(/^#+\s*/, '')
  return !!body && body !== tag && body !== tag.replace(/^v/, '')
}
