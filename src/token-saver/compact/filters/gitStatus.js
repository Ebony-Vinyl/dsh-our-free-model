/*!
 * Adapted from the RTK command filters (rtk-ai/rtk, Apache-2.0). The emitted
 * markers are a wire format a model has been trained to read; see
 * LICENSE.
 */

/**
 * Compact `git status`, in both of its dialects.
 *
 * ## Two dialects, one parser
 *
 * Porcelain output is two status columns plus a path, one line per file. Long-form
 * output is prose with `modified:   path` sections. The wire gives no hint which
 * one a tool used, so both are parsed here.
 *
 * This matters more than it looks: a porcelain-only parser silently reports
 * "clean" for long-form input, and a model reading "clean" concludes there is
 * nothing to commit while edits sit unstaged. A false "clean" is the worst answer
 * a status summary can give.
 *
 * ## What is kept
 *
 * The branch, an exact count per category, and enough path samples to recognise
 * one's own work — not a hundred lines of per-file ceremony. Counts stay exact
 * when the sample list is capped, because "12 modified" is the useful fact and
 * the twelve names are not.
 *
 * Unmerged paths (`UU`, `AA`, `DD`, `AU`, `UD`, `UA`, `DU`) are counted apart
 * from the three categories and never listed as staged or modified: a merge in
 * progress is exactly the state where "ready to commit" is the wrong answer.
 *
 * @module src/token-saver/compact/filters/git-status
 */

import { STATUS_MAX_FILES, STATUS_MAX_UNTRACKED } from '../constants.js'

/** Porcelain row: two status columns, a space, then the path. */
const PORCELAIN_ROW = /^(?!  )[ MADRCTU?!][ MADRCTU?!] /

/** Long-form row: `modified:   path` and its siblings. */
const LONG_FORM_ROW = /^\s*(modified|new file|deleted|renamed|copied|typechange):\s+(.+)$/
const LONG_FORM_CONFLICT = /^\s*(?:both (?:added|deleted|modified)|(?:added|deleted) by (?:us|them)):\s+\S/
const LONG_FORM_HEADING = /^(Changes to be committed|Changes not staged for commit|Untracked files|Unmerged paths|Ignored files):$/

/** Index column letters that mean "staged". Unmerged pairs are handled apart. */
const STAGED_LETTERS = 'MADRCT'

/**
 * The seven `XY` pairs porcelain v1 prints for an unmerged path (`git status`
 * short format). Both columns describe the merge here, so neither one is the
 * index or the worktree state: `AA` is not "added and ready to commit", it is
 * "added on both sides", and `UD` is not "staged delete plus worktree delete".
 * Any of these pairs means the file cannot be committed until it is resolved.
 */
const UNMERGED_PAIRS = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])

/** The three categories, in output order. */
const STAGED = 0
const MODIFIED = 1
const UNTRACKED = 2

const SECTIONS = [
  { label: '+ Staged', limit: STATUS_MAX_FILES },
  { label: '~ Modified', limit: STATUS_MAX_FILES },
  { label: '? Untracked', limit: STATUS_MAX_UNTRACKED },
]

export function gitStatus(input) {
  // No newline and no content: an empty status, which is a fact worth stating.
  if (!input.includes('\n') && !input.trim()) return 'Clean working tree'

  const counts = [0, 0, 0]
  const samples = [[], [], []]
  const record = (category, path) => {
    counts[category] += 1
    if (samples[category].length < SECTIONS[category].limit) samples[category].push(path)
  }
  let branch = ''
  let conflicts = 0
  let section = ''

  let offset = 0
  for (;;) {
    const newline = input.indexOf('\n', offset)
    const end = newline < 0 ? input.length : newline
    const row = input.slice(offset, end).replace(/\r$/, '')

    const heading = /^On branch (\S+)/.exec(row)
    const sectionHeading = LONG_FORM_HEADING.exec(row)
    if (heading) {
      branch = heading[1]
    } else if (row.startsWith('##')) {
      // Porcelain branch header, e.g. `## main...origin/main`.
      branch = row.slice(2).trimStart()
    } else if (sectionHeading) {
      section = sectionHeading[1]
    } else if (row === '') {
      section = ''
    } else if (section === 'Untracked files') {
      // Git indents hints with spaces and paths with a tab. A path can start
      // with parentheses or even look like a labelled row from another section.
      if (/^[\t ]+\S/.test(row) && !/^ +\(use /.test(row)) record(UNTRACKED, row.trim())
    } else if (PORCELAIN_ROW.test(row)) {
      const path = row.slice(3)
      if (row.startsWith('??')) {
        record(UNTRACKED, path)
      } else if (UNMERGED_PAIRS.has(row.slice(0, 2))) {
        // Checked before the per-column rules: reading `AA`/`DD` as staged or
        // `UD` as modified both hides the conflict and invents a committable
        // change that is not there.
        conflicts += 1
      } else {
        // Column 1 is the index, column 2 the worktree; a file can be in both.
        if (STAGED_LETTERS.includes(row[0])) record(STAGED, path)
        if (row[1] === 'A' || row[1] === 'M' || row[1] === 'D' || row[1] === 'T') record(MODIFIED, path)
      }
    } else if (section !== 'Ignored files') {
      const detail = LONG_FORM_ROW.exec(row)
      if (LONG_FORM_CONFLICT.test(row)) {
        conflicts += 1
      } else if (detail) {
        const staged = section === 'Changes to be committed'
          || (!section && ['new file', 'renamed', 'copied'].includes(detail[1]))
        record(staged ? STAGED : MODIFIED, detail[2].trim())
      }
    }

    if (newline < 0) break
    offset = newline + 1
  }

  const output = branch ? [`* ${branch}`] : []
  for (const index of [STAGED, MODIFIED, UNTRACKED]) {
    const count = counts[index]
    if (count === 0) continue
    output.push(`${SECTIONS[index].label}: ${count} files`)
    for (const path of samples[index]) output.push(`   ${path}`)
    if (count > samples[index].length) output.push(`   ... +${count - samples[index].length} more`)
  }
  if (conflicts > 0) output.push(`conflicts: ${conflicts} files`)
  // An empty status is a fact the model must be told explicitly: silence reads as
  // "the command failed", and the model then runs status again.
  if (conflicts === 0 && counts.every(count => count === 0)) output.push('clean — nothing to commit')
  return output.join('\n')
}

gitStatus.filterName = 'git-status'
