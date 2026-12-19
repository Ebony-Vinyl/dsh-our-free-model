# Local Hub workflows, memory and code review

This document records the 2026-12-19 Local Hub modules mounted by the standalone
service. All routes are under `/api/management/local-hub` and return
`publicJson`-safe DTOs. Host-only paths, credentials and runtime objects never
enter HTTP responses.

## Workflows — `/workflows`

`createWorkflowsModule` implements a 16-node visual workflow engine:
`trigger`, `prompt`, `llm`, `agent`, `knowledge`, `memory`, `tool`, `web_fetch`,
`code`, `parallel`, `condition`, `switch`, `loop`, `approval`, `code_review` and
`output`.

- Graph validation checks ports, cycles, reachability, model requirements and
  size limits. `POST /workflows/validate` exposes the same result to the UI.
- Execution is event-driven with parallel branch merging, conditions, switch,
  loops, approval waits, cancellation, timeouts, retries and SSE events. Runs,
  node outputs, usage, logs and history persist in the `workflows` store area.
- The `code` node runs in a Worker + VM sandbox without `process`, `require`,
  `fetch`, filesystem or network access.
- LLM, Agent, Knowledge and Memory nodes reuse the unified OFM runtime through
  `runtime-ports.mjs`: aggregate providers, smart/free/EAC/account routes and
  local models all work through the same `runtime.complete` path.
- Knowledge answers use the unified runtime chat port and keep citation
  validation; when NVIDIA embeddings are not configured, retrieval degrades to
  lexical search instead of failing document writes.
- `POST /workflow-ai/generate` asks a selected OFM model for a workflow plan and
  validates/auto-lays out the resulting graph, Markdown document, task list and
  acyclic dependency DAG. At most two repair attempts are made before the plan
  is rejected. The planning model is freely selectable and can be persisted as
  a user preference.
- Workflows carry a Markdown document, tasks with difficulty/status/acceptance/
  dependencies and `settings.defaultModel`. Empty model fields inherit the
  workflow default at execution time, while explicit node presets stay intact.
  `POST /workflow-ai/tasks` generates, re-assesses or repairs task dependencies;
  `POST /workflow-ai/recommend-model` recommends a model while allowing the
  caller to keep the current preset; `POST /workflows/markdown/convert` turns
  plain text into structured Markdown locally.
- `POST /workflow-ai/cli-plan` runs the selected workbench CLI (Codex, Claude
  Code or Gemini CLI) headlessly in an isolated, read-only planning profile,
  with a caller-selected model, and parses its JSON through the same workflow
  validator and one repair attempt as the API planner. Temporary planning
  profiles are removed after the call.
- The Local Hub agent MCP mount exposes `ofm-workflows` with `plan`, `list`,
  `get`, `save` and `set_task_status` tools over authenticated scoped bindings
  and the stdio bridge. `POST /workflow-ai/agent-mcp` enables or disables this
  MCP server for a managed workbench CLI client in one call, writes the
  `ofm-workflows` MCP server plus instruction resource without disturbing other
  scoped agent resources, and returns per-client configuration status.
- Creating a workflow publishes a `workflow.created` event. The Workflows page
  refreshes its library and opens the task dependency view automatically when
  the event source is `mcp`.
- Six built-in templates cover deep research, code review delivery, RAG Q&A,
  memory briefing, multi-agent delivery and batch content.

### Routes

| Method | Suffix |
| --- | --- |
| GET | `/workflows`, `/workflow-templates`, `/workflow-models`, `/workflow-tools` |
| POST | `/workflows`, `/workflows/validate`, `/workflows/markdown/convert` |
| POST | `/workflow-ai/generate`, `/workflow-ai/tasks`, `/workflow-ai/recommend-model` |
| POST | `/workflow-ai/cli-plan` (CLI-selected planning) |
| GET/POST | `/workflow-ai/agent-mcp` (per-client MCP status / enable–disable) |
| GET/PUT/DELETE | `/workflows/:id` (PUT uses CAS `expectedRevision`) |
| POST | `/workflows/:id/duplicate`, `/workflows/:id/run` |
| GET | `/workflow-runs`, `/workflow-runs/:id`, `/workflow-runs/:id/events` |
| POST | `/workflow-runs/:id/cancel`, `/workflow-runs/:id/approve`, `/workflow-runs/:id/retry` |

The standalone UI is `packages/standalone/frontend/workflows/` and provides an
infinite canvas, palette drag/drop, port wiring, selection, grouping, alignment,
undo/redo, autosave with CAS, inspection, run/approval UI, history and AI plan
preview. It adds a Markdown document workspace, a task workspace with an
interactive dependency graph and a five-state board (todo, in progress, pending
acceptance, done, blocked), AI difficulty/dependency operations, workflow model
presets and AI recommendation.

The Workflow Studio layout uses one compact top bar with the view tabs and model
chip, a collapsible floating workflow rail, and floating rounded surfaces with a
dark outline for the canvas/tasks/document view and the inspector. Task cards
and plan preview nodes use rounded outlined cards without left-edge accent bars;
the inspector groups settings into rounded sections and is hidden in task view
until a task is selected.

The Agents page (`packages/standalone/frontend/agents.tsx` and
`cli-plan-dialog.tsx`) adds a per-CLI **Generate plan** dialog with free model
choice, Markdown import, a live dependency-graph preview and one-click workflow
creation that opens the full task view. The same dialog offers an MCP mode that
one-click configures `ofm-workflows` MCP for the client and copies a ready-to-use
agent instruction.

## Memory — `/memory`

`createMemoryModule` stores bounded long-term memory entries in the `memory`
store area (5000 entries / 16 MiB). It supports:

- CRUD, filtering by kind/scope/project, pinning, archive and CAS updates.
- Search with multilingual lexical scoring, importance, pin/recency boosts and
  optional embeddings when configured; failures fall back to lexical results.
- Context assembly for prompts with bounded characters and usage accounting.
- AI distillation from pasted material with strict JSON validation, dedupe,
  preview and optional persistence. The UI and workflow nodes require choosing
  an OFM model for distillation.
- Import/export (skip or replace), safe DTOs and sharded persistence.

Routes: `GET/POST /memory`, `PUT/DELETE /memory/:id`, `POST /memory/search`,
`POST /memory/context`, `POST /memory/distill`, `GET /memory/export`,
`POST /memory/import`.

The Library page adds a **Memory** tab and exposes CRUD, search, context preview,
export/import and AI distillation.

## Code review — `/code-review`

`createCodeReviewModule` adapts the Orca CodeRabbit workflow without copying its
code:

- Registers local Git workspaces privately (paths are never returned in DTOs).
- Runs `coderabbit review --agent` and parses NDJSON findings/completion events.
- Falls back to an OFM-routed model when the CLI is absent. Automatic mode picks
  the first available unified runtime model if no model is specified.
- Persists bounded review history, supports finding ignore/unignore and builds
  fix-with-AI prompts.
- Reads GitLab MR inbox/detail/diff/CodeRabbit threads through `glab`, and
  supports reply/resolve/reopen actions.
- Tracks `@coderabbitai pause/resume/cancel` commands and due resume timers
  (one at a time, no automatic retry).
- Host API `reviewLocal` lets workflow `code_review` nodes reuse the same path.

Routes: `/code-review/workspaces`, `/code-review/workspaces/:id/{status,local,usage}`,
`/code-review/reviews`, `/code-review/reviews/:id/{ignore,fix-prompt}`,
`/code-review/gitlab/*`, `/code-review/commands`, `/code-review/commands/tick`.

## Verification boundary

Local unit/integration suites cover workflow schema/expression/engine/sandbox,
task/planning routes, CLI plan parsing and repair through a fake workbench spawn,
workflow MCP tools through the authenticated mount and stdio bridge, one-click
agent MCP configuration with resource preservation, and,
memory CRUD/search/context/distill/import/export, code-review parsing/GitLab/
timer behavior, and real standalone HTTP workflow runs against a loopback
OpenAI-compatible upstream for LLM, Agent tool loop, knowledge answer and memory
distillation. Browser smoke coverage verifies the Agents CLI-plan dialog,
dependency preview, task-view hand-off, one-click MCP setup/removal,
`ofm-workflows/plan`, and MCP event auto-open. Real CodeRabbit CLI/GitLab
accounts, real CLI provider accounts and live upstream accounts remain external
acceptance items; fixture passes do not claim those are verified.
