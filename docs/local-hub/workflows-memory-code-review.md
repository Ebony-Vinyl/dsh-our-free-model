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
- The `code` node runs in a Worker with a clean VM realm. Host objects and
  functions are never injected; `input`/`vars`/`steps` are parsed inside that
  realm, and the process, `require`, filesystem and network are unavailable.
- LLM, Agent, Knowledge and Memory nodes reuse the unified OFM runtime through
  `runtime-ports.mjs`: aggregate providers, smart/free/EAC/account routes and
  local models all work through the same `runtime.complete` path.
- Knowledge answers use the unified runtime chat port and keep citation
  validation. The standalone production mount currently registers retrieval
  without an embedding port, so RAG search is BM25 lexical-only and reports
  `vectorEnabled: false` (`vectorDimension: null` on a fresh store); document
  writes still succeed. Embedding injection remains a module-level option for
  custom hosts and tests (`options.embed`). With no port, retrieval stays
  lexical-only; when a port is configured, embedding failures surface as
  operation errors rather than silently switching modes. Memory separately
  catches optional embedding failures and falls back to lexical ranking.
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
  optional embeddings when a host injects `options.embed`; upstream embedding
  failures fall back to lexical results rather than failing requests.
- Context assembly for prompts with bounded characters and usage accounting.
- AI distillation from pasted material with strict JSON validation, dedupe,
  preview and optional persistence. The UI and workflow nodes require choosing
  an OFM model for distillation.
- Import/export (skip or replace), safe DTOs and sharded persistence.

Routes: `GET/POST /memory`, `PUT/DELETE /memory/:id`, `POST /memory/search`,
`POST /memory/context`, `POST /memory/distill`, `GET /memory/export`,
`POST /memory/import`.

**Production embedding boundary**: the standalone/desktop entry mounts
`createMemoryModule` through the default module registry with no
`options.embed`, so production memory recall is lexical-only and
`snapshot.vectorEnabled` is `false`. Only `memory.recall` and `memory.distill`
are advertised capabilities; no vector/semantic capability is claimed. The
standalone `/v1/embeddings` forwarding endpoint is separate from Local Hub
memory and is not connected to it. The optional `embed` hook exists for custom
hosts and module tests; `snapshot.vectorEnabled: true` means a host injected
the port, not that an upstream embedding service passed a health check. Any
future production wiring must avoid awaiting an embedding port inside the
module's serialized state operations and requires its own product verification.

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
agent MCP configuration with resource preservation, memory CRUD/search/context/
distill/import/export, code-review parsing/GitLab/timer behavior, and Local Hub
capability wiring against a synthetic loopback OpenAI-compatible upstream
(`scripts/local-hub-capability-e2e.mjs`). Standalone lifecycle and management
suites exercise the real local HTTP service. Real CodeRabbit CLI/GitLab
accounts, real CLI provider accounts and live upstream accounts remain external
acceptance items; fixture passes do not claim those are verified. The optional
memory-embedding tests inject an in-process embed port and verify module
behavior only; they do not claim semantic retrieval is wired or verified in the
standalone production entry.
