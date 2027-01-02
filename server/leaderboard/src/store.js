import crypto from 'node:crypto';
import pg from 'pg';
import { bad, conflict, forbidden, rateLimited, unauthorized, unavailable } from './config.js';
import { periodDays, previousPeriodDays, shanghaiDayString, dayStringToUtcDate } from './time.js';
import { nicknameField } from './validate.js';
import { migrate } from './migrate.js';

const SESSION_TTL_MS = 30 * 86400000;
const UPLOAD_LIMIT_PER_HOUR = 60;
const DEVICE_START_LIMIT_PER_HOUR = 10;
const LIVE_DEVICE_LIMIT = 200;

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function subjectOf(pepper, githubId) {
  return crypto.createHmac('sha256', pepper).update(String(githubId)).digest('hex');
}

export function randomToken() {
  return crypto.randomBytes(32).toString('base64url');
}

export function randomUserCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  const part = (start, len) => Array.from(bytes.subarray(start, start + len), (byte) => alphabet[byte % alphabet.length]).join('');
  return `${part(0, 4)}-${part(4, 4)}`;
}

export class Store {
  constructor(config, pool = null) {
    this.config = config;
    this.pool = pool || new pg.Pool({ connectionString: config.databaseUrl, max: 16 });
    this.cache = new Map();
    this.cacheTtl = 30000;
    this.deviceStarts = new Map();
    this.uploadCounts = new Map();
  }

  async init() {
    this.schema = await migrate(this.pool, this.config.rootDir);
    await this.pool.query('UPDATE lb_user SET consent_since = now() WHERE contribute = TRUE AND consent_since IS NULL');
    return this.schema;
  }

  async close() {
    await this.pool.end();
  }

  invalidateCache() {
    this.cache.clear();
  }

  getCached(key) {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (entry.at + this.cacheTtl <= Date.now()) {
      this.cache.delete(key);
      return null;
    }
    return entry.value;
  }

  setCached(key, value) {
    this.cache.set(key, { at: Date.now(), value });
  }

  pruneMap(map, windowMs, now = Date.now()) {
    for (const [key, row] of map) {
      if (row.windowStart + windowMs <= now) map.delete(key);
    }
  }

  checkRate(map, key, limit, windowMs, now = Date.now()) {
    this.pruneMap(map, windowMs, now);
    const row = map.get(key);
    if (!row || row.windowStart + windowMs <= now) {
      map.set(key, { windowStart: now, count: 1 });
      return;
    }
    row.count += 1;
    if (row.count > limit) throw rateLimited('rate limit exceeded');
  }

  async withTransaction(fn) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch {}
      throw error;
    } finally {
      client.release();
    }
  }

  async createDeviceLogin(client, ip) {
    this.checkRate(this.deviceStarts, ip, DEVICE_START_LIMIT_PER_HOUR, 3600000);
    const { rows } = await client.query('SELECT COUNT(*)::int AS count FROM lb_device_login WHERE expires_at > now() AND status = \'pending\'');
    if (rows[0].count >= LIVE_DEVICE_LIMIT) throw unavailable('too many live device sessions');
    const response = await fetch('https://github.com/login/device/code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'ofm-leaderboard' },
      body: JSON.stringify({ client_id: this.config.githubClientId, scope: 'read:user' }),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw unavailable('github device flow unavailable');
    const github = await response.json();
    if (!github.device_code || !github.user_code) throw unavailable('invalid github device response');
    const expiresIn = Number(github.expires_in) || 900;
    const interval = Math.max(1, Number(github.interval) || 5);
    const deviceCodeHash = sha256Hex(github.device_code);
    const expiresAt = new Date(Date.now() + Math.min(expiresIn, 900) * 1000);
    await client.query(
      `INSERT INTO lb_device_login (device_code_hash, user_code, github_device_code, interval_seconds, expires_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (device_code_hash) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
      [deviceCodeHash, github.user_code, github.device_code, interval, expiresAt],
    );
    return {
      deviceCode: github.device_code,
      userCode: github.user_code,
      verificationUri: github.verification_uri || 'https://github.com/login/device',
      expiresIn,
      interval,
    };
  }

  async pollDeviceLogin(deviceCode) {
    if (typeof deviceCode !== 'string' || !deviceCode || deviceCode.length > 512) throw unauthorized('invalid device code');
    const deviceCodeHash = sha256Hex(deviceCode);
    const { rows } = await this.pool.query('SELECT * FROM lb_device_login WHERE device_code_hash = $1', [deviceCodeHash]);
    const row = rows[0];
    if (!row) throw unauthorized('unknown device code');
    if (new Date(row.expires_at).getTime() <= Date.now() || row.status === 'expired') {
      await this.pool.query('UPDATE lb_device_login SET status = \'expired\' WHERE device_code_hash = $1', [deviceCodeHash]);
      return { status: 'expired' };
    }
    if (row.status === 'denied') return { status: 'denied' };
    const now = Date.now();
    const lastPoll = new Date(row.last_poll_at).getTime();
    const waitUntil = Math.max(lastPoll + row.interval_seconds * 1000, new Date(row.slow_down_until).getTime());
    if (now >= waitUntil) {
      const response = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'ofm-leaderboard' },
        body: JSON.stringify({
          client_id: this.config.githubClientId,
          device_code: row.github_device_code,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw unavailable('github token exchange unavailable');
      const data = await response.json();
      const error = data.error;
      if (error === 'authorization_pending') {
        await this.pool.query('UPDATE lb_device_login SET last_poll_at = now() WHERE device_code_hash = $1', [deviceCodeHash]);
        return { status: 'pending' };
      }
      if (error === 'slow_down') {
        await this.pool.query(
          'UPDATE lb_device_login SET last_poll_at = now(), interval_seconds = LEAST(interval_seconds + 5, 60), slow_down_until = now() + (interval_seconds + 5) * interval \'1 second\' WHERE device_code_hash = $1',
          [deviceCodeHash],
        );
        return { status: 'pending' };
      }
      if (error === 'expired_token') {
        await this.pool.query('UPDATE lb_device_login SET status = \'expired\' WHERE device_code_hash = $1', [deviceCodeHash]);
        return { status: 'expired' };
      }
      if (error === 'access_denied') {
        await this.pool.query('UPDATE lb_device_login SET status = \'denied\' WHERE device_code_hash = $1', [deviceCodeHash]);
        return { status: 'denied' };
      }
      if (error) throw unavailable(`github device error: ${error}`);
      const githubToken = data.access_token;
      if (!githubToken) throw unavailable('missing github access token');
      const userResponse = await fetch('https://api.github.com/user', {
        headers: { Authorization: `Bearer ${githubToken}`, Accept: 'application/vnd.github+json', 'User-Agent': 'ofm-leaderboard' },
        signal: AbortSignal.timeout(15000),
      });
      if (!userResponse.ok) throw unavailable('github user lookup failed');
      const githubUser = await userResponse.json();
      if (typeof githubUser.id !== 'number' && typeof githubUser.id !== 'string') throw unavailable('invalid github user');
      const subject = subjectOf(this.config.pepper, githubUser.id);
      const token = randomToken();
      const tokenHash = sha256Hex(token);
      const profile = await this.withTransaction(async (client) => {
        const upsert = await client.query(
          `INSERT INTO lb_user (subject) VALUES ($1)
           ON CONFLICT (subject) DO UPDATE SET updated_at = lb_user.updated_at
           RETURNING id, contribute, public, nickname, created_at, updated_at`,
          [subject],
        );
        const user = upsert.rows[0];
        await client.query(
          'INSERT INTO lb_session (token_hash, user_id, expires_at) VALUES ($1, $2, $3)',
          [tokenHash, user.id, new Date(Date.now() + SESSION_TTL_MS)],
        );
        await client.query('DELETE FROM lb_device_login WHERE device_code_hash = $1', [deviceCodeHash]);
        return formatUser(user);
      });
      this.invalidateCache();
      return { status: 'ok', token, user: profile };
    }
    return { status: 'pending' };
  }

  async authenticate(header) {
    if (!header || typeof header !== 'string' || !/^Bearer\s+\S+$/i.test(header)) throw unauthorized();
    const token = header.replace(/^Bearer\s+/i, '').trim();
    const tokenHash = sha256Hex(token);
    const { rows } = await this.pool.query(
      `SELECT u.id, u.subject, u.contribute, u.public, u.nickname, u.created_at, u.updated_at, s.token_hash
       FROM lb_session s JOIN lb_user u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > now()`,
      [tokenHash],
    );
    if (!rows[0]) throw unauthorized();
    await this.pool.query('UPDATE lb_session SET last_used_at = now(), expires_at = $2 WHERE token_hash = $1', [
      tokenHash, new Date(Date.now() + SESSION_TTL_MS),
    ]);
    return rows[0];
  }

  async logout(tokenHash) {
    await this.pool.query('DELETE FROM lb_session WHERE token_hash = $1', [tokenHash]);
  }

  async getProfile(user) {
    return formatUser(user);
  }

  async updateProfile(userId, patch) {
    const result = await this.withTransaction(async (client) => {
      const { rows } = await client.query('SELECT * FROM lb_user WHERE id = $1 FOR UPDATE', [userId]);
      if (!rows[0]) throw unauthorized();
      const current = rows[0];
      const contribute = patch.contribute === undefined ? current.contribute : patch.contribute;
      let publicFlag = patch.public === undefined ? current.public : patch.public;
      const nickname = patch.nickname === undefined ? current.nickname : patch.nickname;
      if (!contribute) publicFlag = false;
      let finalNickname = nickname;
      if (publicFlag) {
        if (!contribute) throw forbidden('public requires contribute');
        if (!finalNickname) throw bad('public requires nickname');
        finalNickname = nicknameField(finalNickname);
      } else if (finalNickname !== null) {
        finalNickname = nicknameField(finalNickname);
      }
      const updated = await client.query(
        'UPDATE lb_user SET contribute = $2, public = $3, nickname = $4, updated_at = now() WHERE id = $1 RETURNING *',
        [userId, contribute, publicFlag, finalNickname],
      );
      if (contribute && !current.contribute) {
        await client.query('UPDATE lb_user SET consent_since = now() WHERE id = $1', [userId]);
      } else if (!contribute && current.contribute) {
        await client.query('UPDATE lb_user SET consent_since = NULL WHERE id = $1', [userId]);
        await client.query('DELETE FROM lb_day_total WHERE user_id = $1', [userId]);
        await client.query('DELETE FROM lb_day_snapshot WHERE user_id = $1', [userId]);
      }
      return formatUser(updated.rows[0]);
    });
    this.invalidateCache();
    return result;
  }

  async deleteUser(userId) {
    await this.withTransaction(async (client) => {
      await client.query('DELETE FROM lb_key_binding WHERE subject = (SELECT subject FROM lb_user WHERE id = $1)', [userId]);
      await client.query('DELETE FROM lb_user WHERE id = $1', [userId]);
    });
    this.invalidateCache();
  }

  async getConsent(subject) {
    const { rows } = await this.pool.query('SELECT contribute, consent_since FROM lb_user WHERE subject = $1', [subject]);
    return { contribute: rows[0]?.contribute === true, consentSince: rows[0]?.consent_since ?? null };
  }

  async registerKeyBinding(subject, keyId) {
    await this.withTransaction(async (client) => {
      const { rows } = await client.query('SELECT id FROM lb_user WHERE subject = $1', [subject]);
      if (!rows[0] || !rows[0].id) throw unauthorized('unknown subject');
      await client.query(
        'INSERT INTO lb_key_binding (subject, sub2api_key_id) VALUES ($1, $2) ON CONFLICT (subject) DO UPDATE SET sub2api_key_id = EXCLUDED.sub2api_key_id',
        [subject, keyId],
      );
    });
  }

  async syncFromSub2Api() {
    if (!this.config.readerDatabaseUrl) return { synced: 0, skipped: true };
    const reader = new pg.Pool({ connectionString: this.config.readerDatabaseUrl, max: 4 });
    try {
      const { rows: bindings } = await this.pool.query(
        `SELECT u.id, b.subject, b.sub2api_key_id, u.consent_since
         FROM lb_key_binding b JOIN lb_user u ON u.subject = b.subject
         WHERE u.contribute = TRUE AND u.consent_since IS NOT NULL`,
      );
      if (bindings.length === 0) return { synced: 0, skipped: false };
      const ids = bindings.map((row) => Number(row.sub2api_key_id));
      const { rows: usage } = await reader.query(
        `SELECT api_key_id,
                to_char(created_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') AS day,
                COALESCE(SUM(input_tokens), 0)::bigint AS input,
                COALESCE(SUM(output_tokens), 0)::bigint AS output
         FROM usage_logs ul
         JOIN (SELECT unnest($1::bigint[]) AS key_id, unnest($2::timestamptz[]) AS consent_since) b
           ON b.key_id = ul.api_key_id
         WHERE ul.created_at >= b.consent_since AND ul.created_at >= $3
         GROUP BY ul.api_key_id, b.consent_since, 2`,
        [ids, bindings.map((row) => new Date(row.consent_since)), new Date(Date.now() - 90 * 86400000)],
      );
      const byKey = new Map(bindings.map((row) => [Number(row.sub2api_key_id), row]));
      let synced = 0;
      await this.withTransaction(async (client) => {
        for (const row of usage) {
          const binding = byKey.get(Number(row.api_key_id));
          if (!binding) continue;
          // The day is formatted in SQL as Shanghai calendar text; wrapping it
          // in a JS Date would re-read it as local midnight and shift UTC+ timezones.
          const day = String(row.day);
          const input = Number(row.input);
          const output = Number(row.output);
          await client.query(
            `INSERT INTO lb_day_total (user_id, day, revision, input, output, calls, failed, unknown_calls)
             VALUES ($1, $2, 1, $3, $4, 0, 0, 0)
             ON CONFLICT (user_id, day) DO UPDATE SET input = EXCLUDED.input, output = EXCLUDED.output, revision = lb_day_total.revision + 1`,
            [binding.id, day, input, output],
          );
          synced += 1;
        }
      });
      if (synced > 0) this.invalidateCache();
      return { synced, skipped: false };
    } finally {
      await reader.end();
    }
  }

  async upload(userId, snapshots) {
    this.checkRate(this.uploadCounts, String(userId), UPLOAD_LIMIT_PER_HOUR, 3600000);
    const accepted = [];
    await this.withTransaction(async (client) => {
      for (const snap of snapshots) {
        const key = `${userId}:${snap.day}`;
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
        const latest = await client.query(
          'SELECT revision, content_hash FROM lb_day_snapshot WHERE user_id = $1 AND day = $2 ORDER BY revision DESC LIMIT 1',
          [userId, snap.day],
        );
        if (latest.rows[0]) {
          const current = latest.rows[0];
          if (snap.revision < current.revision) throw conflict('revision lower than current');
          if (snap.revision === current.revision) {
            if (current.content_hash !== snap.contentHash) throw conflict('revision conflict: different payload');
            accepted.push({ day: snap.day, revision: snap.revision });
            continue;
          }
        }
        const check = await client.query('SELECT revision, content_hash FROM lb_day_snapshot WHERE user_id = $1 AND day = $2 AND revision = $3', [userId, snap.day, snap.revision]);
        if (check.rows[0]) {
          if (check.rows[0].content_hash !== snap.contentHash) throw conflict('revision conflict: different payload');
          accepted.push({ day: snap.day, revision: snap.revision });
          continue;
        }
        await client.query('DELETE FROM lb_day_total WHERE user_id = $1 AND day = $2', [userId, snap.day]);
        await client.query('DELETE FROM lb_day_snapshot WHERE user_id = $1 AND day = $2', [userId, snap.day]);
        await client.query(
          `INSERT INTO lb_day_total (user_id, day, revision, input, output, calls, failed, unknown_calls)
           VALUES ($1, $2, $3, $4, $5, 0, 0, 0)`,
          [userId, snap.day, snap.revision, snap.input, snap.output],
        );
        await client.query(
          'INSERT INTO lb_day_snapshot (user_id, day, revision, content_hash) VALUES ($1, $2, $3, $4)',
          [userId, snap.day, snap.revision, snap.contentHash],
        );
        accepted.push({ day: snap.day, revision: snap.revision });
      }
    });
    this.invalidateCache();
    return { accepted, rejected: [] };
  }

  async leaderboard(period, limit, now = Date.now()) {
    const key = `leaderboard:${period}:users:${limit}`;
    const cached = this.getCached(key);
    if (cached) return cached;
    const [start, end] = periodDays(period, now);
    const prev = period === 'all' ? null : previousPeriodDays(period, now);
    let rows = await this.queryUserBoard(start, end, limit);
    if (prev) {
      const prevRows = await this.queryUserBoard(prev[0], prev[1], 100);
      const prevRank = new Map(prevRows.map((row, index) => [row.id, index + 1]));
      rows = rows.map((row, index) => ({ rank: index + 1, nickname: row.nickname, tokens: row.tokens, trend: prevRank.has(row.id) ? prevRank.get(row.id) - (index + 1) : null }));
    } else {
      rows = rows.map((row, index) => ({ rank: index + 1, nickname: row.nickname, tokens: row.tokens, trend: null }));
    }
    const result = { period, kind: 'users', generatedAt: new Date(now).toISOString(), entries: rows };
    this.setCached(key, result);
    return result;
  }

  async queryUserBoard(start, end, limit) {
    const { rows } = await this.pool.query(
      `SELECT u.id, u.nickname, SUM(t.input + t.output)::bigint AS tokens
       FROM lb_day_total t JOIN lb_user u ON u.id = t.user_id
       WHERE t.day >= $1 AND t.day <= $2 AND u.contribute = TRUE AND u.public = TRUE
       GROUP BY u.id, u.nickname
       ORDER BY tokens DESC, u.nickname ASC, u.id ASC
       LIMIT $3`,
      [start, end, limit],
    );
    return rows.map((row) => ({ ...row, tokens: Number(row.tokens) }));
  }

  async overview(now = Date.now()) {
    const key = 'overview';
    const cached = this.getCached(key);
    if (cached) return cached;
    const today = shanghaiDayString(now);
    const todayDate = dayStringToUtcDate(today);
    const start7 = new Date(todayDate.getTime() - 6 * 86400000).toISOString().slice(0, 10);
    const start30 = new Date(todayDate.getTime() - 29 * 86400000).toISOString().slice(0, 10);
    const [todayStats, trend7, growth30] = await Promise.all([
      this.pool.query(
        `SELECT COALESCE(SUM(t.input + t.output), 0)::bigint AS tokens,
                COUNT(*) FILTER (WHERE u.public = TRUE)::int AS "publicContributors",
                COUNT(*) FILTER (WHERE u.public = FALSE)::int AS "anonymousContributors",
                COALESCE(SUM(t.input), 0)::bigint AS input,
                COALESCE(SUM(t.output), 0)::bigint AS output
         FROM lb_day_total t JOIN lb_user u ON u.id = t.user_id WHERE t.day = $1 AND u.contribute = TRUE`,
        [today],
      ),
      this.pool.query(
        `WITH days AS (
           SELECT generate_series($1::date, $2::date, interval '1 day')::date AS day
         )
         SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
                COALESCE(SUM(t.input + t.output), 0)::bigint AS tokens
          FROM days d
          LEFT JOIN lb_day_total t ON t.day = d.day
          LEFT JOIN lb_user u ON u.id = t.user_id
          WHERE u.id IS NULL OR u.contribute = TRUE
         GROUP BY d.day ORDER BY d.day ASC`,
        [start7, today],
      ),
      this.pool.query(
        `WITH days AS (
           SELECT generate_series($1::date, $2::date, interval '1 day')::date AS day
         ),
         eligible AS (
           SELECT t.day, t.user_id, t.input + t.output AS tokens
           FROM lb_day_total t JOIN lb_user u ON u.id = t.user_id
           WHERE u.contribute = TRUE
         ),
         totals AS (
           SELECT d.day, COALESCE(SUM(e.tokens), 0)::bigint AS tokens
           FROM days d LEFT JOIN eligible e ON e.day = d.day
           GROUP BY d.day ORDER BY d.day
         )
         SELECT to_char(day, 'YYYY-MM-DD') AS day, tokens,
                (SELECT COUNT(DISTINCT user_id) FROM eligible WHERE day <= totals.day)::int AS contributors
         FROM totals`,
        [start30, today],
      ),
    ]);
    const t = todayStats.rows[0];
    const result = {
      generatedAt: new Date(now).toISOString(),
      today: {
        tokens: Number(t.tokens),
        publicContributors: t.publicContributors,
        anonymousContributors: t.anonymousContributors,
      },
      trend7d: trend7.rows.map((row) => ({ day: row.day, tokens: Number(row.tokens) })),
      growth30d: growth30.rows.map((row) => ({ day: row.day, contributors: row.contributors, tokens: Number(row.tokens) })),
      split: { input: Number(t.input), output: Number(t.output) },
    };
    this.setCached(key, result);
    return result;
  }

  async myRank(userId, period, now = Date.now()) {
    const { rows } = await this.pool.query('SELECT public FROM lb_user WHERE id = $1', [userId]);
    if (!rows[0] || !rows[0].public) return { public: false };
    const [start, end] = periodDays(period, now);
    const { rows: ranked } = await this.pool.query(
      `WITH totals AS (
         SELECT t.user_id, SUM(t.input + t.output)::bigint AS tokens
         FROM lb_day_total t JOIN lb_user u ON u.id = t.user_id
         WHERE t.day >= $1 AND t.day <= $2 AND u.contribute = TRUE AND u.public = TRUE
         GROUP BY t.user_id
       ),
       ranked AS (
         SELECT user_id, tokens,
                ROW_NUMBER() OVER (ORDER BY tokens DESC, user_id ASC) AS rank,
                COUNT(*) OVER () AS participants
         FROM totals
       )
       SELECT rank, participants, tokens FROM ranked WHERE user_id = $3`,
      [start, end, userId],
    );
    if (!ranked[0]) return { public: false };
    return {
      public: true,
      rank: Number(ranked[0].rank),
      tokens: Number(ranked[0].tokens),
      participants: Number(ranked[0].participants),
    };
  }
}

function formatUser(row) {
  return {
    contribute: row.contribute,
    public: row.public,
    nickname: row.nickname,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}
