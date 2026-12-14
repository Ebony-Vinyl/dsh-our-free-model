/**
 * The canonical bytes an installed user should receive for a repository file.
 *
 * `.gitattributes` says `* text=auto eol=lf`, so an editor on Windows can leave
 * the *working tree* in CRLF without changing the intended LF release bytes.
 * Normalizing here keeps the manifest stable across working-tree line endings.
 * A blob already committed with CRLF is different: raw.githubusercontent and
 * jsDelivr serve that stored blob verbatim, so `release-e2e.mjs` independently
 * audits the Git index rather than passing its bytes through this helper.
 *
 * Both sides of that boundary — the builder that writes the manifest and the
 * end-to-end gate that reads it — have to mean the same thing by "the file",
 * which is why this lives in one place.
 */

const CRLF = Buffer.from('\r\n')
const LF = Buffer.from('\n')

/** @param {Buffer} body @returns {Buffer} */
export function publishedBytes(body) {
  // A NUL byte is the cheap tell for "binary", and git stores those verbatim —
  // normalizing one would corrupt the very digest the manifest exists to pin.
  if (body.includes(0) || !body.includes(CRLF)) return body
  const parts = []
  let from = 0
  while (true) {
    const at = body.indexOf(CRLF, from)
    if (at === -1) break
    parts.push(body.subarray(from, at), LF)
    from = at + CRLF.length
  }
  parts.push(body.subarray(from))
  return Buffer.concat(parts)
}
