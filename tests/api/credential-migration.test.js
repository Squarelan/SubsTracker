import { describe, it, expect, vi, afterEach } from 'vitest';
import { handleLogin } from '../../src/api/handlers/auth.js';
import { handleUpdateConfig } from '../../src/api/handlers/config.js';
import { handleImportBackup } from '../../src/api/handlers/backup.js';
import { getConfig } from '../../src/data/config.js';

function createEnv() {
  const values = new Map([['config', JSON.stringify({
    ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'old-password', JWT_SECRET: 'old-secret',
    TIMEZONE: 'Asia/Shanghai'
  })]]);
  return { SUBSCRIPTIONS_KV: {
    get: async key => values.get(key) ?? null,
    put: async (key, value) => { values.set(key, value); },
    delete: async key => { values.delete(key); },
    list: async ({ prefix = '' } = {}) => ({ keys: [...values.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true })
  } };
}

function jsonRequest(path, body) {
  return new Request('https://example.test' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
}

afterEach(() => vi.restoreAllMocks());

describe('credential updates and migration', () => {
  it('does not issue a login cookie after the password changes during hashing', async () => {
    const env = createEnv();
    let release, started;
    const blocked = new Promise(resolve => { release = resolve; });
    const hashing = new Promise(resolve => { started = resolve; });
    const original = crypto.subtle.deriveBits.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'deriveBits').mockImplementationOnce(async (...args) => {
      started();
      await blocked;
      return original(...args);
    });
    const login = handleLogin(jsonRequest('/api/login', { username: 'admin', password: 'old-password' }), env);
    await hashing;
    const changed = await handleUpdateConfig(jsonRequest('/api/config', { ADMIN_PASSWORD: 'new-password' }), env);
    expect(changed.status).toBe(200);
    const afterChange = await getConfig(env);
    release();
    const response = await login;
    expect(response.headers.get('Set-Cookie')).toBeNull();
    expect((await response.json()).success).toBe(false);
    const final = await getConfig(env);
    expect(final.ADMIN_PASSWORD).toBe(afterChange.ADMIN_PASSWORD);
    expect(final.JWT_SECRET).toBe(afterChange.JWT_SECRET);
  });

  it('restores business settings without replacing the current administrator identity', async () => {
    const env = createEnv();
    const before = await getConfig(env);
    const response = await handleImportBackup(jsonRequest('/api/restore', { backup: {
      subscriptions: [{ id: 'sub-1', name: 'Example', expiryDate: '2027-01-01T00:00:00.000Z' }],
      config: { ADMIN_USERNAME: 'backup-admin', ADMIN_PASSWORD: 'backup-password', JWT_SECRET: 'backup-secret', TIMEZONE: 'UTC' }
    }, includeSecrets: true }), env);
    expect(response.status).toBe(200);
    const restored = await getConfig(env);
    expect(restored.TIMEZONE).toBe('UTC');
    expect(restored.ADMIN_USERNAME).toBe(before.ADMIN_USERNAME);
    expect(restored.ADMIN_PASSWORD).toBe(before.ADMIN_PASSWORD);
    expect(restored.JWT_SECRET).toBe(before.JWT_SECRET);
  });
});
