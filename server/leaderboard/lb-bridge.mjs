import crypto from 'node:crypto';
import fs from 'node:fs';

const DEFAULT_SUB2API = 'http://127.0.0.1:18088';
const DEFAULT_LB = 'http://127.0.0.1:4320';

function loadEnvFile(file) {
  const out = {};
  if (!file || !fs.existsSync(file)) return out;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq > 0) out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

export function createLbBridge(env) {
  const fileEnv = loadEnvFile('/opt/ofm-leaderboard/.env');
  const sub2Base = env.SUB2API_ADMIN_URL || fileEnv.SUB2API_ADMIN_URL || DEFAULT_SUB2API;
  const lbBase = env.LEADERBOARD_URL || DEFAULT_LB;
  const internalToken = env.LB_INTERNAL_TOKEN || fileEnv.INTERNAL_TOKEN || '';
  const pepper = env.LB_IDENTITY_PEPPER || fileEnv.IDENTITY_PEPPER || '';
  const adminEmail = env.SUB2API_ADMIN_EMAIL || 'admin@ofm.example.com';
  const adminPassword = env.SUB2API_ADMIN_PASSWORD || loadEnvFile('/opt/ofm-sub2api/secrets.env').ADMIN_PASSWORD || '';
  const keyFile = env.LB_KEY_STORE || '/opt/ofm-eac-rebuild/data/lb-keys.enc';
  const aesKey = crypto.createHash('sha256').update(pepper + '/lb-key-store').digest();
  const consentCache = new Map();
  let adminToken = null;
  let adminTokenAt = 0;
  let keys = {};

  function loadKeys() {
    let raw;
    try {
      raw = fs.readFileSync(keyFile, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') console.error(JSON.stringify({ lane: 'eac-lb', fault: `key-store read failed: ${String(error?.message ?? error).slice(0, 120)}` }));
      return {};
    }
    try {
      const buf = Buffer.from(raw.trim(), 'base64url');
      if (buf.length < 29) throw new Error('ciphertext too short');
      const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, buf.subarray(0, 12));
      decipher.setAuthTag(buf.subarray(12, 28));
      const plaintext = Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
      const parsed = JSON.parse(plaintext);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      return parsed;
    } catch {
      // Legacy plaintext JSON files written before encryption was enabled; the
      // next saveKeys() rewrites them in the encrypted format.
      try {
        if (!raw.trim().startsWith('{')) throw new Error('not a legacy plaintext JSON object');
        const parsed = JSON.parse(raw);
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch {
        console.error(JSON.stringify({ lane: 'eac-lb', fault: 'key-store decrypt/parse failed; starting with empty cache' }));
        return {};
      }
    }
  }
  keys = loadKeys();

  function saveKeys() {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(keys), 'utf8'), cipher.final()]);
    const output = Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
    const tempFile = `${keyFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const fd = fs.openSync(tempFile, 'w', 0o600);
    try {
      fs.writeFileSync(fd, output);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tempFile, keyFile);
  }

  async function sub2Fetch(method, path, body) {
    if (!adminToken || Date.now() - adminTokenAt > 20 * 60000) {
      let res;
      try {
        res = await fetch(`${sub2Base}/api/v1/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ email: adminEmail, password: adminPassword }),
          signal: AbortSignal.timeout(10000),
        });
      } catch (error) {
        throw new Error('sub2api admin login failed');
      }
      const data = await res.json();
      if (!res.ok || data.code !== 0) throw new Error('sub2api admin login failed');
      adminToken = data.data.access_token;
      adminTokenAt = Date.now();
    }
    const res = await fetch(`${sub2Base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json();
    if (!res.ok || data.code !== 0) throw new Error(`sub2api ${path}: ${data.message || res.status}`);
    return data.data;
  }

  async function consent(subject) {
    const hit = consentCache.get(subject);
    if (hit && Date.now() - hit.at < 30000) return hit.value;
    try {
      const res = await fetch(`${lbBase}/internal/consent?subject=${subject}`, {
        headers: { 'X-Internal-Token': internalToken },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return { contribute: false };
      const value = await res.json();
      consentCache.set(subject, { at: Date.now(), value });
      return value;
    } catch (error) {
      console.error(JSON.stringify({ lane: 'eac-lb', fault: String(error?.message ?? error).slice(0, 120) }));
      return { contribute: false };
    }
  }

  async function resolve(githubId) {
    if (!pepper || !internalToken || !githubId) return null;
    const subject = crypto.createHmac('sha256', pepper).update(String(githubId)).digest('hex');
    const status = await consent(subject);
    if (status.contribute !== true) return null;
    let entry = keys[subject];
    if (entry && entry.keyId) {
      try {
        const res = await fetch(`${lbBase}/internal/key-binding`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Internal-Token': internalToken },
          body: JSON.stringify({ subject, sub2apiKeyId: entry.keyId }),
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) throw new Error(`binding status ${res.status}`);
      } catch (error) {
        console.error(JSON.stringify({ lane: 'eac-lb', fault: String(error?.message ?? error).slice(0, 120) }));
      }
      return { key: entry.key, keyId: entry.keyId, subject };
    }
    const name = `ofm-lb-${subject.slice(0, 12)}`;
    const { items } = await sub2Fetch('GET', '/api/v1/keys?page=1&page_size=100');
    const found = items.find((item) => item.name === name && item.status === 'active');
    const created = found || await sub2Fetch('POST', '/api/v1/keys', { name, group_id: 2 });
    entry = { key: created.key, keyId: created.id };
    keys[subject] = entry;
    try { saveKeys(); } catch (error) {
      console.error(JSON.stringify({ lane: 'eac-lb', fault: String(error?.message ?? error).slice(0, 120) }));
    }
    try {
      const res = await fetch(`${lbBase}/internal/key-binding`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Internal-Token': internalToken },
        body: JSON.stringify({ subject, sub2apiKeyId: created.id }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`binding status ${res.status}`);
    } catch (error) {
      console.error(JSON.stringify({ lane: 'eac-lb', fault: String(error?.message ?? error).slice(0, 120) }));
    }
    return { key: created.key, keyId: created.id, subject };
  }

  return { resolve, deriveSubject: (githubId) => crypto.createHmac('sha256', pepper).update(String(githubId)).digest('hex') };
}
