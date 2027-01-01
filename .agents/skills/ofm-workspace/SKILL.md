---
name: ofm-workspace
description: Operating rules for coding agents in the OFM Windows workspace. Use before calling shell or search tools, editing files, delegating work, choosing a provider route, resuming a job, or classifying tool and session status in dsh-our-free-model.
---

# OFM workspace operating rules

This skill turns the recurring failure modes seen across the local agent fleet
into concrete rules. Follow the user's latest instruction before anything here.

## Shell selection and quoting

- The host is Windows with Windows PowerShell 5.1. Use the `powershell` shell
  for PowerShell cmdlets (`Get-ChildItem`, `Get-Content`, `Select-Object`, ...).
  Never send those cmdlets to a bash shell; bash reports `command not found`
  and the call is wasted.
- Use Git Bash only for genuine bash syntax. Do not mix PowerShell and bash
  syntax in one command.
- Windows PowerShell 5.1 does not support `&&` or `||` as statement
  separators and does not understand bash here-documents such as
  `node - <<'NODE'`. Use `;` plus `$LASTEXITCODE`, write a temporary script
  file, or pass code with `node -e` and PowerShell-safe quoting.
- When a command string contains braces, `@`, `$` or nested quotes, prefer a
  script file or an argument array over nested one-liners. A parser error is
  not a result; rewrite the invocation before retrying.

## Search without Windows wildcard traps

- `rg` does not expand shell globs. Passing `src/*.js` as a path makes the
  Windows API fail with `os error 123`. Use `rg -F -e "runCombo(" -g "*.js" src`
  instead of `rg -n "runCombo(" src/*.js`.
- Pass patterns that start with `-` after `--`; do not let them be parsed as
  flags.
- Read `rg`'s exit code and stderr: 0 = matches, 1 = clean no-match, 2 = an
  error or at least one bad path. Exit 2 with a hit in stdout is a partial
  result: report the failure, resolve the path or scope, then complete the
  search. Never turn a partial or failed search into "nothing found".
- For a one-shot literal search from any directory, prefer
  `node scripts/agent-search.mjs --literal "<text>" -g "*.js" <path>` (or the
  `agent_search` tool). It never uses a shell and prints structured errors.
- Run searches from the intended working directory. Confirm the directory
  before interpreting an empty result.

## Read, then edit, then verify

- A new session has not read a file even when a previous session pasted it.
  Read the file again before the first `edit` in this session.
- Before editing, confirm the anchor is unique. If two identical blocks match,
  read the surrounding context and anchor on a unique block; never take the
  first match or replace all matches when only one owner is intended.
- If `edit` reports that the file changed, do not repeat the stale request and
  do not overwrite with a stale snapshot. Read the current revision, compare
  the moving part, re-anchor the surviving change and check the diff.
- After an edit, check the resulting diff or the affected call sites. A
  successful edit call is not evidence that the intended line changed.

## Scope, stopping and delegation

- The latest user instruction wins. When the user asks only to investigate and
  write a report, deliver the report and do not apply the one-line fix. When
  the user asks to stop after the current round, report the result and stop.
- "Continue" authorizes the next concrete step, not reopening finished scope
  or re-running checks that still cover the same version and surface.
- Delegate only when the work is independent, has an exclusive file domain and
  the user allows it. Leave small edits and their verification in the main
  agent. Slot count is a ceiling, never a target.
- After a 45-minute checkpoint, report what is verified and what is pending,
  then continue the work that is not blocked by a missing account or other
  external dependency.

## Providers, jobs and interpreter state

- When the user names a provider, account pool or route, use it. If two routes
  list the same model, inspect the provider group/model instead of selecting
  the model string alone; a 503 from one direct route is not a reason to
  silently use a different pool.
- When a stream disconnects during an accepted write job, do not start the
  same job again and do not claim success. Inspect the existing job and its
  persisted effects, wait for its status to settle, then resume only the
  missing work.
- After a JS REPL kernel reset, re-create imports and directory bindings
  before repeating a cell. Do not rerun unrelated child jobs.
- When a tool lookup by repository fails because the workspace has no
  recognized remote, use the canonical URL or host the user supplied instead
  of retrying the same bare lookup or adding a remote as a side effect.

## Classifying status and evidence

- A tool's status comes from its result: a completed transport with exit code
  127 or an explicit parser diagnostic is a tool error, even if the call
  "completed". A session can still finish normally after recovering; keep the
  tool result and the session outcome separate on the session graph.
- A passing fixture proves the fixture, not the locked production bundle or a
  real upstream account. Record source-provided and fixture-verified claims
  separately, keep integrating the remaining channels/providers, and do not
  report an operational channel until the real path is verified.
- A change to shared serialization or an SDK invalidates only the results that
  depend on that surface. Run the affected SDK and consumer checks; do not
  re-run unrelated release checks twice and do not reuse stale results.
- Skill catalogs may expose aliases such as `r0`. Expand the alias from the
  catalog before reading; a missing guessed path under `.codex/skills` does not
  mean the skill is unavailable and does not justify skipping it.
