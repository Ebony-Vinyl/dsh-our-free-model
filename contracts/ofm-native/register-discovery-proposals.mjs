import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { digest, inside, readJson, requireValue, writeJson } from './common.mjs'
import { analyzeDiscovery, loadDiscoveryInputs, proposeDiscoveryTasks } from './discovery.mjs'
import { syncScope } from './inventory.mjs'

const control = '\u5de5\u7a0b\u63a7\u5236/OFM-MARKET-01'
const catalog = 'catalog/ofm-market-01'
const markerStart = '<!-- BEGIN generated D01 proposals -->'
const markerEnd = '<!-- END generated D01 proposals -->'
const typeLabels = {
  SOURCE_COLLECTION: '\u6765\u6e90\u7248\u672c\u3001\u5f52\u6863\u3001\u4f9d\u8d56\u95ed\u5305\u4e0e\u8eab\u4efd\u590d\u6838',
  CAPABILITY_FREEZE: '\u80fd\u529b\u8fb9\u754c\u4e0e\u884c\u4e3a oracle \u51bb\u7ed3',
  EXCLUSION_IDENTITY_REVIEW: '\u6392\u9664\u8eab\u4efd\u4e0e\u6df7\u5408\u8d21\u732e\u590d\u6838',
  EXISTING_TASK_DELTA_REVIEW: '\u73b0\u6709\u4efb\u52a1\u5dee\u5f02\u4e0e\u8d21\u732e\u95ed\u5408',
  INDEPENDENT_IMPLEMENTATION: '\u589e\u91cf\u72ec\u7acb\u5b9e\u73b0\u4e0e\u9a8c\u6536',
  FINAL_DISCOVERY_CLOSURE: '\u5168\u6e90\u6700\u7ec8\u590d\u626b\u4e0e\u5019\u9009\u95ed\u5408',
}

function recordLabel(task, recordsById) {
  if (task.type === 'FINAL_DISCOVERY_CLOSURE') return '\u6240\u6709\u53d1\u73b0\u6765\u6e90\u4e0e\u589e\u91cf\u76ee\u6807'
  const names = task.recordIds.map(id => recordsById.get(id)?.package).filter(Boolean)
  return [...new Set(names)].slice(0, 3).join(', ') || task.recordIds.join(', ')
}

function plannedCommands(task) {
  const scope = 'discovery-proposal'
  const target = `node scripts/ofm-check.mjs --scope ${scope} --task ${task.id}`
  const commands = [`${target} --fixtures --extensions-root ../ofm-extensions`]
  if (task.type === 'FINAL_DISCOVERY_CLOSURE') commands.push('node scripts/ofm-check.mjs --scope discovery-closure --extensions-root ../ofm-extensions')
  return commands
}

function taskMapRow(proposal) {
  return {
    id: proposal.id,
    title: `${typeLabels[proposal.type]} / ${proposal.id}`,
    dependsOn: proposal.dependsOn,
    selector: 'discovery-proposal',
    allowedFiles: proposal.exclusiveDomains,
    exclusiveDomains: proposal.exclusiveDomains,
    steps: proposal.requiredEvidence,
    status: 'NOT_STARTED',
    family: 'discovery',
    proposalType: proposal.type,
    recordIds: proposal.recordIds,
    sourceIdentity: proposal.sourceIdentity ?? null,
    source: proposal.source ?? null,
    existingRegistryTaskIds: proposal.existingRegistryTaskIds ?? [],
    contributionKinds: proposal.contributionKinds ?? [],
    sourceEvidence: proposal.sourceEvidence ?? [],
    unresolved: proposal.unresolved ?? [],
    plannedCommands: plannedCommands(proposal),
  }
}

function renderTaskCard(proposal, analysis, taskRow) {
  const recordsById = new Map(analysis.records.map(record => [record.recordId, record]))
  const label = recordLabel(proposal, recordsById)
  const required = proposal.requiredEvidence.map(item => `- [ ] ${item}`).join('\n')
  const sources = (proposal.sourceEvidence ?? []).map(item => `- \`${item.root}:${item.path}\` SHA-256 \`${item.sha256}\`${item.url ? ` — ${item.url}` : ''}${item.npmIntegrity ? `; npm integrity \`${item.npmIntegrity}\`` : ''}`).join('\n')
    || '- \u672a\u9501\u5b9a\uff1b\u4fdd\u7559\u4e3a\u5f85\u91c7\u96c6\u9879\uff0c\u4e0d\u4ee5 latest \u66ff\u6362\u7f3a\u5931\u7248\u672c\u3002'
  const unresolved = (proposal.unresolved ?? []).map(item => `- \`${item}\``).join('\n')
    || '- \u4efb\u52a1\u5c1a\u672a\u6267\u884c\uff1b\u6ce8\u518c\u4e0d\u4ee3\u8868\u6765\u6e90\u3001\u5b9e\u73b0\u6216\u884c\u4e3a\u5df2\u95ed\u5408\u3002'
  const domains = proposal.exclusiveDomains.map(item => `- \`${item}\``).join('\n')
  const commands = taskRow.plannedCommands.map(item => `- \`${item}\``).join('\n')
  const deps = proposal.dependsOn.map(id => `\`${id}\``).join(', ') || '\u65e0'
  return `# D01 \u589e\u91cf\u4efb\u52a1\uff1a${proposal.id}\n\n\u72b6\u6001\uff1a**NOT_STARTED**\uff1b\u6b64\u5361\u767b\u8bb0\u51bb\u7ed3\u7684\u72ec\u7acb\u5de5\u4f5c\u5355\u5143\uff0c\u4e0d\u8868\u793a\u5df2\u5b8c\u6210\u6765\u6e90\u3001\u5b9e\u73b0\u3001\u5236\u54c1\u6216\u771f\u5b9e\u884c\u4e3a\u9a8c\u6536\u3002\n\n## \u76ee\u6807\n\n${typeLabels[proposal.type]}\uff1a\`${label}\`\uff08\u6765\u6e90\u8bb0\u5f55 \`${proposal.recordIds.join(', ')}\`\uff09\u3002\u4fdd\u7559\u51bb\u7ed3\u8303\u56f4\uff1b\u65b0\u53d1\u73b0\u7ee7\u7eed\u8ffd\u52a0\u4efb\u52a1\uff0c\u4e0d\u4ee5\u5df2\u6ce8\u518c\u7684\u6570\u91cf\u4f5c\u4e3a\u8303\u56f4\u4e0a\u9650\u3002\n\n## \u4f9d\u8d56\n\n${deps}\n\n## \u72ec\u5360\u6587\u4ef6\u57df\n\n${domains}\n\n\u4e0d\u4fee\u6539\u5176\u4ed6\u5305\u3001\u516c\u5171 SDK/lib/registry/signature \u6216\u5bbf\u4e3b\u5165\u53e3\uff1b\u9700\u8de8\u57df\u65f6\u4ea4\u7ed9\u76f8\u5173\u96c6\u6210\u4efb\u52a1\u3002\n\n## \u4efb\u52a1\u7ec6\u8282\n\n- \u7c7b\u578b\uff1a\`${proposal.type}\`\n- \u6765\u6e90\u8eab\u4efd\uff1a\`${proposal.sourceIdentity ?? 'UNRESOLVED'}\`\n- \u65e2\u6709 registry \u4efb\u52a1\uff1a${(proposal.existingRegistryTaskIds ?? []).map(id => `\`${id}\``).join(', ') || '\u65e0\uff1b\u4e0d\u4ee3\u8868\u53ef\u81ea\u52a8\u53bb\u91cd'}\n- \u8d21\u732e\u7c7b\u578b\uff1a${(proposal.contributionKinds ?? []).join(', ') || '\u5f85\u6e90\u7801\u590d\u6838'}\n- \u5c1a\u672a\u95ed\u5408\u7684\u5dee\u96c6\uff1a\n${unresolved}\n\n## \u6765\u6e90\u8bc1\u636e\n\n${sources}\n\n## \u9a8c\u95e8\n\n${commands}\n\n${required}\n\n- [ ] \u524d\u53f0\u72ec\u7acb\u590d\u8dd1\u5e76\u6838\u5bf9\u6e90\u7801\u3001\u5236\u54c1\u3001\u6587\u4ef6\u57df\u548c\u8bc1\u636e\u7ed1\u5b9a\u3002\n- [ ] \u771f\u5b9e\u8d26\u53f7\u6216\u5916\u90e8\u884c\u4e3a\u7f3a\u5931\u65f6\u4fdd\u7559 NOT_RUN/BLOCKED\uff0c\u4e0d\u7528 fixture \u66ff\u4ee3\u3002\n\n\u673a\u5236 fixture \u53ea\u9a8c\u8bc1\u4efb\u52a1\u8bb0\u5f55\u53ef\u590d\u73b0\uff0c\u4e0d\u4f1a\u6d88\u9664\u4e0a\u8ff0\u4efb\u4f55\u5f85\u9a8c\u9879\u3002\n`
}

function renderDocRows(proposals, analysis, rows) {
  const recordsById = new Map(analysis.records.map(record => [record.recordId, record]))
  return proposals.tasks.map(proposal => {
    const formal = rows.find(row => row.id === proposal.id)
    const label = recordLabel(proposal, recordsById).replaceAll('|', '\\|')
    const deps = proposal.type === 'FINAL_DISCOVERY_CLOSURE'
      ? `all ${proposal.dependsOn.length} registered proposal tasks (exact DAG in inventories/task-map.json)`
      : proposal.dependsOn.join(', ')
    return {
      taskList: `| [${proposal.id}](tasks/${proposal.id}.md) | ${formal.title} | NOT_STARTED | extensions ${formal.allowedFiles.join('; ')} | ${deps} | 2 | — |`,
      acceptance: `| [${proposal.id}](tasks/${proposal.id}.md) | NOT_STARTED | NOT_RUN | NOT_RUN | ${proposal.type}; ${label} | — |`,
    }
  })
}

function insertRowsAfter(text, anchor, rows, label) {
  requireValue(!text.includes(markerStart), `generated proposal block already exists in ${label}`)
  const lines = text.split(/\r?\n/)
  const matches = lines.reduce((found, line, index) => line.includes(anchor) ? [...found, index] : found, [])
  requireValue(matches.length === 1, `expected one insertion anchor in ${label}; found ${matches.length}`)
  lines.splice(matches[0] + 1, 0, markerStart, ...rows, markerEnd)
  return lines.join('\n')
}

function writeTextIfExpected(file, text) {
  fs.writeFileSync(file, text, 'utf8')
}

export function prepareRegistration(hostRoot, extensionsRoot) {
  const analysis = analyzeDiscovery(loadDiscoveryInputs(hostRoot, extensionsRoot))
  const proposals = proposeDiscoveryTasks(analysis)
  const storedAnalysis = readJson(inside(extensionsRoot, `${catalog}/discovery-analysis.json`))
  const storedProposals = readJson(inside(extensionsRoot, `${catalog}/discovery-tasks.proposed.json`))
  requireValue(digest(storedAnalysis) === digest(analysis), 'D01_ANALYSIS_STALE_OR_TAMPERED; refresh before registration')
  requireValue(digest(storedProposals) === digest(proposals), 'D01_PROPOSALS_STALE_OR_TAMPERED; refresh before registration')
  requireValue(proposals.acceptance === 'NOT_RUN', 'D01_PROPOSALS_MUST_REMAIN_UNACCEPTED')

  const taskPath = inside(hostRoot, `${control}/inventories/task-map.json`)
  const originalTasks = readJson(taskPath)
  const originalIds = new Set(originalTasks.map(task => task.id))
  const proposalIds = new Set(proposals.tasks.map(task => task.id))
  for (const proposal of proposals.tasks) {
    requireValue(!originalIds.has(proposal.id), `proposal already registered; inspect before retry: ${proposal.id}`)
    requireValue(proposal.dependsOn.every(id => originalIds.has(id) || proposalIds.has(id)), `unresolved dependency: ${proposal.id}`)
    requireValue(proposal.exclusiveDomains.length > 0 && proposal.exclusiveDomains.every(domain => domain.startsWith('extensions:')), `invalid file domain: ${proposal.id}`)
    requireValue(Array.isArray(proposal.requiredEvidence) && proposal.requiredEvidence.length > 0, `missing evidence contract: ${proposal.id}`)
  }
  const rows = proposals.tasks.map(taskMapRow)
  const allTasks = [...originalTasks, ...rows]
  const f16 = allTasks.find(task => task.id === 'F16')
  const f23 = allTasks.find(task => task.id === 'F23')
  requireValue(f16 && f23 && allTasks.some(task => task.id === 'D01'), 'integration task missing')
  const implementationIds = proposals.tasks.filter(row => ['INDEPENDENT_IMPLEMENTATION', 'EXISTING_TASK_DELTA_REVIEW'].includes(row.type)).map(row => row.id)
  const closureId = 'D01-RESCAN-ALL-SOURCES'
  const finalClosure = rows.find(row => row.id === closureId)
  requireValue(finalClosure?.dependsOn.length === proposals.tasks.length - 1, 'final discovery task is missing dependencies')
  f16.dependsOn = [...new Set([...f16.dependsOn, ...implementationIds, closureId])]
  f23.dependsOn = [...new Set([...f23.dependsOn, closureId])]

  const tasksDirectory = inside(hostRoot, `${control}/tasks`)
  const cards = proposals.tasks.map(proposal => ({ file: inside(tasksDirectory, `${proposal.id}.md`), text: renderTaskCard(proposal, analysis, rows.find(row => row.id === proposal.id)) }))
  for (const card of cards) requireValue(!fs.existsSync(card.file), `task sheet already exists; inspect before registration: ${path.basename(card.file)}`)

  const taskListPath = inside(hostRoot, `${control}/TASK_LIST.md`)
  const acceptancePath = inside(hostRoot, `${control}/ACCEPTANCE.md`)
  let taskList = fs.readFileSync(taskListPath, 'utf8')
  let acceptance = fs.readFileSync(acceptancePath, 'utf8')
  requireValue(taskList.includes('initial 171') || taskList.includes('171'), 'TASK_LIST summary anchor missing')
  requireValue(acceptance.includes('17 \u9879 IN_PROGRESS') && acceptance.includes('154 \u9879 NOT_STARTED'), 'ACCEPTANCE summary anchor missing')
  const docRows = renderDocRows(proposals, analysis, rows)
  taskList = insertRowsAfter(taskList, '| [F26](tasks/F26.md)', docRows.map(row => row.taskList), 'TASK_LIST.md')
  acceptance = insertRowsAfter(acceptance, '| [F26](tasks/F26.md)', docRows.map(row => row.acceptance), 'ACCEPTANCE.md')
  const acceptanceHeading = acceptance.slice(0, acceptance.indexOf('\n## \u4e09\u5c42\u9a8c\u6536'))
    .replace('17 \u9879 IN_PROGRESS\u3001154 \u9879 NOT_STARTED\u30010 \u9879 PASS', '19 \u9879 IN_PROGRESS\u3001899 \u9879 NOT_STARTED\u30010 \u9879 PASS\uff1b747 \u4e2a D01 proposal \u5747\u767b\u8bb0\u4e3a NOT_STARTED')
  acceptance = acceptanceHeading + acceptance.slice(acceptance.indexOf('\n## \u4e09\u5c42\u9a8c\u6536'))
  requireValue(acceptanceHeading.includes('19 \u9879 IN_PROGRESS') && acceptanceHeading.includes('899 \u9879 NOT_STARTED'), 'ACCEPTANCE current state summary was not updated')
  const intro = taskList.slice(0, taskList.indexOf('\n## 1. \u603b\u89c8'))
    .replace('2026-11-28 13:03 +08\uff0cF00\u2014F08\u3001F13/F14\u3001F24\u2014F26\u3001C030\u3001C033\u3001D01 \u5171 17 \u9879\u4e3a **IN_PROGRESS**\uff0c154 \u9879\u4e3a **NOT_STARTED**\uff0c0 \u9879\u5b8c\u6574 PASS', '2026-11-28 13:30 +08\uff0c19 \u9879\u4e3a **IN_PROGRESS**\uff0c899 \u9879\u4e3a **NOT_STARTED**\uff0c0 \u9879\u5b8c\u6574 PASS\uff1b\u5176\u4e2d 747 \u4e2a D01 proposal \u4ec5\u6ce8\u518c\u5f85\u6267\u884c')
    .replace('D01\u53d1\u73b0\u5b9e\u9645\u65b0\u589e\u5305\u540e\u7ee7\u7eed\u589e\u8865\uff0c171\u4e0d\u662f\u8303\u56f4\u4e0a\u9650', 'D01 proposal \u6ce8\u518c\u540e\u7ee7\u7eed\u589e\u8865\uff0c\u521d\u59cb 171 \u9879\u4e0e\u672c\u8f6e 747 \u9879\u5408\u8ba1 918 \u9879\uff1b\u65b0\u53d1\u73b0\u4e0d\u65ad\u8ffd\u52a0\uff0c171 \u4e0d\u662f\u8303\u56f4\u4e0a\u9650')
  requireValue(intro.includes('19 \u9879\u4e3a **IN_PROGRESS**') && intro.includes('918 \u9879'), 'TASK_LIST current scope summary was not updated')
  taskList = intro + taskList.slice(taskList.indexOf('\n## 1. \u603b\u89c8'))

  return { analysis, proposals, originalTasks, allTasks, cards, taskList, acceptance, rows }
}

export function registerDiscoveryProposals(hostRoot, extensionsRoot) {
  const prepared = prepareRegistration(hostRoot, extensionsRoot)
  const taskPath = inside(hostRoot, `${control}/inventories/task-map.json`)
  const taskListPath = inside(hostRoot, `${control}/TASK_LIST.md`)
  const acceptancePath = inside(hostRoot, `${control}/ACCEPTANCE.md`)

  // Write only after every target, dependency, task sheet and document anchor has
  // passed preflight. Each new task card is created exclusively and never replaces
  // an existing file.
  const journal = inside(hostRoot, `.verify/ofm-market-01/D01-registration-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  fs.mkdirSync(path.dirname(journal), { recursive: true })
  fs.writeFileSync(journal, JSON.stringify({ status: 'PREPARED', startedAt: new Date().toISOString(), expectedTasks: prepared.rows.length, expectedTotal: prepared.allTasks.length, scopeDigest: digest(prepared.analysis), targets: [...prepared.cards.map(row => path.relative(hostRoot, row.file)), path.relative(hostRoot, taskPath), path.relative(hostRoot, taskListPath), path.relative(hostRoot, acceptancePath)] }, null, 2) + '\n', { flag: 'wx' })
  for (const card of prepared.cards) fs.writeFileSync(card.file, card.text, { flag: 'wx' })
  writeJson(taskPath, prepared.allTasks)
  writeTextIfExpected(taskListPath, prepared.taskList)
  writeTextIfExpected(acceptancePath, prepared.acceptance)
  const scope = syncScope(hostRoot, extensionsRoot)
  const final = { status: 'REGISTERED_NOT_ACCEPTED', finishedAt: new Date().toISOString(), registered: prepared.rows.length, totalTasks: prepared.allTasks.length, scopeDigest: digest(scope), journal: path.relative(hostRoot, journal) }
  writeJson(journal, final)
  return final
}

async function main() {
  const hostRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
  const args = process.argv.slice(2)
  const planningOnly = args[0] === '--plan'
  const offset = planningOnly ? 1 : 0
  requireValue(args.length === offset || (args.length === offset + 2 && args[offset] === '--extensions-root'), 'usage: node contracts/ofm-native/register-discovery-proposals.mjs [--plan] [--extensions-root PATH]')
  const extensionsRoot = args.length > offset ? path.resolve(args[offset + 1]) : path.resolve(hostRoot, '../ofm-extensions')
  if (planningOnly) {
    const prepared = prepareRegistration(hostRoot, extensionsRoot)
    console.log(JSON.stringify({ status: 'PREFLIGHT_ONLY_NO_WRITES', proposals: prepared.proposals.counts, tasksToAdd: prepared.rows.length, totalTasks: prepared.allTasks.length, taskCards: prepared.cards.length, f16Dependencies: prepared.allTasks.find(row => row.id === 'F16').dependsOn.length, f23Dependencies: prepared.allTasks.find(row => row.id === 'F23').dependsOn.length, taskListBytes: Buffer.byteLength(prepared.taskList), acceptanceBytes: Buffer.byteLength(prepared.acceptance) }, null, 2))
    return
  }
  console.log(JSON.stringify(registerDiscoveryProposals(hostRoot, extensionsRoot), null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { await main() } catch (error) { console.error(JSON.stringify({ status: 'ERROR', error: error.message })); process.exitCode = 1 }
}
