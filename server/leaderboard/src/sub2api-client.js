import crypto from 'node:crypto';

async function sub2Request(baseUrl, adminToken, method, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  const data = await response.json();
  if (!response.ok || data.code !== 0) throw new Error(`sub2api ${path} failed: ${data.message || response.status}`);
  return data.data;
}

export async function adminLogin(baseUrl, email, password) {
  const response = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ email, password }),
    signal: AbortSignal.timeout(10000),
  });
  const data = await response.json();
  if (!response.ok || data.code !== 0) throw new Error('sub2api admin login failed');
  return data.data.access_token;
}

export async function getOrCreateKey(baseUrl, adminToken, name, groupId = 2) {
  const { items } = await sub2Request(baseUrl, adminToken, 'GET', '/api/v1/keys?page=1&page_size=100');
  const existing = items.find((item) => item.name === name && item.status === 'active');
  if (existing) return existing;
  return sub2Request(baseUrl, adminToken, 'POST', '/api/v1/keys', { name, group_id: groupId });
}

export function deriveSubject(pepper, githubId) {
  return crypto.createHmac('sha256', pepper).update(String(githubId)).digest('hex');
}

export function aesEncrypt(key, text) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString('base64url');
}

export function aesDecrypt(key, payload) {
  const raw = Buffer.from(payload, 'base64url');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const encrypted = raw.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}
