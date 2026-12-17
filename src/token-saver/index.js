/**
 * The token-saving pipeline.
 *
 * Three independent savers run over one outbound payload, in this order:
 *
 * 1. **Prompt shaping** (`./prompts.js` + `./inject.js`) — a terse-response or
 *    YAGNI instruction is appended to the system prompt. This changes what the
 *    model *writes*, so it is the only saver that can reduce output tokens.
 * 2. **Tool-output compaction** (`./compact/`) — the largest single win on an agent
 *    turn. A `git diff`, a `grep -rn`, an `ls -la` or a package-manager log is
 *    re-encoded into the same information at a fraction of the bytes before it
 *    ever reaches the wire. This is the one saver that is invisible to the
 *    model's reasoning: the compacted text is what the model reads.
 * 3. Nothing else. Response-side trimming (dropping reasoning frames) is
 *    deliberately absent — see `src/stream.js` for why the reasoning channel is
 *    measured rather than muzzled.
 *
 * Every saver is fail-open and independently switchable, and the pipeline
 * reports what it did in bytes so the savings panel shows a measurement instead
 * of a claim. A saver that throws is a saver that is skipped: a request must
 * never fail because the thing that was supposed to make it cheaper broke.
 *
 * @module src/token-saver/index.js
 */

import { compressRequest } from './compact/index.js'
import { activePrompts } from './prompts.js'
import { injectSystem } from './inject.js'
import { compressWithHeadroom, HEADROOM_DEFAULT_TIMEOUT_MS, isHeadroomPhantomSavings } from './headroom.js'

/** Prompt families this pipeline knows, for the settings schema and the UI. */
export const PROMPT_FAMILIES = ['caveman', 'ponytail']

/**
 * Read the `tokenSaver` settings section into the shape the pipeline wants.
 *
 * Every field is optional and every default is "off" except RTK, which is the
 * only saver whose output the user can verify at a glance (the compacted tool
 * result is right there in the transcript) and the only one that cannot change
 * the model's behaviour. A prompt-level saver changes the assistant's voice, so
 * it is opt-in.
 */
export function saverConfig(settings) {
  const section = settings?.tokenSaver ?? {}
  const prompts = section.prompts ?? {}
  const headroom = section.headroom ?? {}
  return {
    enabled: section.enabled !== false,
    rtk: section.rtk !== false,
    caveman: PROMPT_FAMILIES.includes('caveman') ? String(prompts.caveman ?? 'off') : 'off',
    ponytail: String(prompts.ponytail ?? 'off'),
    headroom: {
      enabled: headroom.enabled === true,
      url: typeof headroom.url === 'string' ? headroom.url : '',
      compressUserMessages: headroom.compressUserMessages === true,
      timeoutMs: Number.isFinite(Number(headroom.timeoutMs)) && Number(headroom.timeoutMs) > 0
        ? Math.trunc(Number(headroom.timeoutMs))
        : HEADROOM_DEFAULT_TIMEOUT_MS,
    },
    /** Per-request header/query opt-out is handled by the caller; this is the
     *  stored preference only. */
  }
}

/**
 * Run every saver over one payload, in place.
 *
 * Mutating in place is what the adapter expects: `buildPayload` hands back a
 * fresh object per attempt, `applyFingerprint` already mutates it, and the
 * continuation path re-builds rather than reusing. Returning a copy would make
 * the fingerprint's rename map and the payload disagree about which object is
 * on the wire.
 *
 * The savers run in the upstream router's order — rules (RTK) first, then the
 * external compressor — and with one deliberate asymmetry: RTK and the prompt
 * injection run on *every* build including the size estimates, while Headroom
 * runs only on dispatch builds. A size estimate is a synchronous question about
 * a hypothetical payload; putting a network round trip inside one would double
 * the latency of every continuation check and bill a proxy for bytes that are
 * never sent. The estimate is therefore computed pre-Headroom, which can only
 * overestimate — the safe direction for a size gate.
 *
 * @param {object} payload - the request body, already fingerprinted
 * @param {'chat'|'messages'|'responses'} wire
 * @param {object} config - from `saverConfig()`
 * @param {object} [options] - `{ dispatch: boolean, signal: AbortSignal, model: string }`;
 *   Headroom runs only when `dispatch` is true
 * @returns {Promise<{prompt: object|null, rtk: object|null, headroom: object|null, saved: number, bytesBefore: number, bytesAfter: number, notes: string[]}>}
 */
export async function applyTokenSavers(payload, wire, config, options = {}) {
  const report = { prompt: null, rtk: null, headroom: null, saved: 0, bytesBefore: 0, bytesAfter: 0, notes: [] }
  if (config?.enabled === false || payload === null || typeof payload !== 'object') return report

  // Prompt shaping first: the injected text is a system instruction, never a
  // tool result, so the order does not change RTK's input — but running it first
  // means the reported byte counts describe the payload that actually shipped.
  if (config.caveman !== 'off' || config.ponytail !== 'off') {
    try {
      const prompts = activePrompts({ caveman: config.caveman, ponytail: config.ponytail })
      if (prompts.length > 0) {
        const text = prompts.map(entry => entry.text).join('\n\n')
        const result = injectSystem(payload, wire, text)
        report.prompt = { injected: result.injected === true, reason: result.reason ?? '', families: prompts.map(entry => `${entry.id}:${entry.level}`) }
        if (result.injected !== true && result.reason !== undefined) report.notes.push(`prompt:${result.reason}`)
      }
    } catch (error) {
      report.notes.push(`prompt-failed:${error?.message ?? error}`)
    }
  }

  if (config.rtk !== false) {
    try {
      const result = compressRequest(payload, wire, true)
      report.rtk = result.stats
      report.saved = Number(result.stats?.saved) || 0
      report.bytesBefore = Number(result.stats?.bytesBefore) || 0
      report.bytesAfter = Number(result.stats?.bytesAfter) || 0
    } catch (error) {
      report.notes.push(`rtk-failed:${error?.message ?? error}`)
    }
  }

  // Last, on dispatch builds only — see the docblock for why the estimates skip it.
  if (options.dispatch === true && config.headroom?.enabled === true) {
    const diagnostics = {}
    try {
      const stats = await compressWithHeadroom(payload, {
        wire,
        enabled: true,
        url: config.headroom.url,
        model: options.model,
        compressUserMessages: config.headroom.compressUserMessages === true,
        timeoutMs: config.headroom.timeoutMs,
        signal: options.signal,
        diagnostics,
      })
      report.headroom = stats === null
        ? { applied: false, reason: diagnostics.reason ?? 'unknown' }
        : {
            applied: true,
            saved: Number(stats?.stats?.tokens_saved) || 0,
            tokensBefore: Number(stats?.stats?.tokens_before) || 0,
            tokensAfter: Number(stats?.stats?.tokens_after) || 0,
            endpoint: diagnostics.endpoint ?? '',
            phantom: isHeadroomPhantomSavings(stats, diagnostics) === true,
            reason: isHeadroomPhantomSavings(stats, diagnostics) === true ? 'phantom-savings' : '',
          }
      if (stats === null) report.notes.push(`headroom:${diagnostics.reason ?? 'failed'}`)
      else if (report.headroom.phantom === true) report.notes.push('headroom:phantom-savings')
    } catch (error) {
      // Fail-open, twice over: compressWithHeadroom already catches its own I/O,
      // so reaching here means something outside that contract broke.
      report.headroom = { applied: false, reason: `unexpected:${error?.message ?? error}` }
      report.notes.push(`headroom-failed:${error?.message ?? error}`)
    }
  }
  return report
}

/** A zeroed lifetime accumulator, so the stats document has a stable shape. */
export function emptySavings() {
  return {
    bytesBefore: 0, bytesAfter: 0, saved: 0, blocks: 0, calls: 0, promptCalls: 0,
    // Headroom is accounted in *tokens*, the unit its own stats report — folding
    // a proxy's token estimate into a byte counter would make one number mean
    // two things, so it travels beside the bytes instead of inside them.
    headroomSaved: 0, headroomCalls: 0, headroomPhantom: 0,
  }
}

/**
 * Fold one pipeline report into a lifetime accumulator.
 *
 * `calls` counts every request the pipeline ran on — including the ones where
 * nothing was compressible — because "0 bytes saved over 400 calls" and "0
 * bytes saved over 0 calls" are different facts, and only one of them means the
 * saver is working. `headroomCalls` counts only the dispatch builds that
 * actually asked the proxy, since the estimates never do.
 */
export function addSavings(total, report) {
  const base = total ?? emptySavings()
  const blocks = Array.isArray(report?.rtk?.hits) ? report.rtk.hits.length : 0
  const headroomApplied = report?.headroom?.applied === true
  return {
    bytesBefore: base.bytesBefore + (Number(report?.bytesBefore) || 0),
    bytesAfter: base.bytesAfter + (Number(report?.bytesAfter) || 0),
    saved: base.saved + (Number(report?.saved) || 0),
    blocks: base.blocks + blocks,
    calls: base.calls + 1,
    promptCalls: base.promptCalls + (report?.prompt?.injected === true ? 1 : 0),
    headroomSaved: base.headroomSaved + (headroomApplied ? Number(report.headroom.saved) || 0 : 0),
    headroomCalls: base.headroomCalls + (headroomApplied ? 1 : 0),
    headroomPhantom: base.headroomPhantom + (report?.headroom?.phantom === true ? 1 : 0),
  }
}

/** Percent saved, rounded, or 0 when nothing was measured. */
export function savingsPercent(total) {
  const before = Number(total?.bytesBefore) || 0
  const saved = Number(total?.saved) || 0
  if (before <= 0) return 0
  return Math.round((saved / before) * 100)
}

/** The one-line summary the logs and the panel show. */
export function describeSavingsTotal(total) {
  const safe = total ?? emptySavings()
  const percent = savingsPercent(safe)
  if (safe.calls === 0) return 'token saver: no requests measured yet'
  return `token saver: ${formatBytes(safe.saved)} saved over ${safe.calls} request(s) (${percent}%), ${safe.blocks} block(s) compacted`
}

export function formatBytes(value) {
  const bytes = Number(value) || 0
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}
