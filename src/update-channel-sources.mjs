/**
 * Dependency-free release-channel constants shared by the plugin updater and
 * the standalone/desktop updater. Kept separate from src/updater.js because
 * the standalone package does not ship the plugin self-upgrader, but it does
 * read the same signed stable-channel pointer.
 */

export const UPDATE_REPO = 'Ebony-Vinyl/dsh-our-free-model'

export const STABLE_MANIFEST_SOURCES = Object.freeze([
  `https://raw.githubusercontent.com/${UPDATE_REPO}/channels/stable.json`,
  `https://cdn.jsdelivr.net/gh/${UPDATE_REPO}@channels/stable.json`,
  `https://gcore.jsdelivr.net/gh/${UPDATE_REPO}@channels/stable.json`,
  `https://gh-proxy.com/https://raw.githubusercontent.com/${UPDATE_REPO}/channels/stable.json`,
  `https://v4.gh-proxy.org/https://raw.githubusercontent.com/${UPDATE_REPO}/channels/stable.json`,
])

/**
 * The Ed25519 public key (SPKI, base64) every release manifest and stable
 * pointer must be signed with before it may be installed. The matching private
 * key lives with the publisher; it is deliberately not in this repository.
 */
export const PINNED_MANIFEST_PUBLIC_KEY = 'MCowBQYDK2VwAyEAeLdSVwYFyazc2PIBC0oLsvo4LghGEQz9iXIl3CqRuXI='
