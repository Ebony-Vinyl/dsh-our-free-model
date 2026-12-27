import crypto from 'node:crypto';
import { ApiError, SCHEMA_VERSION, SERVICE_NAME, SERVICE_VERSION, bad, unauthorized, conflict } from './config.js';
import { MAX_BODY_BYTES, isPlainObject, limitParam, nicknameField, periodParam } from './validate.js';

const PUBLIC_CACHE_CONTROL = 'public, max-age=30, stale-while-revalidate=60';
const PERIODS = ['today', 'yesterday', 'week', 'month', 'all'];

function sendJson(res, status, value, headers = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function sendNoContent(res, headers = {}) {
  res.writeHead(204, { 'Cache-Control': 'no-store', ...headers });
  res.end();
}

export function clientIp(req, trustedProxies = []) {
  const forwarded = req.headers['x-forwarded-for'];
  const remote = (req.socket.remoteAddress || 'unknown').slice(0, 128);
  if (typeof forwarded !== 'string' || !forwarded.trim()) return remote;
  const parts = forwarded.split(',').map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return remote;
  if (trustedProxies.length === 0) return parts[parts.length - 1].slice(0, 128);
  let index = parts.length - 1;
  while (index > 0 && trustedProxies.includes(parts[index])) index -= 1;
  return parts[index].slice(0, 128);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new ApiError(413, 'INVALID', 'request body too large');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw bad('invalid JSON');
  }
}

export function createHandler(store, nowFn = Date.now) {
  return async function handler(req, res) {
    const url = new URL(req.url || '/', 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method || 'GET';
    const authHeaders = { 'Cache-Control': 'no-store' };
    const publicHeaders = { 'Cache-Control': PUBLIC_CACHE_CONTROL };
    try {
      if (path === '/health' && method === 'GET') {
        return sendJson(res, 200, { ok: true, service: SERVICE_NAME, version: SERVICE_VERSION, schema: store.schema || SCHEMA_VERSION }, authHeaders);
      }

      if (path === '/v1/auth/device/start' && method === 'POST') {
        await readBody(req);
        const result = await store.withTransaction((client) => store.createDeviceLogin(client, clientIp(req, store.config.trustedProxies)));
        return sendJson(res, 200, result, authHeaders);
      }

      if (path === '/v1/auth/device/poll' && method === 'POST') {
        const body = await readBody(req);
        const result = await store.pollDeviceLogin(body && body.deviceCode);
        return sendJson(res, 200, result, authHeaders);
      }

      if (path === '/v1/auth/logout' && method === 'POST') {
        const user = await store.authenticate(req.headers.authorization);
        await store.logout(user.token_hash);
        return sendNoContent(res);
      }

      if (path === '/v1/me' && method === 'GET') {
        const user = await store.authenticate(req.headers.authorization);
        return sendJson(res, 200, await store.getProfile(user), authHeaders);
      }

      if (path === '/v1/me' && method === 'PATCH') {
        const user = await store.authenticate(req.headers.authorization);
        const body = await readBody(req);
        if (!isPlainObject(body)) throw bad('invalid body');
        const patch = {};
        for (const key of ['contribute', 'public']) {
          if (body[key] !== undefined) {
            if (typeof body[key] !== 'boolean') throw bad(`invalid ${key}`);
            patch[key] = body[key];
          }
        }
        if (body.nickname !== undefined) {
          if (body.nickname === null) {
            patch.nickname = null;
          } else {
            patch.nickname = nicknameField(body.nickname);
          }
        }
        return sendJson(res, 200, await store.updateProfile(user.id, patch), authHeaders);
      }

      if (path === '/v1/me' && method === 'DELETE') {
        const user = await store.authenticate(req.headers.authorization);
        await store.deleteUser(user.id);
        return sendNoContent(res);
      }

      if (path === '/v1/me/rank' && method === 'GET') {
        const user = await store.authenticate(req.headers.authorization);
        const period = periodParam(url.searchParams.get('period'), PERIODS, 'today');
        return sendJson(res, 200, await store.myRank(user.id, period, nowFn()), authHeaders);
      }

      if (path === '/internal/consent' && method === 'GET') {
        requireInternal(req, store);
        const subject = url.searchParams.get('subject');
        if (!subject || !/^[a-f0-9]{64}$/.test(subject)) throw bad('invalid subject');
        return sendJson(res, 200, await store.getConsent(subject), authHeaders);
      }

      if (path === '/internal/key-binding' && method === 'POST') {
        requireInternal(req, store);
        const body = await readBody(req);
        if (!body || typeof body.subject !== 'string' || !/^[a-f0-9]{64}$/.test(body.subject)) throw bad('invalid subject');
        if (!Number.isSafeInteger(body.sub2apiKeyId) || body.sub2apiKeyId < 1) throw bad('invalid key id');
        await store.registerKeyBinding(body.subject, body.sub2apiKeyId);
        return sendJson(res, 200, { ok: true }, authHeaders);
      }

      if (path === '/internal/sync' && method === 'POST') {
        requireInternal(req, store);
        return sendJson(res, 200, await store.syncFromSub2Api(), authHeaders);
      }

      if (path === '/v1/leaderboard' && method === 'GET') {
        const period = periodParam(url.searchParams.get('period'), PERIODS, 'today');
        const kind = url.searchParams.get('kind');
        if (kind !== null && kind !== '' && kind !== 'users') throw conflict('only users leaderboard is supported');
        const limit = limitParam(url.searchParams.get('limit'));
        return sendJson(res, 200, await store.leaderboard(period, limit, nowFn()), publicHeaders);
      }

      if (path === '/v1/overview' && method === 'GET') {
        return sendJson(res, 200, await store.overview(nowFn()), publicHeaders);
      }

      throw new ApiError(404, 'NOT_FOUND', 'route not found');
    } catch (error) {
      if (error instanceof ApiError) {
        return sendJson(res, error.status, { error: { code: error.code, message: error.message } }, authHeaders);
      }
      if (error && error.code === '23505') {
        return sendJson(res, 409, { error: { code: 'CONFLICT', message: 'duplicate resource' } }, authHeaders);
      }
      console.error(JSON.stringify({ level: 'ERROR', msg: error?.message || String(error), path, method }));
      return sendJson(res, 500, { error: { code: 'UNAVAILABLE', message: 'internal error' } }, authHeaders);
    }
  };
}

function requireInternal(req, store) {
  const expected = store.config.internalToken;
  const provided = req.headers['x-internal-token'];
  if (!expected || typeof provided !== 'string') throw unauthorized();
  const expectedBytes = Buffer.from(expected);
  const providedBytes = Buffer.from(provided);
  if (providedBytes.length !== expectedBytes.length || !crypto.timingSafeEqual(providedBytes, expectedBytes)) throw unauthorized();
}
