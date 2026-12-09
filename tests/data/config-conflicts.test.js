import { describe, it, expect } from 'vitest';
import { getConfig, setConfig } from '../../src/data/config.js';
import { generateJWT, verifyJWT } from '../../src/core/auth.js';
import { handleUpdateConfig } from '../../src/api/handlers/config.js';

function createEnv() {
  const values = new Map([['config', JSON.stringify({
    ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'old-password', JWT_SECRET: 'old-secret',
    TIMEZONE: 'Asia/Shanghai', TG_CHAT_ID: 'original-chat'
  })]]);
  return { SUBSCRIPTIONS_KV: {
    get: async key => values.get(key) ?? null,
    put: async (key, value) => { values.set(key, value); },
    delete: async key => { values.delete(key); }
  } };
}

describe('configuration snapshot writes', () => {
  it('rejects a stale write rather than undoing password and JWT rotation', async () => {
    const env = createEnv();
    const stale = await getConfig(env);
    const oldToken = await generateJWT('admin', stale.JWT_SECRET);
    const response = await handleUpdateConfig(new Request('https://example.test/api/config', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ADMIN_PASSWORD: 'new-password' })
    }), env);
    expect(response.status).toBe(200);
    const changed = await getConfig(env);
    expect(changed.ADMIN_PASSWORD).toMatch(/^pbkdf2\$/);
    expect(changed.JWT_SECRET).not.toBe(stale.JWT_SECRET);
    await expect(setConfig(env, { ...stale, TG_CHAT_ID: 'restored-chat' })).rejects.toThrow(/conflict/i);
    const final = await getConfig(env);
    expect(final.ADMIN_PASSWORD).toBe(changed.ADMIN_PASSWORD);
    expect(final.JWT_SECRET).toBe(changed.JWT_SECRET);
    expect(await verifyJWT(oldToken, final.JWT_SECRET)).toBeNull();
  });

  it('allows a current snapshot to be committed', async () => {
    const env = createEnv();
    const current = await getConfig(env);
    await setConfig(env, { ...current, TG_CHAT_ID: 'changed-chat' });
    expect((await getConfig(env)).TG_CHAT_ID).toBe('changed-chat');
  });
});
