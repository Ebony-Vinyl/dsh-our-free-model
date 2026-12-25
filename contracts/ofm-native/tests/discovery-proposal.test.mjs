import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { digest, inside, readJson, sha256 } from '../common.mjs'
import { analyzeDiscovery, loadDiscoveryInputs, proposeDiscoveryTasks } from '../discovery.mjs'

const hostRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const extensionsRoot = path.resolve(process.env.OFM_EXTENSIONS_ROOT ?? path.join(hostRoot, '../ofm-extensions'))
const control = '\u5de5\u7a0b\u63a7\u5236/OFM-MARKET-01'
const catalog = 'catalog/ofm-market-01'
const taskId = process.env.OFM_ACCEPTANCE_TASK_ID

test('selected D01 proposal matches captured source bytes and remains separate from task completion', () => {
  assert.equal(typeof taskId, 'string', 'D01_TASK_ID_REQUIRED')
  const currentAnalysis = analyzeDiscovery(loadDiscoveryInputs(hostRoot, extensionsRoot))
  const currentProposals = proposeDiscoveryTasks(currentAnalysis)
  const storedAnalysis = readJson(inside(extensionsRoot, `${catalog}/discovery-analysis.json`))
  const storedProposals = readJson(inside(extensionsRoot, `${catalog}/discovery-tasks.proposed.json`))
  const formalTasks = readJson(inside(hostRoot, `${control}/inventories/task-map.json`))
  const proposal = currentProposals.tasks.find(row => row.id === taskId)
  const formal = formalTasks.find(row => row.id === taskId)

  assert.ok(proposal, `UNKNOWN_D01_PROPOSAL:${taskId}`)
  assert.ok(formal, `D01_TASK_NOT_REGISTERED:${taskId}`)
  assert.equal(digest(storedAnalysis), digest(currentAnalysis), 'D01_ANALYSIS_STALE_OR_TAMPERED')
  assert.equal(digest(storedProposals), digest(currentProposals), 'D01_PROPOSALS_STALE_OR_TAMPERED')
  assert.equal(formal.proposalType, proposal.type)
  assert.equal(formal.sourceIdentity ?? null, proposal.sourceIdentity ?? null)
  assert.deepEqual(formal.source ?? null, proposal.source ?? null)
  assert.deepEqual(formal.existingRegistryTaskIds ?? [], proposal.existingRegistryTaskIds ?? [])
  assert.deepEqual(formal.contributionKinds ?? [], proposal.contributionKinds ?? [])
  assert.deepEqual(formal.unresolved ?? [], proposal.unresolved ?? [])
  assert.deepEqual(formal.recordIds, proposal.recordIds)
  assert.deepEqual(formal.dependsOn, proposal.dependsOn)
  assert.deepEqual(formal.exclusiveDomains, proposal.exclusiveDomains)
  assert.ok(formal.plannedCommands.length > 0)
  assert.equal(fs.existsSync(inside(hostRoot, `${control}/tasks/${taskId}.md`)), true)
  for (const evidence of proposal.sourceEvidence ?? []) {
    const root = evidence.root === 'host' ? hostRoot : extensionsRoot
    assert.equal(sha256(fs.readFileSync(inside(root, evidence.path))), evidence.sha256, `${taskId}:${evidence.path}`)
  }
  assert.notEqual(proposal.status, 'PASS', 'PROPOSAL_REGISTRATION_IS_NOT_TASK_COMPLETION')
})
