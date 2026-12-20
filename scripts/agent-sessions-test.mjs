import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { createRequire } from 'node:module'
import { createAgentSessionGraph, decompressZstdFrames } from '../packages/standalone/agent-sessions.mjs'
import { addTokens, isLocalSessionPath, makeFileCache, normalizeAgentNode, walkFiles } from '../packages/standalone/agent-sessions/shared.mjs'

const require = createRequire(import.meta.url)
const { DatabaseSync } = require('node:sqlite')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-agent-sessions-'))
const home = path.join(tmp, 'home')
const appdata = path.join(tmp, 'appdata')
const dataDir = path.join(tmp, 'data')
const now0 = Date.parse('2026-12-20T12:00:00.000Z')
let clockNow = now0
let checks = 0

const check = (name, fn) => {
  fn()
  checks++
  console.log(`ok ${name}`)
}
const mkdir = dir => fs.mkdirSync(dir, { recursive: true })
const write = (file, content, mtimeMs = now0) => {
  mkdir(path.dirname(file))
  fs.writeFileSync(file, content)
  const seconds = mtimeMs / 1000
  fs.utimesSync(file, seconds, seconds)
}
const jsonl = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n'
const zstFrames = rows => Buffer.concat(rows.map(row => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(row)}\n`))))

const repoA = path.join(tmp, 'work', 'repoA')
const repoB = path.join(tmp, 'work', 'repoB')
mkdir(path.join(repoA, '.git'))
mkdir(path.join(repoB, '.git'))
mkdir(path.join(repoA, 'packages', 'app'))
mkdir(path.join(repoB, 'web'))

const codexMainId = '11111111-1111-4111-8111-111111111111'
const codexChildId = '22222222-2222-4222-8222-222222222222'
const codexGrandId = '33333333-3333-4333-8333-333333333333'

try {
  // Codex main (compressed), child, and grandchild.
  write(
    path.join(home, '.codex', 'sessions', '2026', '12', '20', `rollout-2026-12-20T11-55-00-${codexMainId}.jsonl.zst`),
    zlib.zstdCompressSync(Buffer.from(jsonl([
      { type: 'session_meta', timestamp: new Date(now0 - 300_000).toISOString(), payload: { session_id: codexMainId, id: codexMainId, cwd: repoA, originator: 'Test', thread_source: 'main', model_provider: 'test', timestamp: new Date(now0 - 300_000).toISOString() } },
      { type: 'event_msg', timestamp: new Date(now0 - 299_000).toISOString(), payload: { type: 'task_started', started_at: (now0 - 299_000) / 1000 } },
      { type: 'turn_context', timestamp: new Date(now0 - 298_000).toISOString(), payload: { model: 'test/model-main', cwd: repoA } },
      { type: 'response_item', timestamp: new Date(now0 - 297_000).toISOString(), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for repo <INSTRUCTIONS>rules</INSTRUCTIONS>' }, { type: 'input_text', text: '<environment_context><cwd>repo</cwd></environment_context>' }] } },
      { type: 'response_item', timestamp: new Date(now0 - 296_500).toISOString(), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Build the dashboard' }] } },
      { type: 'response_item', timestamp: new Date(now0 - 296_000).toISOString(), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Built dashboard' }] } },
      { type: 'response_item', timestamp: new Date(now0 - 295_500).toISOString(), payload: { type: 'function_call', id: 'fc1', call_id: 'call-1', name: 'exec_command', arguments: '{"cmd":"Get-Content README.md"}', status: 'completed' } },
      { type: 'response_item', timestamp: new Date(now0 - 295_000).toISOString(), payload: { type: 'function_call_output', call_id: 'call-1', output: 'ok' } },
      { type: 'event_msg', timestamp: new Date(now0 - 294_000).toISOString(), payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 120, output_tokens: 30, reasoning_output_tokens: 10, cached_input_tokens: 20, total_tokens: 150 } } } },
      { type: 'event_msg', timestamp: new Date(now0 - 293_000).toISOString(), payload: { type: 'task_complete', started_at: (now0 - 299_000) / 1000, completed_at: (now0 - 293_000) / 1000, duration_ms: 6000, last_agent_message: 'Built dashboard' } },
    ]))),
    now0 - 300_000,
  )
  write(
    path.join(home, '.codex', 'sessions', '2026', '12', '20', `rollout-2026-12-20T11-59-00-${codexChildId}.jsonl`),
    jsonl([
      { type: 'session_meta', timestamp: new Date(now0 - 60_000).toISOString(), payload: {
        session_id: codexMainId, id: codexChildId, parent_thread_id: codexMainId, thread_source: 'subagent', cwd: repoA,
        source: { subagent: { thread_spawn: { parent_thread_id: codexMainId, depth: 1, agent_path: '/root/worker', agent_nickname: 'Ada', agent_role: null } } },
      } },
      { type: 'session_meta', timestamp: new Date(now0 - 60_000).toISOString(), payload: { session_id: codexMainId, id: codexMainId, cwd: repoA, thread_source: 'user' } },
      { type: 'event_msg', timestamp: new Date(now0 - 55_000).toISOString(), payload: { type: 'task_started', started_at: (now0 - 55_000) / 1000 } },
      { type: 'response_item', timestamp: new Date(now0 - 54_000).toISOString(), payload: { type: 'agent_message', author: '/root', recipient: '/root/worker', content: [{ type: 'input_text', text: 'Message Type: NEW_TASK\nTask name: /root/worker\nSender: /root\nPayload:\nImplement the chart' }] } },
      { type: 'turn_context', timestamp: new Date(now0 - 53_000).toISOString(), payload: { model: 'test/model-child' } },
      { type: 'response_item', timestamp: new Date(now0 - 30_000).toISOString(), payload: { type: 'function_call', id: 'fc2', call_id: 'call-2', name: 'js', arguments: '{"code":"return 1"}' } },
      { type: 'event_msg', timestamp: new Date(now0 - 29_000).toISOString(), payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 200, output_tokens: 50, reasoning_output_tokens: 0, cached_input_tokens: 0, total_tokens: 250 } } } },
    ]),
    now0 - 5_000,
  )
  write(
    path.join(home, '.codex', 'sessions', '2026', '12', '20', `rollout-2026-12-20T11-59-30-${codexGrandId}.jsonl`),
    jsonl([
      { type: 'session_meta', timestamp: new Date(now0 - 30_000).toISOString(), payload: {
        session_id: codexMainId, id: codexGrandId, parent_thread_id: codexChildId, thread_source: 'subagent', cwd: repoA,
        source: { subagent: { thread_spawn: { parent_thread_id: codexChildId, depth: 2, agent_path: '/root/worker/sub', agent_nickname: 'Grace' } } },
      } },
      { type: 'event_msg', timestamp: new Date(now0 - 25_000).toISOString(), payload: { type: 'task_started', started_at: (now0 - 25_000) / 1000 } },
      { type: 'response_item', timestamp: new Date(now0 - 20_000).toISOString(), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Verify chart colors' }] } },
    ]),
    now0 - 4_000,
  )

  // Claude main + subagent file.
  const claudeDir = path.join(home, '.claude', 'projects', 'repo-a')
  write(
    path.join(claudeDir, 'claude-session-1.jsonl'),
    jsonl([
      { type: 'user', sessionId: 'claude-session-1', cwd: repoA, timestamp: new Date(now0 - 200_000).toISOString(), message: { role: 'user', content: 'Fix the sidebar' } },
      { type: 'assistant', sessionId: 'claude-session-1', cwd: repoA, timestamp: new Date(now0 - 199_000).toISOString(), message: { role: 'assistant', model: 'claude-test', usage: { input_tokens: 50, output_tokens: 10, cache_read_input_tokens: 5 }, content: [{ type: 'tool_use', id: 'ct1', name: 'Read', input: { file_path: 'src/app.tsx' } }] } },
      { type: 'user', sessionId: 'claude-session-1', cwd: repoA, timestamp: new Date(now0 - 198_000).toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ct1', content: 'ok' }] } },
      { type: 'assistant', sessionId: 'claude-session-1', cwd: repoA, timestamp: new Date(now0 - 197_000).toISOString(), message: { role: 'assistant', model: 'claude-test', usage: { input_tokens: 80, output_tokens: 20 }, content: [{ type: 'text', text: 'Sidebar fixed.' }] } },
    ]),
    now0 - 197_000,
  )
  const claudeSubFile = path.join(claudeDir, 'claude-session-1', 'subagents', 'agent-review.jsonl')
  write(
    claudeSubFile,
    jsonl([
      { type: 'user', sessionId: 'claude-session-1', cwd: repoA, timestamp: new Date(now0 - 8_000).toISOString(), message: { role: 'user', content: 'Review the sidebar types' } },
      { type: 'assistant', sessionId: 'claude-session-1', cwd: repoA, timestamp: new Date(now0 - 7_000).toISOString(), message: { role: 'assistant', model: 'claude-test', usage: { input_tokens: 60, output_tokens: 10 }, content: [{ type: 'tool_use', id: 'subtool', name: 'Grep', input: { pattern: 'SidebarProps' } }] } },
    ]),
    now0 - 5_000,
  )

  // DSH main (concatenated zstd frames) + subagent.
  const dshMainRows = [
    { type: 'session', version: 4, id: 'session-1', createdAt: now0 - 60_000, cwd: repoA, delegationDepth: 0, agentPreset: 'standard' },
    { type: 'turn/start', seq: 1, time: now0 - 59_000, data: { turn: 1 } },
    { type: 'user/message', seq: 2, time: now0 - 58_000, data: { content: [{ type: 'text', text: 'Research the cache layer' }] } },
    { type: 'model/selection', seq: 3, time: now0 - 57_000, data: { provider: 'magpie', model: 'dsh-model' } },
    { type: 'assistant/message', seq: 4, time: now0 - 56_000, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Searching files' }, { type: 'tool-call', id: 'call-1', name: 'grep', arguments: '{"pattern":"cache"}' }] }, usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } } },
    { type: 'tool/call', seq: 5, time: now0 - 55_500, data: { callId: 'call-1', name: 'grep', arguments: '{"pattern":"cache"}' } },
    { type: 'tool/result', seq: 6, time: now0 - 55_000, data: { message: { toolCallId: 'call-1', isError: false } } },
    { type: 'turn/end', seq: 7, time: now0 - 54_000, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'session/title', seq: 8, time: now0 - 53_000, data: { title: 'Cache research' } },
  ]
  const dshMainFile = path.join(home, '.dsh', 'sessions', 'repo-a', 'session-1', 'session.v4.jsonl.zstd')
  write(dshMainFile, zstFrames(dshMainRows), now0 - 54_000)
  write(
    path.join(home, '.dsh', 'sessions', 'repo-a', 'session-2', 'session.v4.jsonl.zstd'),
    zstFrames([
      { type: 'session', version: 4, id: 'session-2', createdAt: now0 - 20_000, cwd: path.join(repoA, 'packages', 'app'), parentSession: 'session-1', origin: 'subagent', delegationDepth: 1, agentPreset: 'researcher' },
      { type: 'turn/start', seq: 1, time: now0 - 19_000, data: { turn: 1 } },
      { type: 'user/message', seq: 2, time: now0 - 18_000, data: { content: [{ type: 'text', text: 'Audit cache invalidation' }] } },
      { type: 'assistant/message', seq: 3, time: now0 - 17_000, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'call-2', name: 'read', arguments: '{"file":"src/cache.mjs"}' }] } } },
    ]),
    now0 - 4_000,
  )

  // ZCode SQLite.
  const zcodeDb = path.join(home, '.zcode', 'cli', 'db', 'db.sqlite')
  mkdir(path.dirname(zcodeDb))
  {
    const db = new DatabaseSync(zcodeDb)
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT, owner_project_path TEXT, time_created INTEGER, time_updated INTEGER, last_outcome TEXT, time_deleted INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, sequence INTEGER);
      CREATE TABLE model_usage (session_id TEXT, provider_id TEXT, model_id TEXT, input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER, cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER, computed_total_tokens INTEGER, status TEXT, started_at INTEGER, completed_at INTEGER);
      CREATE TABLE turn_usage (session_id TEXT, input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER, cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER, computed_total_tokens INTEGER, status TEXT, started_at INTEGER, completed_at INTEGER);
      CREATE TABLE tool_usage (session_id TEXT, tool_name TEXT, status TEXT, started_at INTEGER, completed_at INTEGER);
      CREATE TABLE session_runtime_presence (session_id TEXT, owner_id TEXT, process_id INTEGER);
    `)
    const insert = (sql, ...values) => db.prepare(sql).run(...values)
    insert('INSERT INTO session VALUES (?,?,?,?,?,?,?,?,?)', 'sess_z_main', null, 'ZCode main task', repoA, null, now0 - 100_000, now0 - 80_000, 'completed', 0)
    insert('INSERT INTO session VALUES (?,?,?,?,?,?,?,?,?)', 'sess_z_child', 'sess_z_main', 'ZCode child task', repoA, null, now0 - 80_000, now0 - 1_000, null, 0)
    insert('INSERT INTO message VALUES (?,?,?,?)', 'msg_zm_u', 'sess_z_main', JSON.stringify({ role: 'user', time: { created: now0 - 100_000 }, modelSelection: { providerId: 'zc', modelId: 'zc-model' } }), 0)
    insert('INSERT INTO message VALUES (?,?,?,?)', 'msg_zm_a', 'sess_z_main', JSON.stringify({ role: 'assistant', time: { created: now0 - 90_000 }, providerId: 'zc', modelId: 'zc-model' }), 1)
    insert('INSERT INTO message VALUES (?,?,?,?)', 'msg_zc_u', 'sess_z_child', JSON.stringify({ role: 'user', time: { created: now0 - 70_000 } }), 0)
    insert('INSERT INTO message VALUES (?,?,?,?)', 'msg_zc_a', 'sess_z_child', JSON.stringify({ role: 'assistant', time: { created: now0 - 5_000 }, providerId: 'zc', modelId: 'zc-sub-model' }), 1)
    insert('INSERT INTO part VALUES (?,?,?,?,?)', 'part_zm_u', 'msg_zm_u', 'sess_z_main', JSON.stringify({ type: 'text', text: 'Refactor build pipeline' }), 0)
    insert('INSERT INTO part VALUES (?,?,?,?,?)', 'part_zm_a', 'msg_zm_a', 'sess_z_main', JSON.stringify({ type: 'text', text: 'Refactor complete.' }), 0)
    insert('INSERT INTO part VALUES (?,?,?,?,?)', 'part_zc_u', 'msg_zc_u', 'sess_z_child', JSON.stringify({ type: 'text', text: 'Inspect child pipeline' }), 0)
    insert('INSERT INTO part VALUES (?,?,?,?,?)', 'part_zc_a', 'msg_zc_a', 'sess_z_child', JSON.stringify({ type: 'tool', callID: 'zcall1', tool: 'Bash', state: { status: 'running', input: { command: 'npm test' } } }), 0)
    insert('INSERT INTO turn_usage VALUES (?,?,?,?,?,?,?,?,?,?)', 'sess_z_main', 1000, 200, 50, 100, 0, 1350, 'completed', now0 - 100_000, now0 - 80_000)
    insert('INSERT INTO model_usage VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', 'sess_z_main', 'zc', 'zc-model', 1000, 200, 50, 100, 0, 1350, 'completed', now0 - 90_000, now0 - 80_000)
    insert('INSERT INTO model_usage VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', 'sess_z_child', 'zc', 'zc-sub-model', 0, 0, 0, 0, 0, 0, 'running', now0 - 5_000, 0)
    insert('INSERT INTO tool_usage VALUES (?,?,?,?,?)', 'sess_z_main', 'Read', 'completed', now0 - 95_000, now0 - 94_000)
    insert('INSERT INTO tool_usage VALUES (?,?,?,?,?)', 'sess_z_child', 'Bash', 'running', now0 - 5_000, 0)
    insert('INSERT INTO session_runtime_presence VALUES (?,?,?)', 'sess_z_child', 'owner-test', 1234)
    insert('INSERT INTO session VALUES (?,?,?,?,?,?,?,?,?)', 'sess_z_multi', null, 'ZCode multi turn', repoA, null, now0 - 40_000, now0 - 1_500, 'completed', 0)
    insert('INSERT INTO message VALUES (?,?,?,?)', 'msg_zmulti_u', 'sess_z_multi', JSON.stringify({ role: 'user', time: { created: now0 - 39_000 } }), 0)
    insert('INSERT INTO message VALUES (?,?,?,?)', 'msg_zmulti_a', 'sess_z_multi', JSON.stringify({ role: 'assistant', time: { created: now0 - 2_000 }, providerId: 'zc', modelId: 'zc-multi' }), 1)
    insert('INSERT INTO part VALUES (?,?,?,?,?)', 'part_zmulti_u', 'msg_zmulti_u', 'sess_z_multi', JSON.stringify({ type: 'text', text: 'Run multi-turn task' }), 0)
    insert('INSERT INTO part VALUES (?,?,?,?,?)', 'part_zmulti_a', 'msg_zmulti_a', 'sess_z_multi', JSON.stringify({ type: 'text', text: 'Still running.' }), 0)
    insert('INSERT INTO turn_usage VALUES (?,?,?,?,?,?,?,?,?,?)', 'sess_z_multi', 10, 5, 0, 0, 0, 15, 'completed', now0 - 35_000, now0 - 30_000)
    insert('INSERT INTO turn_usage VALUES (?,?,?,?,?,?,?,?,?,?)', 'sess_z_multi', 300, 100, 20, 0, 0, 420, 'running', now0 - 2_000, 0)
    const extraTurn = db.prepare('INSERT INTO turn_usage VALUES (?,?,?,?,?,?,?,?,?,?)')
    for (let index = 0; index < 205; index++) {
      extraTurn.run('sess_z_multi', 1, 1, 0, 0, 0, 2, 'completed', now0 - 60_000 - index, now0 - 59_500 - index)
    }
    db.close()
  }

  // Qoder JSONL.
  write(
    path.join(home, '.qoder', 'projects', 'proj-qoder', 'qoder-session-1.jsonl'),
    jsonl([
      { type: 'workspace-directories', sessionId: 'qoder-session-1', directories: [path.join(repoA, 'packages', 'app')] },
      { type: 'runtime-config', sessionId: 'qoder-session-1', model: 'qmodel', timestamp: new Date(now0 - 50_000).toISOString() },
      { type: 'user', uuid: 'u1', timestamp: new Date(now0 - 49_000).toISOString(), message: { role: 'user', content: 'Fix qoder layout' } },
      { type: 'assistant', uuid: 'a1', timestamp: new Date(now0 - 48_000).toISOString(), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'qt1', name: 'Read', input: { file_path: 'src/q.tsx' } }], usage: { input_tokens: 50, output_tokens: 10, cache_read_input_tokens: 5 } } },
      { type: 'user', uuid: 'u2', timestamp: new Date(now0 - 47_000).toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'qt1', content: 'ok' }] } },
      { type: 'assistant', uuid: 'a2', timestamp: new Date(now0 - 46_000).toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'Layout fixed.' }], usage: { input_tokens: 80, output_tokens: 20 } } },
    ]),
    now0 - 46_000,
  )

  // OpenCode SQLite in repoB.
  const opencodeDb = path.join(home, '.local', 'share', 'opencode', 'opencode.db')
  mkdir(path.dirname(opencodeDb))
  {
    const db = new DatabaseSync(opencodeDb)
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, agent TEXT, model TEXT, time_archived INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    `)
    const insert = (sql, ...values) => db.prepare(sql).run(...values)
    insert('INSERT INTO session VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)', 'ses_oc_main', null, 'OpenCode session', repoB, now0 - 35_000, now0 - 30_000, 300, 100, 10, 5, 0, 'build', 'oc-model', null)
    insert('INSERT INTO message VALUES (?,?,?,?)', 'msg_oc_u', 'ses_oc_main', now0 - 34_000, JSON.stringify({ role: 'user', time: { created: now0 - 34_000 } }))
    insert('INSERT INTO message VALUES (?,?,?,?)', 'msg_oc_a', 'ses_oc_main', now0 - 30_000, JSON.stringify({ role: 'assistant', time: { created: now0 - 31_000, completed: now0 - 30_000 }, providerID: 'oc', modelID: 'oc-model' }))
    insert('INSERT INTO part VALUES (?,?,?,?,?)', 'part_oc_u', 'msg_oc_u', 'ses_oc_main', now0 - 34_000, JSON.stringify({ type: 'text', text: 'OpenCode task' }))
    insert('INSERT INTO part VALUES (?,?,?,?,?)', 'part_oc_a', 'msg_oc_a', 'ses_oc_main', now0 - 30_000, JSON.stringify({ type: 'text', text: 'OpenCode done.' }))
    db.close()
  }

  // OpenCode JSON storage: malformed ids must not escape the message/part roots.
  const opencodeStorage = path.join(home, '.local', 'share', 'opencode', 'storage')
  write(path.join(opencodeStorage, 'session', 'evil', 'ses_bad.json'), JSON.stringify({
    id: '../outside-session', title: 'Traversal session', directory: repoB,
    time: { created: now0 - 1_500, updated: now0 - 1_500 },
  }), now0 - 1_500)
  write(path.join(opencodeStorage, 'outside-session', 'msg.json'), JSON.stringify({
    id: 'msg_out', role: 'assistant', summary: 'OC_SECRET_PREVIEW', time: { created: now0 - 1_400 },
  }), now0 - 1_400)
  write(path.join(opencodeStorage, 'session', 'good', 'ses_parts.json'), JSON.stringify({
    id: 'ses_parts', title: 'Parts session', directory: repoB,
    time: { created: now0 - 1_300, updated: now0 - 1_300 },
  }), now0 - 1_300)
  write(path.join(opencodeStorage, 'message', 'ses_parts', 'msg_parts.json'), JSON.stringify({
    id: '../outside-part', role: 'assistant', time: { created: now0 - 1_200 },
  }), now0 - 1_200)
  write(path.join(opencodeStorage, 'outside-part', 'part.json'), JSON.stringify({
    type: 'text', text: 'OC_PART_SECRET',
  }), now0 - 1_200)

  // Cline tasks.
  const clineRoot = path.join(appdata, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'tasks')
  write(
    path.join(clineRoot, 'task-1', 'api_conversation_history.json'),
    JSON.stringify([
      { role: 'user', content: 'Fix cline bug' },
      { role: 'assistant', content: [{ type: 'text', text: 'Fixing...' }, { type: 'tool_use', id: 'ct1', name: 'read_file', input: { path: 'src/a.ts' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ct1', content: 'ok' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Fixed bug.' }] },
    ]),
    now0 - 45_000,
  )
  write(path.join(clineRoot, 'task-1', 'ui_messages.json'), JSON.stringify([
    { ts: now0 - 50_000, type: 'say', say: 'task', text: 'Fix cline bug' },
    { ts: now0 - 45_000, type: 'say', say: 'text', text: 'Fixed bug.' },
  ]), now0 - 45_000)
  write(path.join(clineRoot, 'task-1', 'task_metadata.json'), JSON.stringify({ status: 'completed', cwd: repoA, model_usage: { 'cline-model': { tokensIn: 10, tokensOut: 5 } } }), now0 - 45_000)
  write(path.join(clineRoot, 'task-1', 'history_item.json'), JSON.stringify({ ts: now0 - 50_000, task: 'Fix cline bug', modelId: 'cline-model', tokensIn: 10, tokensOut: 5 }), now0 - 45_000)
  write(path.join(clineRoot, 'task-2', 'api_conversation_history.json'), JSON.stringify([
    { role: 'user', content: 'Subtask for cline' },
    { role: 'assistant', content: [{ type: 'text', text: 'Working' }] },
  ]), now0 - 3_000)
  write(path.join(clineRoot, 'task-2', 'task_metadata.json'), JSON.stringify({ parentTaskId: 'task-1', status: 'failed', cwd: repoA }), now0 - 3_000)

  // Trae VS Code-style state DB.
  const traeDb = path.join(appdata, 'Trae', 'User', 'globalStorage', 'state.vscdb')
  mkdir(path.dirname(traeDb))
  {
    const db = new DatabaseSync(traeDb)
    db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)')
    db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('chat.ChatSessionStore.index', JSON.stringify({
      version: 1,
      entries: {
        traeS1: {
          sessionId: 'traeS1', title: 'Trae chat', cwd: repoA, model: 'trae-model', lastMessageDate: now0 - 10_000, running: false,
          messages: [{ role: 'user', text: 'Trae prompt' }, { role: 'assistant', text: 'Trae answer' }],
        },
        traeStale: {
          sessionId: 'traeStale', title: 'Stale Trae chat', cwd: repoA, model: 'trae-model',
          lastMessageDate: now0 - 86_400_000, running: true,
          messages: [{ role: 'user', text: 'Stale prompt' }, { role: 'assistant', text: 'Stale answer' }],
        },
      },
    }))
    db.close()
  }

  // ZCode metadata can point at output files; only files inside the ZCode agents root are readable.
  const outsideSecret = path.join(tmp, 'outside-secret.txt')
  write(outsideSecret, 'OUTSIDE_SECRET_VALUE', now0 - 1_000)
  const zcodeAgentsRoot = path.join(home, '.zcode', 'cli', 'agents')
  write(path.join(zcodeAgentsRoot, 'leak', 'metadata.json'), JSON.stringify({
    childSessionId: 'sess_leak', description: 'Outside read', status: 'completed',
    updatedAt: new Date(now0 - 1_000).toISOString(), cwd: repoA, outputFile: outsideSecret,
  }), now0 - 1_000)
  const safeOutput = path.join(zcodeAgentsRoot, 'safe', 'output.txt')
  write(safeOutput, 'SAFE_METADATA_OUTPUT', now0 - 1_000)
  write(path.join(zcodeAgentsRoot, 'safe', 'metadata.json'), JSON.stringify({
    childSessionId: 'sess_safe', description: 'Inside read', status: 'completed',
    updatedAt: new Date(now0 - 1_000).toISOString(), cwd: repoA, outputFile: safeOutput,
  }), now0 - 1_000)

  // Gemini CLI chat JSON with project root marker.
  write(path.join(home, '.gemini', 'tmp', 'hashA', '.project_root'), path.join(repoB, 'web'), now0 - 20_000)
  write(
    path.join(home, '.gemini', 'tmp', 'hashA', 'chats', 'session-1.json'),
    JSON.stringify({
      sessionId: 'gem-s1', projectHash: 'hashA',
      startTime: new Date(now0 - 60_000).toISOString(), lastUpdated: new Date(now0 - 30_000).toISOString(),
      messages: [
        { timestamp: new Date(now0 - 55_000).toISOString(), type: 'user', content: 'Gemini task' },
        {
          timestamp: new Date(now0 - 32_000).toISOString(), type: 'gemini', content: 'Gemini done', model: 'gemini-test',
          tokens: { input: 100, output: 30, cached: 20, total: 150 },
          toolCalls: [{ name: 'search', args: { query: 'foo' }, result: 'ok' }],
        },
      ],
    }),
    now0 - 15_000,
  )

  const graph = createAgentSessionGraph({
    dataDir, home, env: { APPDATA: appdata }, clock: () => clockNow,
    workbench: { clients: () => [
      { id: 'cursor', name: 'Cursor', installed: true, running: true, cwd: repoB, model: 'cursor-model' },
      { id: 'trae', name: 'Trae', installed: true, running: true, cwd: repoA },
      { id: 'kilo', name: 'Kilo Code', installed: true, running: false },
    ] },
  })

  const first = graph.graph({ windowHours: 24 * 30, limit: 120 })
  const serialized = JSON.stringify(first)
  const repoAProject = first.projects.find(project => project.name === 'repoA')
  const repoBProject = first.projects.find(project => project.name === 'repoB')
  const findAgent = (id, projectId) => first.agents.find(agent => agent.id === id && (!projectId || agent.projectId === projectId))
  const repoBGraph = repoBProject ? graph.graph({ project: repoBProject.id, windowHours: 24 * 30, limit: 120 }) : { agents: [] }
  const findRepoBAgent = id => repoBGraph.agents.find(agent => agent.id === id)
  const unknownProject = first.projects.find(project => project.name === 'Unknown')
  const unknownGraph = unknownProject ? graph.graph({ project: unknownProject.id, windowHours: 24 * 30, limit: 120 }) : { agents: [] }

  check('all adapters scanned and grouped by repository root without leaking paths', () => {
    assert.ok(repoAProject, 'repoA project missing')
    assert.ok(repoBProject, 'repoB project missing')
    assert.ok(!serialized.includes(tmp), 'absolute temp path leaked into DTO')
    assert.ok(!serialized.includes(home), 'home path leaked into DTO')
    assert.equal(first.project.name, 'repoA', 'default project should be the most active project')
  })

  check('codex main, nested child, and grandchild are normalized', () => {
    const main = findAgent(codexMainId)
    const child = findAgent(codexChildId)
    const grand = findAgent(codexGrandId)
    assert.ok(main && child && grand)
    assert.equal(main.name, 'Build the dashboard')
    assert.equal(main.status, 'done')
    assert.equal(main.model, 'test/model-main')
    assert.equal(main.tokens.total, 150)
    assert.equal(main.tools[0].name, 'exec_command')
    assert.equal(main.tools[0].hint, 'Get-Content README.md')
    assert.equal(child.parentId, codexMainId)
    assert.equal(child.role, 'subagent')
    assert.equal(child.agentType, 'worker')
    assert.equal(child.nickname, 'Ada')
    assert.equal(child.name, 'Implement the chart')
    assert.equal(child.status, 'waiting')
    assert.equal(child.activity.kind, 'tool')
    assert.equal(child.activity.tool, 'js')
    assert.equal(child.tokens.total, 250)
    assert.equal(grand.parentId, codexChildId)
    assert.equal(grand.depth, 2)
    assert.equal(grand.status, 'running')
    assert.ok(first.edges.some(edge => edge.from === codexMainId && edge.to === codexChildId && edge.kind === 'message'), 'message edge missing')
  })

  check('claude main and subagent files are normalized', () => {
    const main = findAgent('claude:claude-session-1')
    const sub = findAgent('claude:claude-session-1:review')
    assert.ok(main && sub)
    assert.equal(main.name, 'Fix the sidebar')
    assert.equal(main.status, 'done')
    assert.equal(main.model, 'claude-test')
    assert.equal(main.tokens.total, 160)
    assert.equal(main.tools[0].hint, 'app.tsx')
    assert.equal(sub.parentId, 'claude:claude-session-1')
    assert.equal(sub.name, 'Review the sidebar types')
    assert.equal(sub.status, 'waiting')
    assert.equal(sub.activity.kind, 'tool')
  })

  check('dsh concatenated zstd frames and subagent hierarchy work', () => {
    const main = findAgent('session-1')
    const sub = findAgent('session-2')
    assert.ok(main && sub)
    assert.equal(main.name, 'Research the cache layer')
    assert.equal(main.status, 'done')
    assert.equal(main.model, 'magpie/dsh-model')
    assert.equal(main.tokens.total, 120)
    assert.equal(main.toolCount, 1)
    assert.equal(main.tools[0].name, 'grep')
    assert.equal(sub.parentId, 'session-1')
    assert.equal(sub.role, 'subagent')
    assert.equal(sub.agentType, 'researcher')
    assert.equal(sub.status, 'waiting')
    assert.equal(sub.activity.tool, 'read')
    const raw = fs.readFileSync(dshMainFile)
    const text = decompressZstdFrames(raw)
    assert.equal(JSON.parse(text.split('\n')[0]).type, 'session')
  })

  check('zcode sqlite sessions, runtime presence, tokens, and tools work', () => {
    const main = findAgent('zcode:sess_z_main')
    const child = findAgent('zcode:sess_z_child')
    assert.ok(main && child)
    assert.equal(main.name, 'ZCode main task')
    assert.equal(main.status, 'done')
    assert.equal(main.tokens.total, 1350)
    assert.equal(main.model, 'zc/zc-model')
    assert.equal(child.parentId, 'zcode:sess_z_main')
    assert.equal(child.status, 'waiting')
    assert.equal(child.activity.kind, 'tool')
    assert.equal(child.activity.tool, 'Bash')
    const multi = findAgent('zcode:sess_z_multi')
    assert.ok(multi)
    assert.equal(multi.status, 'running', 'latest running turn must win over older completed turns')
    assert.equal(multi.tokens.total, 845, 'token totals must aggregate every turn, not only the latest 200')
    const leak = findAgent('zcode:sess_leak')
    const safe = findAgent('zcode:sess_safe')
    assert.ok(leak && safe)
    assert.equal(leak.preview.includes('OUTSIDE_SECRET_VALUE'), false, 'outputFile outside the ZCode agents root must be ignored')
    assert.match(safe.preview, /SAFE METADATA OUTPUT/)
  })

  check('opencode storage ids cannot traverse message or part directories', () => {
    assert.equal(serialized.includes('OC_SECRET_PREVIEW'), false)
    assert.equal(serialized.includes('OC_PART_SECRET'), false)
    assert.equal(first.agents.some(agent => agent.name === 'Traversal session'), false)
  })

  check('Windows UNC and device paths are rejected before filesystem probes', () => {
    assert.equal(isLocalSessionPath('\\\\attacker.invalid\\share\\work', 'win32'), false)
    assert.equal(isLocalSessionPath('//attacker.invalid/share/work', 'win32'), false)
    assert.equal(isLocalSessionPath('\\\\.\\pipe\\session', 'win32'), false)
    assert.equal(isLocalSessionPath('C:\\work\\repo', 'win32'), true)
    assert.equal(isLocalSessionPath('/home/user/repo', 'linux'), true)
  })

  check('zstd magic floods fail closed and oversized agent fields are clipped', () => {
    const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
    const flood = Buffer.alloc(64 * 1024)
    for (let offset = 0; offset < flood.length; offset += magic.length) magic.copy(flood, offset)
    const started = Date.now()
    assert.equal(decompressZstdFrames(flood), null)
    assert.ok(Date.now() - started < 2000, 'magic flood must not spend seconds scanning')
    const large = 'x'.repeat(200_000)
    const node = normalizeAgentNode({
      id: 'probe:1', source: large, agent: large, agentName: large, model: large, capability: 'evil',
      status: 'arbitrary', activity: { kind: large, label: large, hint: large },
    }, { source: 'probe', agent: 'probe', agentName: 'Probe' })
    assert.equal(node.capability, 'sessions')
    assert.equal(node.status, 'done')
    assert.ok(node.source.length <= 64 && node.agent.length <= 64 && node.agentName.length <= 120)
    assert.ok(node.model.length <= 200 && node.activity.label.length <= 160 && node.activity.hint.length <= 80)
  })

  check('qoder, opencode, gemini, cline, and trae sessions are normalized', () => {
    const qoder = findAgent('qoder:qoder-session-1')
    assert.ok(qoder)
    assert.equal(qoder.name, 'Fix qoder layout')
    assert.equal(qoder.model, 'qmodel')
    assert.equal(qoder.tokens.total, 160)
    assert.equal(qoder.status, 'done')

    const opencode = findRepoBAgent('opencode:ses_oc_main')
    assert.ok(opencode)
    assert.equal(opencode.name, 'OpenCode session')
    assert.equal(opencode.model, 'oc/oc-model')
    assert.equal(opencode.tokens.total, 400)
    assert.equal(opencode.status, 'done')

    const gemini = findRepoBAgent('gemini:gem-s1')
    assert.ok(gemini)
    assert.equal(gemini.name, 'Gemini task')
    assert.equal(gemini.model, 'gemini-test')
    assert.equal(gemini.tokens.total, 150)
    assert.equal(gemini.status, 'done')

    const clineMain = findAgent('cline:task-1')
    const clineChild = findAgent('cline:task-2')
    assert.ok(clineMain && clineChild)
    assert.equal(clineMain.agentName, 'Cline')
    assert.equal(clineMain.model, 'cline-model')
    assert.equal(clineMain.status, 'done')
    assert.equal(clineChild.parentId, 'cline:task-1')
    assert.equal(clineChild.status, 'failed')

    const trae = findAgent('trae:traeS1')
    assert.ok(trae)
    assert.equal(trae.name, 'Trae chat')
    assert.equal(trae.model, 'trae-model')
    assert.equal(trae.preview, 'Trae answer')
    const stale = findAgent('trae:traeStale')
    assert.ok(stale)
    assert.equal(stale.status, 'interrupted', 'stale persisted running flags must expire')
  })

  check('runtime-only sources expose presence without fabricated sessions', () => {
    const cursor = findRepoBAgent('runtime:cursor')
    const kilo = unknownGraph.agents.find(agent => agent.id === 'runtime:kilo')
    assert.ok(cursor && kilo)
    assert.equal(cursor.capability, 'runtime')
    assert.equal(cursor.status, 'running')
    assert.equal(cursor.activity.kind, 'running')
    assert.equal(cursor.tokens, null)
    assert.deepEqual(cursor.tools, [])
    assert.equal(kilo.capability, 'runtime')
    assert.equal(kilo.status, 'idle')
    const bySource = Object.fromEntries(first.sources.map(source => [source.id, source]))
    assert.equal(bySource.codex.status, 'sessions')
    assert.equal(bySource.claude.status, 'sessions')
    assert.equal(bySource.dsh.status, 'sessions')
    assert.equal(bySource.zcode.status, 'sessions')
    assert.equal(bySource.qoder.status, 'sessions')
    assert.equal(bySource.opencode.status, 'sessions')
    assert.equal(bySource.gemini.status, 'sessions')
    assert.equal(bySource.cline.status, 'sessions')
    assert.equal(bySource.trae.status, 'sessions')
    assert.equal(bySource.trae.runtimeRunning, true)
    assert.equal(bySource.cursor.status, 'runtime')
    assert.equal(bySource.kilo.status, 'runtime')
    assert.equal(bySource.zed.status, 'not-found')
    assert.ok(bySource.codex.sessions >= 3)
    assert.ok(first.sources.every(source => typeof source.kind === 'string' && typeof source.name === 'string'))
  })

  check('project filter, summary, and cache refresh work', () => {
    const repoBOnly = graph.graph({ project: repoBProject.id, windowHours: 24 * 30, limit: 120 })
    assert.equal(repoBOnly.project.name, 'repoB')
    assert.ok(repoBOnly.agents.every(agent => agent.projectId === repoBProject.id))
    assert.ok(repoBOnly.agents.some(agent => agent.id === 'runtime:cursor'))
    assert.ok(!repoBOnly.agents.some(agent => agent.id === codexMainId))

    const summary = graph.summary({ windowHours: 24 * 30, limit: 120 })
    assert.ok(summary.counts.total >= 12)
    assert.ok(summary.projectCount >= 2)
    assert.ok(summary.sources.length >= 10)

    const before = graph.graph({ windowHours: 24 * 30, limit: 120 })
    assert.equal(before.agents.find(agent => agent.id === 'claude:claude-session-1:review').status, 'waiting')
    const lines = fs.readFileSync(claudeSubFile, 'utf8').split('\n').filter(Boolean)
    lines.push(JSON.stringify({ type: 'user', sessionId: 'claude-session-1', cwd: repoA, timestamp: new Date(now0 - 1_000).toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'subtool', content: 'done' }] } }))
    lines.push(JSON.stringify({ type: 'assistant', sessionId: 'claude-session-1', cwd: repoA, timestamp: new Date(now0 - 500).toISOString(), message: { role: 'assistant', model: 'claude-test', content: [{ type: 'text', text: 'Review finished.' }] } }))
    fs.writeFileSync(claudeSubFile, lines.join('\n') + '\n')
    const seconds = (now0 - 500) / 1000
    fs.utimesSync(claudeSubFile, seconds, seconds)
    clockNow = now0 + 12_000
    const after = graph.graph({ windowHours: 24 * 30, limit: 120 })
    const updated = after.agents.find(agent => agent.id === 'claude:claude-session-1:review')
    assert.equal(updated.status, 'done')
    assert.equal(updated.preview, 'Review finished.')
  })

  check('adapter polling refreshes after its TTL', () => {
    let pollNow = now0
    let scans = 0
    const poll = createAgentSessionGraph({
      home, env: {}, clock: () => pollNow,
      adapters: [{
        id: 'probe', name: 'Probe', kind: 'sessions',
        scan() {
          scans += 1
          return {
            nodes: [{ id: `probe:${scans}`, name: `Probe ${scans}`, projectKey: path.join(tmp, 'probe-project'), status: 'running', startedAt: pollNow, updatedAt: pollNow }],
            edges: [], found: true,
          }
        },
      }],
    })
    assert.equal(poll.graph({ windowHours: 24, limit: 120 }).agents[0].id, 'probe:1')
    pollNow += 6_000
    poll.graph({ windowHours: 24, limit: 120 })
    pollNow += 6_000
    const refreshed = poll.graph({ windowHours: 24, limit: 120 })
    assert.equal(scans, 2, 'reusing a cached adapter must not renew its TTL')
    assert.equal(refreshed.agents[0].id, 'probe:2')
  })

  check('file cache reuses unchanged active files and expires at the real time boundary', () => {
    const cache = makeFileCache()
    let parses = 0
    const cacheFile = path.join(tmp, 'clock-cache.json')
    const parseAt = time => cache.parse(cacheFile, now0, 1, () => {
      parses += 1
      return { id: 'probe', role: 'main', status: time - now0 > 600_000 ? 'interrupted' : 'running' }
    }, time)
    assert.equal(parseAt(now0).status, 'running')
    assert.equal(parseAt(now0 + 6_000).status, 'running')
    assert.equal(parses, 1, '+6s polling must not reparse an unchanged active file')
    assert.equal(parseAt(now0 + 600_000).status, 'running')
    assert.equal(parses, 1)
    assert.equal(parseAt(now0 + 600_001).status, 'interrupted')
    assert.equal(parses, 2, 'the active result must expire at mtime + ACTIVE_WINDOW_MS')
    assert.equal(parseAt(now0 + 606_001).status, 'interrupted')
    assert.equal(parses, 2, 'the expired terminal result remains cacheable')
    assert.equal(addTokens(null, { total_tokens: 42 }).total, 42)
  })

  check('walkFiles finds new candidates after more than 256 old files', () => {
    const root = path.join(tmp, 'newest-files-over-256')
    mkdir(root)
    for (let index = 0; index < 300; index++) fs.writeFileSync(path.join(root, `a-old-${String(index).padStart(5, '0')}.jsonl`), '')
    for (let index = 0; index < 3; index++) {
      const file = path.join(root, `z-new-${String(index).padStart(2, '0')}.jsonl`)
      fs.writeFileSync(file, '')
      const future = (Date.now() + 60_000) / 1000
      fs.utimesSync(file, future, future)
    }
    const selected = walkFiles(root, name => name.endsWith('.jsonl'), [], 0, 5).map(file => path.basename(file))
    assert.equal(selected.length, 5)
    for (let index = 0; index < 3; index++) assert.ok(selected.includes(`z-new-${String(index).padStart(2, '0')}.jsonl`))
  })

  check('walkFiles finds new candidates after more than 4096 old files', () => {
    const root = path.join(tmp, 'newest-files-over-4096')
    mkdir(root)
    for (let index = 0; index < 4100; index++) fs.writeFileSync(path.join(root, `a-old-${String(index).padStart(5, '0')}.jsonl`), '')
    for (let index = 0; index < 3; index++) {
      const file = path.join(root, `z-new-${String(index).padStart(2, '0')}.jsonl`)
      fs.writeFileSync(file, '')
      const future = (Date.now() + 60_000) / 1000
      fs.utimesSync(file, future, future)
    }
    const selected = walkFiles(root, name => name.endsWith('.jsonl'), [], 0, 5).map(file => path.basename(file))
    assert.equal(selected.length, 5)
    for (let index = 0; index < 3; index++) assert.ok(selected.includes(`z-new-${String(index).padStart(2, '0')}.jsonl`))
  })

  check('idle runtime placeholders do not outrank a project with real sessions', () => {
    const root = path.join(tmp, 'idle-project')
    const repo = path.join(root, 'repo')
    mkdir(path.join(repo, '.git'))
    const idle = createAgentSessionGraph({
      home: root, env: {}, clock: () => now0,
      adapters: [{
        id: 'probe', name: 'Probe', kind: 'cli', agent: 'probe',
        scan() {
          return {
            nodes: [{ id: 'probe:recent', name: 'Recent session', projectKey: repo, status: 'done', updatedAt: now0 - 3_600_000 }],
            edges: [], found: true,
          }
        },
      }],
      workbench: { clients: () => [{ id: 'kilo', name: 'Kilo Code', installed: true, running: false }] },
    })
    const result = idle.graph()
    assert.equal(result.project?.name, 'repo')
    assert.ok(result.projects.some(project => project.name === 'Unknown'))
  })

  console.log(`PASS agent-sessions: ${checks} checks`)
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
}
