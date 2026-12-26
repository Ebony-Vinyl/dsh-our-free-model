import fs from 'node:fs';
import path from 'node:path';

export const SERVICE_NAME = 'ofm-leaderboard';
export const SERVICE_VERSION = '1';
export const SCHEMA_VERSION = 3;
export const DAY_MS = 86400000;
export const SHANGHAI_OFFSET_MS = 8 * 3600000;

function parseEnvFile(file) {
  if (!file || !fs.existsSync(file)) return {};
  const out = {};
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[line.slice(0, eq).trim()] = value;
  }
  return out;
}

export function loadConfig(env = process.env) {
  const fileEnv = parseEnvFile(env.ENV_FILE);
  const merged = { ...fileEnv, ...env };
  for (const key of Object.keys(fileEnv)) {
    if (env[key] === undefined && process.env[key] === undefined) process.env[key] = fileEnv[key];
  }
  const required = ['DATABASE_URL', 'IDENTITY_PEPPER', 'GITHUB_CLIENT_ID', 'PUBLIC_ORIGIN'];
  for (const key of required) {
    if (!merged[key]) throw new Error(`missing required config: ${key}`);
  }
  if (Buffer.from(String(merged.IDENTITY_PEPPER), 'utf8').length < 32) {
    throw new Error('IDENTITY_PEPPER must be at least 32 bytes');
  }
  return {
    databaseUrl: merged.DATABASE_URL,
    testDatabaseUrl: merged.TEST_DATABASE_URL || null,
    readerDatabaseUrl: merged.READER_URL || null,
    internalToken: merged.INTERNAL_TOKEN || null,
    sub2apiAdminUrl: merged.SUB2API_ADMIN_URL || 'http://127.0.0.1:18088',
    sub2apiDatabaseUrl: merged.SUB2API_DB_URL || null,
    syncIntervalMs: Number(merged.SYNC_INTERVAL_MS || 60000),
    pepper: String(merged.IDENTITY_PEPPER),
    githubClientId: String(merged.GITHUB_CLIENT_ID),
    publicOrigin: String(merged.PUBLIC_ORIGIN).replace(/\/+$/, ''),
    trustedProxies: String(merged.TRUSTED_PROXIES || '').split(',').map((item) => item.trim()).filter(Boolean),
    host: merged.HOST || '127.0.0.1',
    port: Number(merged.PORT || 4320),
    envFile: env.ENV_FILE || null,
    rootDir: path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'),
  };
}

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function bad(message, code = 'INVALID') {
  return new ApiError(400, code, message);
}

export function unauthorized(message = 'unauthorized') {
  return new ApiError(401, 'UNAUTHORIZED', message);
}

export function forbidden(message = 'forbidden') {
  return new ApiError(403, 'FORBIDDEN', message);
}

export function conflict(message = 'conflict') {
  return new ApiError(409, 'CONFLICT', message);
}

export function rateLimited(message = 'rate limited') {
  return new ApiError(429, 'RATE_LIMITED', message);
}

export function unavailable(message = 'service unavailable') {
  return new ApiError(503, 'UNAVAILABLE', message);
}
