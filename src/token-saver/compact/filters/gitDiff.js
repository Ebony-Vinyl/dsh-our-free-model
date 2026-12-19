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

/** Where the path starts in an unquoted `diff --git a/x b/x` header. */
const PATH_MARKER = ' b/'

/** Shared codec for the byte escapes git writes into a quoted path. */
const UTF8 = new TextEncoder()
const TEXT = new TextDecoder()

/**
 * The new-side path a `diff --git` header names.
 *
 * With `core.quotePath` on — git's default — any name holding a byte outside
 * printable ASCII is C-quoted in whole, escapes included:
 *
 *     diff --git "a/\344\270\255\346\226\207.txt" "b/\344\270\255\346\226\207.txt"
 *
 * There is no ` b/` in that line: the separator sits between a closing and an
 * opening quote. The old rule therefore found no marker and labelled the file
 * `unknown`, and a patch touching three Chinese filenames printed the same
 * `unknown` three times — the one fact the line exists to carry. A quoted name
 * can also hold a space, which is why the quoted form is parsed by quotes rather
 * than by the unquoted separator.
 */
function pathOfHeader(row) {
  const rest = row.slice(FILE_BOUNDARY.length).trim()
  if (!rest.startsWith('"')) {
    const marker = rest.indexOf(PATH_MARKER)
    return marker < 0 ? 'unknown' : rest.slice(marker + PATH_MARKER.length)
  }
  const names = []
  for (let index = 0; index < rest.length && names.length < 2;) {
    if (rest[index] !== '"') { index += 1; continue }
    // A backslash escapes one byte (`\ooo`) or one character (`\"`, `\\`).
    let end = index + 1
    while (end < rest.length && rest[end] !== '"') end += rest[end] === '\\' ? 2 : 1
    names.push(unquotePath(rest.slice(index, Math.min(end + 1, rest.length))))
    index = end + 1
  }
  const name = names[1] ?? names[0] ?? ''
  return name.startsWith('b/') ? name.slice(2) : name
}

/**
 * Undo git's C quoting: `\ooo` is one raw byte, `\t` / `\"` / `\\` and their
 * siblings are the characters they name, and anything else stands for itself.
 *
 * The bytes are decoded together at the end, so a multi-byte character split
 * across octal escapes reassembles rather than becoming replacement text.
 */
function unquotePath(text) {
  if (text.length < 2 || !text.startsWith('"') || !text.endsWith('"')) return text
  const body = text.slice(1, -1)
  const bytes = []
  const escapes = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 }
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]
    if (char !== '\\') { bytes.push(...UTF8.encode(char)); continue }
    const octal = /^[0-7]{1,3}/.exec(body.slice(index + 1))
    if (octal !== null) {
      bytes.push(Number.parseInt(octal[0], 8))
      index += octal[0].length
      continue
    }
    const byte = escapes[body[index + 1]]
    if (byte === undefined) continue
    bytes.push(byte)
    index += 1
  }
  return TEXT.decode(Uint8Array.from(bytes))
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
  let inHunk = false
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
      inHunk = row.startsWith(HUNK_BOUNDARY)
      if (inHunk) {
        output.push(`  ${row}`)
      } else {
        flushCounts()
        file = pathOfHeader(row)
        output.push(`\n${file}`)
        added = 0
        removed = 0
      }
    } else if (inHunk) {
      // `+++` / `---` are file headers that appear inside a hunk, not changes.
      const isAddition = row[0] === '+' && !row.startsWith('+++')
      const isDeletion = row[0] === '-' && !row.startsWith('---')
      if (isAddition) added += 1
      if (isDeletion) removed += 1
      if (isAddition || isDeletion) {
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
