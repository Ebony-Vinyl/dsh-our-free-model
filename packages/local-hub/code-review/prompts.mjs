import { invalid } from './errors.mjs'
import { safeText } from './util.mjs'

// Local Hub's publicJson rejects any single string longer than 16,000 chars.
const MAX_PROMPT = 14_000

/**
 * Build an editable "Fix with AI" prompt. It is intentionally never sent by
 * this module: copying or handing it to a workflow is an explicit user action.
 */
export function buildFixPrompt(review, { findingIds, includeNits = false } = {}) {
  const findings = Array.isArray(review?.findings) ? review.findings : []
  let selected
  if (Array.isArray(findingIds) && findingIds.length > 0) {
    const wanted = new Set(findingIds)
    const known = new Set(findings.map(finding => finding.id))
    for (const id of wanted) if (!known.has(id)) invalid('UNKNOWN_FINDING')
    selected = findings.filter(finding => wanted.has(finding.id))
  } else {
    selected = findings.filter(finding =>
      !finding.resolved && !finding.ignored && (includeNits || String(finding.severity).toLowerCase() !== 'nitpick'))
  }
  if (!selected.length) invalid('NO_FINDINGS')
  selected = selected.slice(0, 50)
  const head = [
    'You are fixing review findings in the current workspace.',
    `Repository: ${safeText(review.workspaceName ?? 'Workspace', 120, { allowNewlines: false })}`,
    `Branch: ${safeText(review.branch ?? 'unknown', 200, { allowNewlines: false })}`,
    `Review scope: ${safeText(review.scope ?? 'unknown', 40, { allowNewlines: false })}${review.base ? ` (base ${safeText(review.base, 200, { allowNewlines: false })})` : ''}`,
    `Review engine: ${safeText(review.engine ?? 'unknown', 40, { allowNewlines: false })}`,
  ]
  if (review.summary) head.push('', `Review summary:\n${safeText(review.summary, 4000)}`)
  head.push('', 'Findings to fix:')
  const blocks = selected.map((finding, index) => {
    const location = finding.line ? `${finding.file}:${finding.line}` : finding.file
    const lines = [`## ${index + 1}. [${finding.severity}] ${location} — ${finding.title}`]
    if (finding.category && finding.category !== 'Potential Issue') lines.push(`Category: ${finding.category}`)
    if (finding.body) lines.push(safeText(finding.body, 6000))
    if (finding.codegenInstructions) lines.push(`Suggested approach: ${safeText(finding.codegenInstructions, 4000)}`)
    return { finding, text: lines.join('\n') }
  })
  const tail = [
    'Instructions:',
    '- Work only on the findings above and keep the change focused.',
    '- Inspect the surrounding code before editing; do not invent files, APIs or line numbers.',
    '- Preserve unrelated behavior and existing user changes.',
    '- Run the relevant tests or checks after fixing and report what you changed and verified.',
    '- This prompt is editable. Review it before sending it to an agent.',
  ].join('\n')
  const headText = head.join('\n')
  let included = blocks
  let prompt = [headText, ...blocks.map(block => block.text), tail].join('\n\n')
  if (prompt.length > MAX_PROMPT) {
    const reserve = 180
    let budget = MAX_PROMPT - headText.length - tail.length - reserve
    const kept = []
    for (const block of blocks) {
      const separator = kept.length ? 2 : 0
      if (block.text.length + separator <= budget) {
        kept.push(block)
        budget -= block.text.length + separator
        continue
      }
      if (budget > 300) kept.push({ finding: block.finding, text: `${block.text.slice(0, budget - 2)}…` })
      break
    }
    included = kept
    const omitted = blocks.length - kept.length
    prompt = [headText, ...kept.map(block => block.text), tail + (omitted > 0 ? `\n\n(${omitted} finding(s) omitted to fit the prompt budget.)` : '')].join('\n\n')
  }
  return { prompt: safeText(prompt, MAX_PROMPT), findingIds: included.map(block => block.finding.id) }
}
