import crypto from 'node:crypto';
import pg from 'pg';
import { loadConfig } from '../src/config.js';
import { Store, sha256Hex } from '../src/store.js';
import { createHandler } from '../src/http.js';
import { validateContributions } from '../src/validate.js';

export async function call(handler, method, path, body, headers = {}, ip = '127.0.0.1') {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const chunks = [];
  const res = {
    status: 0, headers: {},
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(chunk) { if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); this.body = Buffer.concat(chunks).toString('utf8'); },
  };
  const req = {
    method, url: path,
    headers: payload ? { 'content-type': 'application/json', ...headers } : headers,
    socket: { remoteAddress: ip },
    async *[Symbol.asyncIterator]() { if (payload) yield payload; },
  };
  await handler(req, res);
  return { status: res.status, headers: res.headers, body: res.body, json: () => JSON.parse(res.body) };
}

export async function withTestStore(fn) {
  const config = loadConfig();
  const testUrl = config.testDatabaseUrl;
  const schema = `lb_test_${crypto.randomBytes(6).toString('hex')}`;
  const setup = new pg.Pool({ connectionString: testUrl });
  await setup.query(`CREATE SCHEMA ${schema}`);
  await setup.end();
  const options = { connectionString: testUrl, options: `-c search_path=${schema}` };
  const pool = new pg.Pool(options);
  const store = new Store({ ...config, rootDir: config.rootDir }, pool);
  try {
    await store.init();
    await fn(store, createHandler(store), pool);
  } finally {
    await pool.end();
    const cleanup = new pg.Pool({ connectionString: testUrl });
    await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await cleanup.end();
  }
}

export async function addUser(pool, subject, opts = {}) {
  const { rows: [user] } = await pool.query(
    'INSERT INTO lb_user (subject, contribute, public, nickname) VALUES ($1, $2, $3, $4) RETURNING *',
    [crypto.createHash('sha256').update(subject).digest('hex'), opts.contribute ?? true, opts.public ?? false, opts.nickname ?? null],
  );
  const token = crypto.randomBytes(32).toString('base64url');
  await pool.query('INSERT INTO lb_session (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval \'1 day\')', [sha256Hex(token), user.id]);
  return { user, token, auth: { authorization: `Bearer ${token}` } };
}

export async function upload(pool, userId, day, tokens, revision = 1) {
  const snapshot = validateContributions({
    schema: 2,
    snapshots: [{ day, revision, input: tokens, output: 0 }],
  })[0];
  const searchPath = (await pool.query('SHOW search_path')).rows[0].search_path;
  const store = new Store({ ...loadConfig(), testSchema: searchPath }, pool);
  await store.upload(userId, [snapshot]);
}
