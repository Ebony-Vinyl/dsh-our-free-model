/*!
 * Adapted from the RTK command filters (rtk-ai/rtk, Apache-2.0). The emitted
 * markers are a wire format a model has been trained to read; see
 * LICENSE.
 */

/**
 * Compact a unified diff: keep every hunk header and every change, bounded.
 *
 * ## What a model needs from a diff
 *
 * Which files changed, how much, and what the change actually says. It does not
 * need the context lines a diff repeats for every hunk, and it cannot read a 40 KB
 * patch anyway — past a few hundred lines the detail is lost in the middle
 * regardless.
 *
 * So this keeps the file boundary, the hunk header, every added and removed line
 * (up to a per-hunk ceiling) and a short run of context. What it drops, it counts:
 * `... (3 lines truncated)` tells the model the hunk continues, while an
 * unexplained gap reads as the whole hunk.
 *
 * ## Why a truncated diff says so explicitly
 *
 * A diff cut short without a marker is dangerous: the model sees a
 * complete-looking patch that is missing changes, and may conclude the code is
 * already correct. The trailing sentence names the cause and tells the caller how
 * to get the rest, so reaching a wrong conclusion is not the easy path.
 *
 * @module src/token-saver/compact/filters/git-diff
 */

import { GIT_DIFF_HUNK_MAX_LINES } from '../constants.js'

const FILE_BOUNDARY = 'diff --git'
const HUNK_BOUNDARY = '@@'
const TRUNCATION_NOTE = '[diff truncated by OFM; disable tool-output compression and request the diff again]'

/** Decode runs of Git octal escapes together, keeping other UTF-8 text intact. */
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function unquotePath(path) {
  return path.replace(/(?:\\[0-3][0-7]{2})+|\\./g, escape => {
    // Retain escaped controls such as \n so a filename stays on one line.
    if (escape.length === 2) return escape === '\\"' || escape === '\\\\' ? escape[1] : escape
    const bytes = Uint8Array.from(escape.split('\\').slice(1), octal => Number.parseInt(octal, 8))
    try {
      const text = UTF8.decode(bytes)
      return /[\x00-\x1f\x7f]/.test(text) ? escape : text
    } catch {
      // A Unix filename can contain bytes outside UTF-8. Preserve their spelling.
      return escape
    }
  })
}

/** Git quotes each side of a rename independently, including its a/ or b/ prefix. */
function pathOfHeader(row) {
  const paths = row.slice(FILE_BOUNDARY.length + 1).replace(/\r$/, '')
  const quoted = paths.indexOf(' "b/')
  if (quoted >= 0 && paths.endsWith('"')) return unquotePath(paths.slice(quoted + 4, -1))

  // For a quoted source, skip any spaces and literal " b/" in its name.
  const source = /^"(?:[^"\\]|\\.)*"/.exec(paths)
  const marker = paths.indexOf(' b/', source?.[0].length ?? 0)
  if (source) return marker < 0 ? null : paths.slice(marker + 3)
  // An unquoted path can itself contain " b/". A unique delimiter whose two
  // sides match identifies an ordinary edit. Otherwise preserve ambiguous diffs.
  const markers = [...paths.matchAll(/ b\//g)].map(match => match.index)
  if (markers.length > 1) {
    const matches = markers.filter(index => paths.slice(2, index) === paths.slice(index + 3))
    return matches.length === 1 ? paths.slice(matches[0] + 3) : null
  }
  // A path such as 'my b/sub/file' contains the separator itself. For normal
  // edits the old and new names match. Keep ambiguous renames verbatim.
  if (marker >= 0 && paths.indexOf(' b/', marker + 3) >= 0) {
    const middle = (paths.length - 1) / 2
    if (!paths.startsWith(' b/', middle) || paths.slice(2, middle) !== paths.slice(middle + 3)) return null
    return paths.slice(middle + 3)
  }
  return marker < 0 ? 'unknown' : paths.slice(marker + 3)
}

/**
 * Walk the diff once, accumulating output.
 *
 * `shown` resets at each boundary, so the ceiling applies per hunk rather than to
 * the whole patch — a patch with many small hunks should show all of them.
 */
export function gitDiff(input, maxLines = 500) {
  const output = []
  let file = ''
  let added = 0
  let removed = 0
  let shown = 0
  let omitted = 0
  let remaining = null
  let truncated = false

  const flushOmitted = () => {
    if (omitted === 0) return
    output.push(`  ... (${omitted} lines truncated)`)
    truncated = true
    omitted = 0
  }

  const flushCounts = () => {
    if (file && (added > 0 || removed > 0)) output.push(`  +${added} -${removed}`)
  }

  let offset = 0
  for (;;) {
    const newline = input.indexOf('\n', offset)
    const end = newline < 0 ? input.length : newline
    const row = input.slice(offset, end)

    if (row.startsWith(FILE_BOUNDARY) || row.startsWith(HUNK_BOUNDARY)) {
      flushOmitted()
      shown = 0
      if (row.startsWith(HUNK_BOUNDARY)) {
        // The header counts both sides. Once they are exhausted, --- and +++
        // may be file headers in a plain multi-file unified diff.
        const range = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(row)
        remaining = range ? Number(range[1] ?? 1) + Number(range[2] ?? 1) : Infinity
        output.push(`  ${row}`)
      } else {
        remaining = null
        flushCounts()
        file = pathOfHeader(row)
        if (file === null) return input
        if (file === null) return input
        output.push(`\n${file}`)
        added = 0
        removed = 0
      }
    } else if (remaining !== null) {
      // Without a new Git file boundary these headers belong to another file.
      // Keep the full patch instead of attributing its changes to the last file.
      if (remaining <= 0 && row.startsWith('--- ')) return input
      // Inside a hunk only the first character marks a change. The next two
      // can be part of a SQL comment or another literal --- / +++ line.
      const isAddition = row[0] === '+'
      const isDeletion = row[0] === '-'
      if (row[0] === ' ') remaining -= 2
      if (isAddition || isDeletion) {
        remaining -= 1
        if (isAddition) added += 1
        else removed += 1
        if (shown < GIT_DIFF_HUNK_MAX_LINES) {
          output.push(`  ${row}`)
          shown += 1
        } else {
          omitted += 1
        }
      } else if (shown > 0 && shown < GIT_DIFF_HUNK_MAX_LINES && row[0] !== '\\') {
        // Context is kept only while there is room, and only after the first
        // change, so a hunk's leading context does not eat the budget. A `\` row
        // is the "no newline at end of file" marker and carries no code.
        output.push(`  ${row}`)
        shown += 1
      }
    }

    if (output.length >= maxLines) {
      output.push('\n... (more changes truncated)')
      truncated = true
      break
    }
    if (newline < 0) break
    offset = newline + 1
  }

  flushOmitted()
  flushCounts()
  if (truncated) output.push(TRUNCATION_NOTE)
  return output.join('\n')
}

gitDiff.filterName = 'git-diff'
