// @ts-check
import { describe, it, expect, beforeEach, vi } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import app from '../../src/app.js';
import * as remindersRepo from '../../src/data/reminders.repo.js';
import { getAllSubscriptions } from '../../src/data/subscriptions.js';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
}

async function loginCookie(targetEnv = env) {
  await targetEnv.SUBSCRIPTIONS_KV.put(
    'config',
    JSON.stringify({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'password',
      JWT_SECRET: 'delete-cleanup-secret',
      TIMEZONE: 'Asia/Shanghai'
    })
  );
  const res = await app.request(
    '/api/login',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'password' })
    },
    targetEnv
  );
  return res.headers.get('Set-Cookie')?.split(';')[0] || '';
}

async function createSubWithIconAndRules(cookie, name = 'Delete Me') {
  const res = await app.request(
    '/api/subscriptions',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name,
        expiryDate: '2027-06-01',
        amount: 20,
        currency: 'CNY',
        reminderRules: [
          { type: 'before_expiry', unit: 'day', value: 3, isEnabled: true }
        ]
      })
    },
    env
  );
  expect(res.status).toBe(201);
  const data = await res.json();
  const sub = data.subscription;
  const iconRes = await app.request(
    `/api/subscriptions/${encodeURIComponent(sub.id)}/icon`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        expectedRevision: 0,
        mutationId: `del-${crypto.randomUUID()}`,
        icon: { v: 1, mode: 'symbol', value: 'cloud', color: 'blue' }
      })
    },
    env
  );
  expect(iconRes.status).toBe(200);
  return sub;
}

beforeEach(async () => {
  await clearKv();
});

describe('DELETE /api/subscriptions/:id cleanup and recovery', () => {
  it('deletes subscription, clears reminder rules, and rejects stale icon writes', async () => {
    const cookie = await loginCookie();
    const sub = await createSubWithIconAndRules(cookie);

    expect(await env.SUBSCRIPTIONS_KV.get(`reminder_rules:${sub.id}`)).toBeTruthy();

    const delRes = await app.request(
      `/api/subscriptions/${encodeURIComponent(sub.id)}`,
      { method: 'DELETE', headers: { Cookie: cookie } },
      env
    );
    expect(delRes.status).toBe(200);
    const delBody = await delRes.json();
    expect(delBody.success).toBe(true);

    expect(await env.SUBSCRIPTIONS_KV.get(`reminder_rules:${sub.id}`)).toBeNull();

    const staleIconRes = await app.request(
      `/api/subscriptions/${encodeURIComponent(sub.id)}/icon`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          expectedRevision: 1,
          mutationId: `stale-${crypto.randomUUID()}`,
          icon: { v: 1, mode: 'symbol', value: 'star', color: 'red' }
        })
      },
      env
    );
    expect([404, 409]).toContain(staleIconRes.status);
  });

  it('returns 400 when deleting a missing subscription and keeps other items intact', async () => {
    const cookie = await loginCookie();
    const existing = await createSubWithIconAndRules(cookie, 'Keep Me');

    const delRes = await app.request(
      '/api/subscriptions/non-existent-id',
      { method: 'DELETE', headers: { Cookie: cookie } },
      env
    );
    expect(delRes.status).toBe(400);
    const delBody = await delRes.json();
    expect(delBody.success).toBe(false);
    expect(delBody.message).toBe('订阅不存在');

    const remaining = await getAllSubscriptions(env);
    expect(remaining.map((s) => s.id)).toContain(existing.id);
  });

  it('survives reminder cleanup failure during delete and cleans orphan key on repair', async () => {
    const cookie = await loginCookie();
    const sub = await createSubWithIconAndRules(cookie, 'Orphan Rule Test');
    const ruleKey = `reminder_rules:${sub.id}`;
    expect(await env.SUBSCRIPTIONS_KV.get(ruleKey)).toBeTruthy();

    const origDelete = env.SUBSCRIPTIONS_KV.delete.bind(env.SUBSCRIPTIONS_KV);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const faultyKv = Object.create(env.SUBSCRIPTIONS_KV);
    faultyKv.get = env.SUBSCRIPTIONS_KV.get.bind(env.SUBSCRIPTIONS_KV);
    faultyKv.put = env.SUBSCRIPTIONS_KV.put.bind(env.SUBSCRIPTIONS_KV);
    faultyKv.list = env.SUBSCRIPTIONS_KV.list.bind(env.SUBSCRIPTIONS_KV);
    faultyKv.delete = async (key) => {
      if (key === ruleKey) {
        throw new Error('simulated reminder KV delete outage');
      }
      return origDelete(key);
    };
    const faultyEnv = { ...env, SUBSCRIPTIONS_KV: faultyKv };

    try {
      const delRes = await app.request(
        `/api/subscriptions/${encodeURIComponent(sub.id)}`,
        { method: 'DELETE', headers: { Cookie: cookie } },
        faultyEnv
      );
      expect(delRes.status).toBe(200);
      const delBody = await delRes.json();
      expect(delBody.success).toBe(true);
      expect(errorSpy).toHaveBeenCalled();

      // Deleted subscription must not reappear in list
      const all = await getAllSubscriptions(env);
      expect(all.some((s) => s.id === sub.id)).toBe(false);

      // Orphan rule key remains until explicit repair runs
      expect(await env.SUBSCRIPTIONS_KV.get(ruleKey)).toBeTruthy();
      await remindersRepo.clearForSubscription(env, sub.id);
      expect(await env.SUBSCRIPTIONS_KV.get(ruleKey)).toBeNull();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
