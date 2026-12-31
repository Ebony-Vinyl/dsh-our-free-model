/**
 * Offline test for the delayed MiniMax sign-in credit (issue #99).
 *
 * The claim endpoint answers `claim_result: 1` before the ledger shows the
 * grant. The implementation now re-reads the ledger twice (2s, then 4s) before
 * returning `unconfirmed`; this fixture delays the matching entry by one round
 * and asserts it is still reported as `claimed` without weakening the
 * "request accepted is not credit received" rule.
 *
 * Run: node scripts/minimax-claim-delay-test.mjs
 */
import assert from 'node:assert/strict'
import { registerChannelPackTsHooks } from './lib/channel-pack-ts-hooks.mjs'

const hooks = registerChannelPackTsHooks()

try {
  const { claimMinimaxDailyCheckin } = await import('../vendor/channel-pack/src/minimax-credits.ts')
  const { MINIMAX } = await import('../vendor/channel-pack/src/minimax-product.ts')
  const started = Date.now()
  const baseGrant = { granted_at_ms: started - 60_000, granted_amount: '100.00', remaining_amount: '100.00', consumed_amount: '0.00', credit_type: 2 }
  let ledgerReads = 0
  const fetcher = async url => {
    const path = new URL(url).pathname
    if (path.endsWith('/user/info')) {
      return Response.json({ data: { userInfo: { realUserID: 424242 } } })
    }
    if (path.endsWith('/credit/details') || path.includes('credit')) {
      ledgerReads += 1
      const rows = [baseGrant]
      // The first post-claim read (read #2 overall) still shows the old entry;
      // the second one carries the delayed 800-point grant.
      if (ledgerReads >= 3) {
        rows.push({ ...baseGrant, granted_at_ms: started + 500, granted_amount: '800.00' })
      }
      return Response.json({ data: { details: rows, total_count: rows.length } })
    }
    return Response.json({ data: { claim_result: 1, points: 800 } })
  }
  const outcome = await claimMinimaxDailyCheckin(
    { access_token: 'fixture-token', account_id: 'fixture-account', machine_id: 'fixture-machine' },
    fetcher,
    MINIMAX,
  )
  assert.equal(outcome.kind, 'claimed')
  assert.equal(outcome.credit, 800)
  assert.ok(ledgerReads >= 3, `ledger was re-read ${ledgerReads} times`)
  console.log(`minimax claim delay: PASS (${ledgerReads} ledger reads)`)
} finally {
  hooks.deregister()
}
