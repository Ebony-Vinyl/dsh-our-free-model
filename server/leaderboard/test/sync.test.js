import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/store.js';
import { call, withTestStore, addUser } from './helpers.js';

test('consent_since gate: only contributing users sync from sub2api and revocation clears rows', async () => {
  await withTestStore(async (store, handler, pool) => {
    const alice = await addUser(pool, 'sync-alice', { contribute: true, public: true, nickname: 'alice' });
    const bob = await addUser(pool, 'sync-bob', { contribute: false, public: false, nickname: null });
    await pool.query('UPDATE lb_user SET consent_since = now() WHERE id = $1', [alice.user.id]);
    await pool.query('INSERT INTO lb_key_binding (subject, sub2api_key_id) VALUES ($1, 1001), ($2, 1002)', [alice.user.subject, bob.user.subject]);
    await pool.query(
      'INSERT INTO lb_day_total (user_id, day, revision, input, output) VALUES ($1, $2, 1, 100, 200)',
      [alice.user.id, '2026-12-27'],
    );

    const consentAlice = await call(handler, 'GET', '/internal/consent?subject=' + alice.user.subject, undefined, { 'x-internal-token': store.config.internalToken });
    assert.equal(consentAlice.status, 200);
    assert.equal(consentAlice.json().contribute, true);
    assert.ok(consentAlice.json().consentSince);
    const consentBob = await call(handler, 'GET', '/internal/consent?subject=' + bob.user.subject, undefined, { 'x-internal-token': store.config.internalToken });
    assert.equal(consentBob.json().contribute, false);
    const badInternal = await call(handler, 'GET', '/internal/consent?subject=' + alice.user.subject);
    assert.equal(badInternal.status, 401);

    const revoke = await call(handler, 'PATCH', '/v1/me', { contribute: false }, alice.auth);
    assert.equal(revoke.status, 200);
    const after = await pool.query('SELECT consent_since FROM lb_user WHERE id = $1', [alice.user.id]);
    assert.equal(after.rows[0].consent_since, null);
    const totals = await pool.query('SELECT COUNT(*)::int AS n FROM lb_day_total WHERE user_id = $1', [alice.user.id]);
    assert.equal(totals.rows[0].n, 0);
    const overview = await call(handler, 'GET', '/v1/overview');
    assert.equal(overview.json().today.tokens, 0);
  });
});
