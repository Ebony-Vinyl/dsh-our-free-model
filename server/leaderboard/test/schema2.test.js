import assert from 'node:assert/strict';
import test from 'node:test';
import { shanghaiDayString } from '../src/time.js';
import { call, withTestStore, addUser, upload } from './helpers.js';

const day = shanghaiDayString(Date.now() - 3600000);

test('schema 2 token-only public API, consent, deletion and privacy', async () => {
  await withTestStore(async (store, handler, pool) => {
    const health = await call(handler, 'GET', '/health');
    assert.deepEqual(health.json(), { ok: true, service: 'ofm-leaderboard', version: '1', schema: 3 });

    const alice = await addUser(pool, 's2-alice', { contribute: true, public: true, nickname: 'alice' });
    const bob = await addUser(pool, 's2-bob', { contribute: true, public: false, nickname: null });
    await pool.query('UPDATE lb_user SET consent_since = now() WHERE id IN ($1, $2)', [alice.user.id, bob.user.id]);
    await upload(pool, alice.user.id, day, 4600, 2);
    await upload(pool, bob.user.id, day, 200);

    const disabled = await call(handler, 'POST', '/v1/contributions', { schema: 2, snapshots: [] }, alice.auth);
    assert.equal(disabled.status, 404);

    const board = await call(handler, 'GET', '/v1/leaderboard?period=week&kind=users');
    assert.equal(board.status, 200);
    assert.deepEqual(Object.keys(board.json().entries[0]).sort(), ['nickname', 'rank', 'tokens', 'trend']);
    assert.equal(board.json().entries[0].tokens, 4600);
    assert.equal(board.json().entries.length, 1);
    for (const forbidden of ['requests', 'topModel', 'topChannel', 'model', 'channel', 'provider']) {
      assert.ok(!board.body.includes(forbidden));
    }
    const modelsKind = await call(handler, 'GET', '/v1/leaderboard?kind=models');
    assert.equal(modelsKind.status, 409);

    const overview = await call(handler, 'GET', '/v1/overview');
    assert.deepEqual(Object.keys(overview.json()).sort(), ['generatedAt', 'growth30d', 'split', 'today', 'trend7d']);
    assert.deepEqual(Object.keys(overview.json().today).sort(), ['anonymousContributors', 'publicContributors', 'tokens']);
    assert.ok(overview.json().trend7d.every((row) => Object.keys(row).sort().join(',') === 'day,tokens'));
    assert.ok(overview.json().growth30d.every((row) => Object.keys(row).sort().join(',') === 'contributors,day,tokens'));
    assert.equal(overview.json().today.tokens, 4800);
    assert.equal(overview.json().today.publicContributors, 1);
    assert.equal(overview.json().today.anonymousContributors, 1);
    assert.equal(overview.json().split.input, 4800);
    assert.equal(overview.json().split.output, 0);

    const rank = await call(handler, 'GET', '/v1/me/rank?period=week', undefined, alice.auth);
    assert.deepEqual(Object.keys(rank.json()).sort(), ['participants', 'public', 'rank', 'tokens']);
    assert.equal(rank.json().rank, 1);
    assert.equal(rank.json().tokens, 4600);
    assert.equal(rank.json().participants, 1);

    await call(handler, 'PATCH', '/v1/me', { contribute: false }, bob.auth);
    const afterRevoke = await call(handler, 'GET', '/v1/overview');
    assert.equal(afterRevoke.json().today.tokens, 4600);
    assert.equal(afterRevoke.json().today.anonymousContributors, 0);
    assert.equal(afterRevoke.json().trend7d.find((row) => row.day === day).tokens, 4600);
    assert.equal(afterRevoke.json().growth30d.find((row) => row.day === day).tokens, 4600);

    await call(handler, 'DELETE', '/v1/me', undefined, alice.auth);
    await call(handler, 'DELETE', '/v1/me', undefined, bob.auth);
    const empty = await call(handler, 'GET', '/v1/overview');
    assert.equal(empty.json().today.tokens, 0);
    assert.equal(empty.json().today.publicContributors, 0);
    assert.equal(empty.json().today.anonymousContributors, 0);
    assert.equal(empty.json().split.input, 0);
    assert.equal((await call(handler, 'GET', '/v1/leaderboard?period=week&kind=users')).json().entries.length, 0);
    for (const table of ['lb_user', 'lb_session', 'lb_day_total', 'lb_day_snapshot', 'lb_key_binding']) {
      const { rows } = await pool.query(`SELECT COUNT(*)::int AS c FROM ${table}`);
      assert.equal(rows[0].c, 0, table);
    }
  });
});
