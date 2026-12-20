# Code Review module (adapted Orca CodeRabbit flow)

`createCodeReviewModule(ctx, options = {})` adds a Local Hub module (`id: 'code-review'`)
for local CodeRabbit CLI reviews, an OFM model-review fallback, GitLab merge-request
triage, fix-with-AI prompts and pause/resume command control.

## Integration

1. Add the `code-review` area to the Local Hub store (8 MiB budget).
2. Register the factory in `packages/local-hub/registry.mjs`:

   ```js
   import { createCodeReviewModule } from './code-review/index.mjs'
   // inside MODULE_FACTORIES:
   ctx => createCodeReviewModule(ctx, { chat: runtimeChatFromHost })
   ```

   The OFM fallback resolves chat from `options.chat`, then `ctx.providers.runtime.chat`,
   then `ctx.providers.chat`. It accepts `{ model?, messages, temperature, maxTokens, signal }`
   and returns `{ text }` (or a string).
3. `coderabbit`, `glab` and `git` are optional host CLIs. Tests inject `options.runner`,
   `options.which`, `options.bins`, `options.chat` and `options.clock`. Production uses
   `child_process.execFile`/`spawn` with `shell: false` only (never a shell). On Windows,
   `.exe`/`.com` files run directly; `.cmd`/`.bat` shims are detected but never executed
   (no `cmd.exe /c` wrapper) and are reported as `CLI_SHIM_UNSUPPORTED` instead of being
   silently treated as missing.
4. GitLab host comes from `options.gitlabHost`, `GITLAB_HOST`, or `glab config get host`.
   Tokens stay in the user's `glab` session; this module never reads or stores them.
5. Call `POST /code-review/commands/tick` every 15 seconds while the review panel is
   visible. The module deliberately runs no background timer of its own.

## Routes (under `/api/management/local-hub`)

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/code-review/workspaces` | Registered workspaces + CLI availability |
| POST | `/code-review/workspaces` | Add a real git workspace `{ path }` |
| DELETE | `/code-review/workspaces/:id` | Forget a workspace (reviews stay) |
| GET | `/code-review/workspaces/:id/status` | Branch, changes, base candidates |
| GET | `/code-review/workspaces/:id/usage` | `coderabbit usage --agent` text, if installed |
| POST | `/code-review/workspaces/:id/local` | Start a job: `{ scope, base?, mode?, focus?, model? }` |
| GET | `/code-review/reviews` | History summaries (`workspaceId`, `branch`, `limit`) |
| GET | `/code-review/reviews/:id` | Full review + findings |
| POST | `/code-review/reviews/:id/ignore` | `{ findingId, ignored }` |
| POST | `/code-review/reviews/:id/fix-prompt` | `{ findingIds?, includeNits?, mode? }` |
| GET | `/code-review/gitlab/inbox` | Authored/current-branch MRs |
| GET | `/code-review/gitlab/mrs/:repoToken/:iid` or `/gitlab/mr?repo=&iid=` | MR findings, summary, activity |
| GET | `/code-review/gitlab/mrs/:repoToken/:iid/diffs` or `/gitlab/mr/diffs?repo=&iid=` | Bounded MR diffs |
| POST | `/code-review/gitlab/mrs/:repoToken/:iid/thread` or `/gitlab/thread` | Reply / resolve / reopen |
| GET | `/code-review/commands` | Current pause/resume command state |
| POST | `/code-review/commands` | `{ action: 'pause'\|'resume'\|'cancel', url, repo?, iid?, until? }` |
| POST | `/code-review/commands/tick` | Claim a due timer and post at most one resume |

`GET /code-review/workspaces` keeps `cli: { coderabbit, glab, git }` booleans and adds
`cliReasons` only when a detected CLI is an unsupported Windows shim (for example
`{ coderabbit: 'CLI_SHIM_UNSUPPORTED' }`). Starting a `coderabbit` review or reading its
usage reports the same reason; `auto` mode still falls back to OFM.

`repoToken` is `base64url(projectPath)` because Local Hub route parameters cannot contain
`/`. Use the exported `encodeRepoToken(repo)` helper in the UI; plain `repo` is returned in
MR DTOs for display. Because Local Hub caps route parameters at 160 characters, the query/body
variants (`/gitlab/mr`, `/gitlab/mr/diffs`, `/gitlab/thread`) are recommended for long GitLab
namespaces.

`POST /workspaces/:id/local` returns `{ job, run, reviewId }`. `job`/`run` are the Local Hub
job DTO; poll `/reviews/:reviewId` or wait for the job. Job results only carry `{ reviewId }`
(the full review is persisted, not stuffed into the bounded job result).

## Modes

- `coderabbit`: requires the CLI; runs `coderabbit review --agent [--committed|--uncommitted]
  [--base <verified-ref>]` and parses NDJSON `finding`, `complete` and `error` events.
- `ofm`: runs `git diff` (bounded to 200k chars) and asks an OFM-routed model for strict JSON
  findings. The same review shape is returned.
- `auto`: uses CodeRabbit when installed, otherwise falls back to OFM.

## Privacy and limits

- Workspace paths are persisted base64url-encoded (`pathB64`) and never returned in a DTO.
  Registration rejects relative paths, UNC/extended paths, symlink ancestors and non-git dirs.
- Loading workspace history drops corrupt rows (invalid id/base64/UTF-8/path, UNC or control
  characters, oversized paths, invalid `addedAt`, duplicate ids) and truncates to 64 workspaces
  instead of failing the list or poisoning the response. Listing probes workspaces with a
  concurrency cap of 4 (at most 8 Git processes) while preserving stored order, and propagates
  cancellation instead of returning partial `statusUnknown` rows.
- Every response passes `publicJson` (including its 16,000-char per-string limit). Reviews and
  diffs are fitted below the 256 KiB route ceiling with `truncated`/`omittedFindings` or `more`.
- History keeps at most 200 reviews, 10 per workspace+branch, and trims to 6 MiB on disk.
- GitLab reads are capped: 40 authored MRs, 100 notes for command checks, 500 discussions and
  2,000 notes per MR, 100 diff files, 60,000 chars/file and 240,000 chars total before wire fitting.
- Command timers: one at a time, must be in the future and within 7 days, are claimed before the
  resume write, expire after a 10-minute grace window, and are never retried automatically.

## Tests

```powershell
node --test packages/local-hub/code-review/tests/*.test.mjs
```

The suites cover CodeRabbit NDJSON parsing, OFM fallback, workspace privacy, history and
ignore state, fix prompts, GitLab MR/thread parsing, pause/resume/tick control, bounded
diffs, host normalization, size fencing and `publicJson` safety using injected CLI and chat fixtures.
