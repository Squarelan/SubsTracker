// @ts-check
/**
 * PUT 订阅时 body.reminderRules 应写入并同步 legacy
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import app from '../../src/app.js';
import * as remindersRepo from '../../src/data/reminders.repo.js';
import * as subRepo from '../../src/data/subscriptions.repo.js';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
}

async function loginCookie() {
  await env.SUBSCRIPTIONS_KV.put(
    'config',
    JSON.stringify({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'password',
      JWT_SECRET: 'k',
      TIMEZONE: 'UTC'
    })
  );
  const res = await app.request(
    '/api/login',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'password' })
    },
    env
  );
  return res.headers.get('Set-Cookie')?.split(';')[0] || '';
}

beforeEach(clearKv);

describe('PUT /api/subscriptions/:id + reminderRules', () => {
  it('更新时替换规则列表', async () => {
    const cookie = await loginCookie();
    const create = await app.request(
      '/api/subscriptions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'X', expiryDate: '2026-12-01' })
      },
      env
    );
    const { subscription } = await create.json();
    const id = subscription.id;

    const put = await app.request(
      '/api/subscriptions/' + id,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: 'X2',
          expiryDate: '2026-12-01',
          periodValue: 1,
          periodUnit: 'month',
          reminderRules: [
            { type: 'before_expiry', value: 30, unit: 'days', isEnabled: true },
            { type: 'on_expiry', value: 0, unit: 'days', isEnabled: true }
          ]
        })
      },
      env
    );
    expect((await put.json()).success).toBe(true);

    const rules = await remindersRepo.listForSubscription(env, id);
    expect(rules).toHaveLength(2);
    expect(rules.some((r) => r.value === 30)).toBe(true);

    const sub = await subRepo.getById(env, id);
    expect(sub.reminderValue).toBe(30);
    expect(sub.name).toBe('X2');
  });

  it('新建时显式传 reminderRules: [] 保持静音，不强行写入默认预设', async () => {
    const cookie = await loginCookie();
    const create = await app.request(
      '/api/subscriptions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'MutedNew', expiryDate: '2026-12-01', reminderRules: [] })
      },
      env
    );
    expect(create.status).toBe(201);
    const { subscription } = await create.json();
    const rules = await remindersRepo.listForSubscriptionRaw(env, subscription.id);
    expect(rules).toEqual([]);
  });

  it('非法 JSON → 400', async () => {
    const cookie = await loginCookie();
    const res = await app.request(
      '/api/subscriptions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: 'not-json'
      },
      env
    );
    expect(res.status).toBe(400);
  });

  it('GET 不存在 → 404', async () => {
    const cookie = await loginCookie();
    const res = await app.request(
      '/api/subscriptions/no-such',
      { headers: { Cookie: cookie } },
      env
    );
    expect(res.status).toBe(404);
  });

  it('POST /api/subscriptions/:id/test-notify 复用统一通知模板（含状态 emoji、TG 加粗与提醒策略）', async () => {
    const cookie = await loginCookie();
    const current = JSON.parse((await env.SUBSCRIPTIONS_KV.get('config')) || '{}');
    await env.SUBSCRIPTIONS_KV.put(
      'config',
      JSON.stringify({
        ...current,
        ENABLED_NOTIFIERS: ['telegram'],
        TG_BOT_TOKEN: 'BOT',
        TG_CHAT_ID: 'CHAT'
      })
    );
    await subRepo.save(env, {
      id: 'sub-test-notify',
      name: 'Talkatone号码保号',
      customType: '号码',
      category: '社交',
      periodValue: 1,
      periodUnit: 'month',
      expiryDate: new Date(Date.now() + 2 * 86400 * 1000).toISOString(),
      isActive: true,
      autoRenew: true
    });
    await remindersRepo.replaceForSubscription(env, 'sub-test-notify', [
      remindersRepo.normalizeRule({ type: 'before_expiry', value: 7, unit: 'days', matchMode: 'range' })
    ]);

    const captured = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      captured.push(JSON.parse(String(init?.body || '{}')));
      return new Response(JSON.stringify({ ok: true, result: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    });

    try {
      const res = await app.request(
        '/api/subscriptions/sub-test-notify/test-notify',
        { method: 'POST', headers: { Cookie: cookie } },
        env
      );
      expect(res.status).toBe(200);
      expect(captured).toHaveLength(1);
      expect(captured[0].parse_mode).toBe('MarkdownV2');
      expect(captured[0].text).toContain('📅 *Talkatone号码保号*');
      expect(captured[0].text).not.toContain('\\*\\*');
      expect(captured[0].text).toContain('提醒策略: 提前 7 天');
      expect(captured[0].text).toContain('到期状态:');
    } finally {
      vi.restoreAllMocks();
    }
  });
});
