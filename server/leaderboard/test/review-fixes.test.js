import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import { sha256Hex } from '../src/store.js';

import { shanghaiDayString } from '../src/time.js';
import { call, withTestStore, addUser, upload } from './helpers.js';
import { clientIp } from '../src/http.js';

test('pollDeviceLogin calls GitHub only after waitUntil; handles pending, slow_down and success', async () => {
  await withTestStore(async (store, handler, pool) => {
    const deviceCode = 'device-review-test';
    const deviceCodeHash = sha256Hex(deviceCode);
    await pool.query(
      `INSERT INTO lb_device_login (device_code_hash, user_code, github_device_code, interval_seconds, expires_at, last_poll_at)
       VALUES ($1, 'ABCD-1234', $2, 5, now() + interval '15 minutes', now())`,
      [deviceCodeHash, deviceCode],
    );
    let calls = 0;
    let mode = 'pending';
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      calls += 1;
      if (String(url).includes('access_token')) {
        if (mode === 'pending') return new Response(JSON.stringify({ error: 'authorization_pending' }), { status: 200 });
        if (mode === 'slow_down') return new Response(JSON.stringify({ error: 'slow_down' }), { status: 200 });
        return new Response(JSON.stringify({ access_token: 'gh-token-not-stored' }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: 42424242, login: 'test-login' }), { status: 200 });
    };
    try {
      const early = await call(handler, 'POST', '/v1/auth/device/poll', { deviceCode });
      assert.equal(early.json().status, 'pending');
      assert.equal(calls, 0);
      await pool.query('UPDATE lb_device_login SET last_poll_at = now() - interval \'10 seconds\' WHERE device_code_hash = $1', [deviceCodeHash]);
      const pending = await call(handler, 'POST', '/v1/auth/device/poll', { deviceCode });
      assert.equal(pending.json().status, 'pending');
      assert.equal(calls, 1);
      await pool.query('UPDATE lb_device_login SET last_poll_at = now() - interval \'20 seconds\' WHERE device_code_hash = $1', [deviceCodeHash]);
      mode = 'slow_down';
      const slowed = await call(handler, 'POST', '/v1/auth/device/poll', { deviceCode });
      assert.equal(slowed.json().status, 'pending');
      assert.equal(calls, 2);
      const row = (await pool.query('SELECT interval_seconds FROM lb_device_login WHERE device_code_hash = $1', [deviceCodeHash])).rows[0];
      assert.equal(row.interval_seconds, 10);
      await pool.query('UPDATE lb_device_login SET last_poll_at = now() - interval \'60 seconds\', slow_down_until = now() - interval \'1 second\' WHERE device_code_hash = $1', [deviceCodeHash]);
      mode = 'ok';
      const ok = await call(handler, 'POST', '/v1/auth/device/poll', { deviceCode });
      assert.equal(ok.json().status, 'ok');
      assert.equal(ok.json().token.length > 30, true);
      assert.deepEqual(ok.json().user, {
        contribute: false, public: false, nickname: null,
        createdAt: ok.json().user.createdAt, updatedAt: ok.json().user.updatedAt,
      });
      assert.equal(calls, 4);
      const me = await call(handler, 'GET', '/v1/me', undefined, { authorization: `Bearer ${ok.json().token}` });
      assert.equal(me.status, 200);
      assert.equal(me.json().public, false);
      const stored = (await pool.query('SELECT device_code_hash FROM lb_device_login WHERE device_code_hash = $1', [deviceCodeHash])).rows;
      assert.equal(stored.length, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('myRank is correct past rank 1000 and participants are distinct public contributors', async () => {
  await withTestStore(async (store, handler, pool) => {
    const day = shanghaiDayString(Date.now() - 3600000);
    const lower = await addUser(pool, 'review-low-user', { public: true, nickname: 'low-rank-user' });
    for (let index = 0; index < 1001; index += 1) {
      const user = await addUser(pool, `review-top-${index}`, { public: true, nickname: `top-${String(index).padStart(4, '0')}` });
      await upload(pool, user.user.id, day, 1000000 - index);
      if (index === 999) await upload(pool, user.user.id, day, 1000000 - index, 2);
    }
    await upload(pool, lower.user.id, day, 1);
    const rank = await call(handler, 'GET', '/v1/me/rank?period=week', undefined, lower.auth);
    assert.equal(rank.status, 200);
    assert.equal(rank.json().public, true);
    assert.equal(rank.json().rank, 1002);
    assert.equal(rank.json().participants, 1002);
    assert.equal(rank.json().tokens, 1);
    assert.equal('requests' in rank.json(), false);
    const board = await call(handler, 'GET', '/v1/leaderboard?period=week&kind=users&limit=100');
    assert.equal(board.json().entries.length, 100);
    assert.equal(board.json().entries[0].nickname, 'top-0000');
  });
});

test('profile consent edges: contribute=false clears public; empty nickname and null nickname return 400', async () => {
  await withTestStore(async (store, handler, pool) => {
    const user = await addUser(pool, 'review-consent', { contribute: true, public: true, nickname: 'night-owl' });
    const noContribute = await call(handler, 'PATCH', '/v1/me', { contribute: false }, user.auth);
    assert.equal(noContribute.status, 200);
    assert.equal(noContribute.json().contribute, false);
    assert.equal(noContribute.json().public, false);

    const enableContribute = await call(handler, 'PATCH', '/v1/me', { contribute: true }, user.auth);
    assert.equal(enableContribute.status, 200);
    const emptyNick = await call(handler, 'PATCH', '/v1/me', { public: true, nickname: '' }, user.auth);
    assert.equal(emptyNick.status, 400);
    assert.equal(emptyNick.json().error.code, 'INVALID');
    const nullNick = await call(handler, 'PATCH', '/v1/me', { public: true, nickname: null }, user.auth);
    assert.equal(nullNick.status, 400);
    assert.equal(nullNick.json().error.code, 'INVALID');
    const noPublicWithoutContribute = await call(handler, 'PATCH', '/v1/me', { contribute: false, public: true }, user.auth);
    assert.equal(noPublicWithoutContribute.status, 200);
    assert.equal(noPublicWithoutContribute.json().public, false);
  });
});

test('overview trend7d has exactly 7 zero-filled entries', async () => {
  await withTestStore(async (store, handler) => {
    const res = await call(handler, 'GET', '/v1/overview');
    assert.equal(res.status, 200);
    assert.equal(res.json().trend7d.length, 7);
    assert.ok(res.json().trend7d.every((row) => row.tokens === 0 && 'requests' in row === false));
  });
});

test('X-Forwarded-For uses rightmost client address for device start rate limit', async () => {
  const headers = { 'x-forwarded-for': '1.2.3.4, 198.51.100.9' };
  assert.equal(clientIp({ headers, socket: { remoteAddress: '127.0.0.1' } }, []), '198.51.100.9');
  assert.equal(clientIp({ headers, socket: { remoteAddress: '127.0.0.1' } }, ['198.51.100.9']), '1.2.3.4');
  await withTestStore(async (store, handler) => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({
      device_code: 'xff-device', user_code: 'WXYZ-1234', expires_in: 900, interval: 5,
    }), { status: 200 });
    try {
      const spoofed = '1.2.3.4';
      for (let index = 0; index < 11; index += 1) {
        const res = await call(handler, 'POST', '/v1/auth/device/start', {},
          { 'x-forwarded-for': `${spoofed}, 198.51.100.9` });
        if (index < 10) assert.equal(res.status, 200);
        else assert.equal(res.status, 429);
      }
      const differentRealClient = await call(handler, 'POST', '/v1/auth/device/start', {},
        { 'x-forwarded-for': '1.2.3.4, 203.0.113.99' });
      assert.equal(differentRealClient.status, 200);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('overview excludes revoked contributors and includes anonymous contributors', async () => {
  await withTestStore(async (store, handler, pool) => {
    const day = shanghaiDayString(Date.now() - 3600000);
    const revoked = await addUser(pool, 'privacy-revoked', { contribute: true, public: false, nickname: null });
    const anon = await addUser(pool, 'privacy-anon', { contribute: true, public: false, nickname: null });
    const publicUser = await addUser(pool, 'privacy-public', { contribute: true, public: true, nickname: 'public-user' });
    await upload(pool, revoked.user.id, day, 500);
    await upload(pool, anon.user.id, day, 300);
    await upload(pool, publicUser.user.id, day, 200);

    const before = await call(handler, 'GET', '/v1/overview');
    assert.equal(before.json().today.tokens, 1000);
    assert.equal(before.json().today.publicContributors, 1);
    assert.equal(before.json().today.anonymousContributors, 2);
    assert.equal(before.json().trend7d.find((row) => row.day === day).tokens, 1000);
    assert.equal(before.json().growth30d.find((row) => row.day === day).tokens, 1000);
    assert.equal(before.json().growth30d.find((row) => row.day === day).contributors, 3);
    assert.deepEqual(Object.keys(before.json().today).sort(), ['anonymousContributors', 'publicContributors', 'tokens']);
    const usersBoard = await call(handler, 'GET', '/v1/leaderboard?period=week&kind=users');
    assert.equal(usersBoard.json().entries.length, 1);
    assert.equal(usersBoard.json().entries[0].nickname, 'public-user');

    const toggled = await call(handler, 'PATCH', '/v1/me', { contribute: false }, revoked.auth);
    assert.equal(toggled.status, 200);
    assert.equal(store.cache.size, 0);
    const after = await call(handler, 'GET', '/v1/overview');
    assert.equal(after.json().today.tokens, 500);
    assert.equal(after.json().today.publicContributors, 1);
    assert.equal(after.json().today.anonymousContributors, 1);
    assert.equal(after.json().trend7d.find((row) => row.day === day).tokens, 500);
    assert.equal(after.json().growth30d.find((row) => row.day === day).tokens, 500);
    assert.equal(after.json().growth30d.find((row) => row.day === day).contributors, 2);
    assert.equal(after.json().split.input, 500);
  });
});
