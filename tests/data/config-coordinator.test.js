import { describe, it, expect } from 'vitest';
import { env as workerEnv, runInDurableObject } from 'cloudflare:test';
import { getConfig, setConfig, updateConfig } from '../../src/data/config.js';
import { generateJWT, verifyJWT } from '../../src/core/auth.js';
import { handleUpdateConfig } from '../../src/api/handlers/config.js';
import { handleImportBackup } from '../../src/api/handlers/backup.js';

async function createEnv() {
  const env = { ...workerEnv, COORDINATOR_KEY: crypto.randomUUID(), REQUIRE_COORDINATORS: 'true' };
  await env.SUBSCRIPTIONS_KV.put('config', JSON.stringify({
    ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'old-password', JWT_SECRET: 'old-secret',
    TIMEZONE: 'Asia/Shanghai', TG_CHAT_ID: 'original'
  }));
  return env;
}

function request(path, body) {
  return new Request('https://example.test' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
}

describe('SQLite-backed configuration coordinator', () => {
  it('persists a seeded snapshot and rejects stale commits', async () => {
    const env = await createEnv();
    const old = await getConfig(env);
    await setConfig(env, { ...old, TG_CHAT_ID: 'new-chat' });
    await expect(setConfig(env, { ...old, TG_CHAT_ID: 'stale-chat' })).rejects.toThrow(/conflict/i);
    const stub = env.CONFIG_COORDINATOR.get(env.CONFIG_COORDINATOR.idFromName(env.COORDINATOR_KEY));
    const stored = await runInDurableObject(stub, instance => instance.read());
    expect(stored.version).toBe(2);
    expect(stored.config.TG_CHAT_ID).toBe('new-chat');
    expect((await getConfig(env)).TG_CHAT_ID).toBe('new-chat');
  });

  it('recomputes concurrent updates on the latest snapshot without losing fields', async () => {
    const env = await createEnv();
    await getConfig(env);
    let release, ready;
    const gate = new Promise(resolve => { release = resolve; });
    const reading = new Promise(resolve => { ready = resolve; });
    let first = true;
    const slow = updateConfig(env, async current => {
      if (first) { first = false; ready(); await gate; }
      return { ...current, TG_CHAT_ID: 'slow-chat' };
    });
    await reading;
    await updateConfig(env, current => ({ ...current, NTFY_TOPIC: 'concurrent-topic' }));
    release();
    await slow;
    const final = await getConfig(env);
    expect(final.TG_CHAT_ID).toBe('slow-chat');
    expect(final.NTFY_TOPIC).toBe('concurrent-topic');
  });

  it('cannot reseed an initialized coordinator from stale KV credentials', async () => {
    const env = await createEnv();
    await updateConfig(env, current => ({ ...current, JWT_SECRET: 'rotated-secret' }));
    await env.SUBSCRIPTIONS_KV.put('config', JSON.stringify({ ADMIN_USERNAME: 'old', ADMIN_PASSWORD: 'old', JWT_SECRET: 'old' }));
    expect((await getConfig(env)).JWT_SECRET).toBe('rotated-secret');
  });

  it('does not roll back password rotation when a restore holds an older read response', async () => {
    const env = await createEnv();
    const before = await getConfig(env);
    const oldToken = await generateJWT('admin', before.JWT_SECRET);
    let release, ready;
    const gate = new Promise(resolve => { release = resolve; });
    const reading = new Promise(resolve => { ready = resolve; });
    let hold = true;
    const namespace = env.CONFIG_COORDINATOR;
    const restoringEnv = { ...env, CONFIG_COORDINATOR: {
      idFromName: name => namespace.idFromName(name),
      get: id => {
        const stub = namespace.get(id);
        return { fetch: async (input, init) => {
          const response = await stub.fetch(input, init);
          const path = new URL(typeof input === 'string' ? input : input.url).pathname;
          if (hold && path === '/read' && response.ok) { hold = false; ready(); await gate; }
          return response;
        } };
      }
    } };
    const restore = handleImportBackup(request('/api/restore', { backup: {
      subscriptions: [{ id: 'sub-1', name: 'Example', expiryDate: '2027-01-01T00:00:00.000Z' }],
      config: { ADMIN_USERNAME: 'backup-admin', ADMIN_PASSWORD: 'old-password', TIMEZONE: 'UTC' }
    }, includeSecrets: true }), restoringEnv);
    await reading;
    const changed = await handleUpdateConfig(request('/api/config', { ADMIN_PASSWORD: 'new-password' }), env);
    expect(changed.status).toBe(200);
    const afterChange = await getConfig(env);
    release();
    expect((await restore).status).toBe(200);
    const final = await getConfig(env);
    expect(final.ADMIN_PASSWORD).toBe(afterChange.ADMIN_PASSWORD);
    expect(final.JWT_SECRET).toBe(afterChange.JWT_SECRET);
    expect(final.ADMIN_USERNAME).toBe('admin');
    expect(final.TIMEZONE).toBe('UTC');
    expect(await verifyJWT(oldToken, final.JWT_SECRET)).toBeNull();
  });

  it('fails closed when production requires a coordinator but the binding is missing', async () => {
    await expect(getConfig({ SUBSCRIPTIONS_KV: workerEnv.SUBSCRIPTIONS_KV, REQUIRE_COORDINATORS: 'true' }))
      .rejects.toThrow('配置协调器未绑定');
  });
});
