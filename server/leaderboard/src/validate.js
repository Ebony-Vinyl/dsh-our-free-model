import crypto from 'node:crypto';
import { bad } from './config.js';
import { validateDay } from './time.js';

export const MAX_BODY_BYTES = 256 * 1024;
const RESERVED_NICKNAMES = new Set(['admin', 'administrator', 'moderator', 'official', 'system', 'support', 'ofm', 'root', 'staff']);
const FORBIDDEN_SNAPSHOT_KEYS = new Set(['models', 'provider', 'channel', 'calls', 'failed', 'unknownCalls']);

export function safeInteger(value, name, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw bad(`invalid ${name}`);
  }
  return value;
}

export function positiveSafeInteger(value, name) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw bad(`invalid ${name}`);
  }
  return value;
}

export function nicknameField(value) {
  if (typeof value !== 'string') throw bad('invalid nickname');
  const points = [...value];
  if (points.length < 2 || points.length > 24) throw bad('invalid nickname length');
  if (/[\u0000-\u001f\u007f-\u009f]/.test(value)) throw bad('invalid nickname control character');
  if (value.startsWith(' ') || value.endsWith(' ')) throw bad('invalid nickname whitespace');
  if (value.includes('@') || value.includes('://') || value.includes('www.')) throw bad('invalid nickname');
  if (RESERVED_NICKNAMES.has(value.toLowerCase())) throw bad('reserved nickname');
  return value;
}

export function hashPayload(snapshot) {
  return crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

export function validateContributions(body, now = Date.now()) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('invalid body');
  if (body.schema !== 2) throw bad('unsupported schema');
  if (!Array.isArray(body.snapshots) || body.snapshots.length < 1 || body.snapshots.length > 31) {
    throw bad('snapshots must contain 1 to 31 entries');
  }
  const seenDays = new Set();
  let totalTokens = 0;
  const snapshots = body.snapshots.map((snap) => {
    if (!snap || typeof snap !== 'object' || Array.isArray(snap)) throw bad('invalid snapshot');
    for (const key of Object.keys(snap)) {
      if (FORBIDDEN_SNAPSHOT_KEYS.has(key)) throw bad(`forbidden field: ${key}`);
    }
    const allowed = new Set(['day', 'revision', 'input', 'output']);
    for (const key of Object.keys(snap)) {
      if (!allowed.has(key)) throw bad(`unknown field: ${key}`);
    }
    validateDay(snap.day, now);
    if (seenDays.has(snap.day)) throw bad('duplicate day in batch');
    seenDays.add(snap.day);
    const revision = positiveSafeInteger(snap.revision, 'revision');
    const input = safeInteger(snap.input, 'input', 2e9);
    const output = safeInteger(snap.output, 'output', 2e9);
    totalTokens += input + output;
    if (totalTokens > 4e9) throw bad('batch token ceiling exceeded');
    return { day: snap.day, revision, input, output, contentHash: hashPayload({ day: snap.day, revision, input, output }) };
  });
  return snapshots;
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function periodParam(value, allowed, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string' || !allowed.includes(value)) throw bad('invalid period or kind');
  return value;
}

export function limitParam(value) {
  if (value === undefined || value === null || value === '') return 100;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw bad('invalid limit');
  return Math.min(100, Math.max(1, Math.floor(parsed)));
}
