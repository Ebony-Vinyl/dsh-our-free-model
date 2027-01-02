import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/store.js';
import { withTestStore } from './helpers.js';

test('syncFromSub2Api uses exact created_at >= consent_since and backfills null consent_since', async () => {
  await withTestStore(async (store, handler, pool) => {
    const config = loadConfig();
    const reader = new pg.Pool({ connectionString: config.readerDatabaseUrl, max: 2 });
    const writer = new pg.Pool({ connectionString: config.sub2apiDatabaseUrl, max: 2 });
    const probeKeyId = 987654321;
    try {
      await writer.query(
        `INSERT INTO api_keys (id, user_id, key, name, group_id, status)
         VALUES ($1, 1, 'lb-test-probe-key', 'ofm-lb-test-probe', 2, 'active')
         ON CONFLICT (id) DO NOTHING`,
        [probeKeyId],
      );
      const { rows: [user] } = await pool.query(
        'INSERT INTO lb_user (subject, contribute, public, nickname, consent_since) VALUES ($1, TRUE, TRUE, $2, $3) RETURNING *',
        ['b'.repeat(64), 'sync-user', new Date('2026-12-27T02:00:00+08:00')],
      );
      await pool.query('INSERT INTO lb_key_binding (subject, sub2api_key_id) VALUES ($1, $2)', [user.subject, probeKeyId]);
      await writer.query('DELETE FROM usage_logs WHERE api_key_id = $1', [probeKeyId]);
      await writer.query(
        `INSERT INTO usage_logs (api_key_id, user_id, account_id, model, input_tokens, output_tokens, created_at)
         VALUES ($1, 1, 1, 'm', 100, 50, '2026-12-27T01:30:00+08:00'),
                ($1, 1, 1, 'm', 20, 10, '2026-12-27T02:30:00+08:00')`,
        [probeKeyId],
      );
      const result = await store.syncFromSub2Api();
      assert.equal(result.skipped, false);
      assert.equal(result.synced, 1);
      const { rows } = await pool.query("SELECT to_char(day, 'YYYY-MM-DD') AS day, input, output FROM lb_day_total WHERE user_id = $1", [user.id]);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].day, '2026-12-27');
      assert.equal(Number(rows[0].input), 20);
      assert.equal(Number(rows[0].output), 10);

      await pool.query('UPDATE lb_user SET consent_since = NULL WHERE id = $1', [user.id]);
      await store.init();
      const backfilled = (await pool.query('SELECT consent_since FROM lb_user WHERE id = $1', [user.id])).rows[0].consent_since;
      assert.ok(backfilled instanceof Date);
    } finally {
      await writer.query('DELETE FROM usage_logs WHERE api_key_id = $1', [probeKeyId]);
      await writer.query('DELETE FROM api_keys WHERE id = $1', [probeKeyId]);
      await writer.end();
      await reader.end();
    }
  });
});
