import { it, expect } from 'vitest';
import { getConfig } from '../../src/data/config.js';

it('replaces a known placeholder JWT secret once and keeps the replacement stable', async () => {
  const values = new Map([['config', JSON.stringify({
    ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'test-password', JWT_SECRET: 'your-secret-key'
  })]]);
  const env = { SUBSCRIPTIONS_KV: {
    get: async key => values.get(key) ?? null,
    put: async (key, value) => { values.set(key, value); }
  } };
  const first = await getConfig(env);
  expect(first.JWT_SECRET).not.toBe('your-secret-key');
  expect(first.JWT_SECRET).toBeTruthy();
  expect((await getConfig(env)).JWT_SECRET).toBe(first.JWT_SECRET);
});
