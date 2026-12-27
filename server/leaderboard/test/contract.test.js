import assert from 'node:assert/strict';
import test from 'node:test';
import crypto from 'node:crypto';
import { Store, sha256Hex, subjectOf } from '../src/store.js';
import { validateContributions } from '../src/validate.js';
import { withTestStore } from './helpers.js';

test('identity derivation and hashing', () => {
  const pepper = 'x'.repeat(40);
  assert.equal(subjectOf(pepper, 12345), subjectOf(pepper, '12345'));
  assert.notEqual(subjectOf(pepper, 12345), subjectOf('y'.repeat(40), 12345));
  assert.equal(sha256Hex('hello'), crypto.createHash('sha256').update('hello').digest('hex'));
});

test('store upload enforces advisory lock, revision monotonicity and idempotency', async () => {
  await withTestStore(async (store, handler, admin) => {
    const day = '2026-12-27';
    const { rows: [user] } = await admin.query(
      'INSERT INTO lb_user (subject, contribute, consent_since) VALUES ($1, TRUE, now()) RETURNING id',
      ['a'.repeat(64)],
    );
    const snap = (revision, input) => validateContributions({
      schema: 2, snapshots: [{ day, revision, input, output: 0 }],
    })[0];
    const [first, second] = await Promise.all([
      store.upload(user.id, [snap(5, 100)]),
      store.upload(user.id, [snap(5, 100)]),
    ]);
    assert.deepEqual([first.accepted[0].revision, second.accepted[0].revision], [5, 5]);
    const same = await store.upload(user.id, [snap(5, 100)]);
    assert.deepEqual(same.accepted, [{ day, revision: 5 }]);
    await assert.rejects(() => store.upload(user.id, [snap(5, 200)]), (err) => err.code === 'CONFLICT');
    await assert.rejects(() => store.upload(user.id, [snap(4, 300)]), (err) => err.code === 'CONFLICT');
    const higher = await store.upload(user.id, [snap(6, 400)]);
    assert.deepEqual(higher.accepted, [{ day, revision: 6 }]);
    const { rows } = await admin.query('SELECT revision, input FROM lb_day_total WHERE user_id=$1', [user.id]);
    assert.equal(Number(rows[0].revision), 6);
    assert.equal(Number(rows[0].input), 400);
  });
});
