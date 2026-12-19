// @ts-check
/**
 * 备份 / 恢复 API 测试
 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';

import app from '../../src/app.js';
import * as subRepo from '../../src/data/subscriptions.repo.js';
import * as remindersRepo from '../../src/data/reminders.repo.js';
import { getConfig } from '../../src/data/config.js';
import { putKVJson } from '../../src/data/kv.js';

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
      JWT_SECRET: 'test-jwt-secret',
      TG_BOT_TOKEN: 'secret-token-value',
      TG_CHAT_ID: '12345',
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
    env
  );
  return res.headers.get('Set-Cookie')?.split(';')[0] || '';
}

beforeEach(clearKv);

describe('GET /api/backup', () => {
  it('未授权 → 401', async () => {
    const res = await app.request('/api/backup', {}, env);
    expect(res.status).toBe(401);
  });

  it('默认导出不含密钥，含订阅与规则', async () => {
    const cookie = await loginCookie();
    await subRepo.save(env, {
      id: 's1',
      name: 'Netflix',
      expiryDate: '2026-08-01T00:00:00.000Z',
      isActive: true,
      reminderValue: 7,
      reminderUnit: 'day'
    });
    await remindersRepo.replaceForSubscription(env, 's1', [
      remindersRepo.normalizeRule({ type: 'before_expiry', value: 30, unit: 'days' })
    ]);
    await putKVJson(env, 'categories', ['视频']);

    const res = await app.request('/api/backup', { headers: { Cookie: cookie } }, env);
    expect(res.status).toBe(200);
    const backup = await res.json();
    expect(backup.format).toBe('substracker-backup');
    expect(backup.includeSecrets).toBe(false);
    expect(backup.config.TG_BOT_TOKEN).toBe('');
    expect(backup.config.JWT_SECRET).toBeUndefined();
    expect(backup.config.ADMIN_PASSWORD).toBeUndefined();
    expect(backup.config.TG_CHAT_ID).toBe('12345');
    expect(backup.subscriptions).toHaveLength(1);
    expect(backup.subscriptions[0].name).toBe('Netflix');
    expect(backup.reminderRules.s1[0].value).toBe(30);
    expect(backup.categories).toContain('视频');
  });

  it('includeSecrets=1 时导出渠道 Token 但绝不导出 ADMIN_PASSWORD 与 JWT_SECRET', async () => {
    const cookie = await loginCookie();
    const res = await app.request('/api/backup?includeSecrets=1', { headers: { Cookie: cookie } }, env);
    expect(res.status).toBe(200);
    const backup = await res.json();
    expect(backup.includeSecrets).toBe(true);
    expect(backup.config.TG_BOT_TOKEN).toBe('secret-token-value');
    expect(backup.config.JWT_SECRET).toBeUndefined();
    expect(backup.config.ADMIN_PASSWORD).toBeUndefined();
  });
});

describe('POST /api/restore', () => {
  it('合并导入订阅与规则', async () => {
    const cookie = await loginCookie();
    await subRepo.save(env, {
      id: 'keep-me',
      name: 'Keep',
      expiryDate: '2026-09-01T00:00:00.000Z',
      isActive: true
    });

    const backup = {
      format: 'substracker-backup',
      version: 1,
      config: { TIMEZONE: 'Asia/Tokyo', TG_CHAT_ID: '999' },
      categories: ['工具'],
      subscriptions: [
        {
          id: 'new-1',
          name: 'Imported',
          expiryDate: '2026-10-01T00:00:00.000Z',
          isActive: true
        }
      ],
      reminderRules: {
        'new-1': [{ type: 'before_expiry', value: 5, unit: 'days', isEnabled: true }]
      }
    };

    const res = await app.request(
      '/api/restore',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ backup, mode: 'merge', includeSecrets: false })
      },
      env
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);

    const all = await subRepo.listAll(env);
    expect(all.map((s) => s.id).sort()).toEqual(['keep-me', 'new-1']);
    const rules = await remindersRepo.listForSubscription(env, 'new-1');
    expect(rules[0].value).toBe(5);

    const cfg = await getConfig(env);
    expect(cfg.TIMEZONE).toBe('Asia/Tokyo');
    expect(cfg.TG_CHAT_ID).toBe('999');
    // 未请求 includeSecrets 时不应清空已有 token
    expect(cfg.TG_BOT_TOKEN).toBe('secret-token-value');
    expect(cfg.JWT_SECRET).toBe('test-jwt-secret');
  });

  it('覆盖模式删除旧订阅', async () => {
    const cookie = await loginCookie();
    await subRepo.save(env, {
      id: 'old',
      name: 'Old',
      expiryDate: '2026-01-01T00:00:00.000Z',
      isActive: true
    });
    await remindersRepo.replaceForSubscription(env, 'old', [
      remindersRepo.normalizeRule({ type: 'on_expiry', value: 0, unit: 'days' })
    ]);

    const backup = {
      format: 'substracker-backup',
      version: 1,
      subscriptions: [
        { id: 'only', name: 'Only', expiryDate: '2026-12-01T00:00:00.000Z', isActive: true }
      ],
      reminderRules: {}
    };

    const res = await app.request(
      '/api/restore',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ backup, mode: 'replace' })
      },
      env
    );
    expect(res.status).toBe(200);
    const all = await subRepo.listAll(env);
    expect(all).toHaveLength(1);
    expect(all[0].id).toBe('only');
    const oldRules = await remindersRepo.listForSubscription(env, 'old');
    expect(oldRules).toHaveLength(0);
  });

  it('非法备份 → 400（格式错 / 含斜杠 ID / 重复 ID）', async () => {
    const cookie = await loginCookie();
    const res = await app.request(
      '/api/restore',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ backup: { format: 'other', subscriptions: [] } })
      },
      env
    );
    expect(res.status).toBe(400);

    const slashRes = await app.request(
      '/api/restore',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          backup: {
            format: 'substracker-backup',
            version: 1,
            subscriptions: [{ id: 'bad/id', name: 'X', expiryDate: '2026-12-01T00:00:00.000Z' }]
          }
        })
      },
      env
    );
    expect(slashRes.status).toBe(400);

    const invalidPatches = [
      { config: [] },
      { reminderRules: [] },
      { reminderRules: { ok1: 'not-array' } },
      { categories: 'not-array' },
      { categories: [123] },
      { subscriptions: [{ id: 'a'.repeat(451), name: 'Long', expiryDate: '2026-12-01T00:00:00.000Z' }] }
    ];
    for (const patch of invalidPatches) {
      const r = await app.request(
        '/api/restore',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({
            backup: {
              format: 'substracker-backup',
              version: 1,
              subscriptions: [{ id: 'ok1', name: 'OK', expiryDate: '2026-12-01T00:00:00.000Z' }],
              ...patch
            }
          })
        },
        env
      );
      expect(r.status).toBe(400);
    }
  });

  it('导出与恢复保留显式静音的空提醒规则数组 []，不回退默认提醒', async () => {
    const cookie = await loginCookie();
    await subRepo.save(env, {
      id: 'muted-1',
      name: 'Muted Sub',
      expiryDate: '2026-12-01T00:00:00.000Z',
      isActive: true,
      reminderUnit: 'day',
      reminderValue: 7
    });
    await remindersRepo.replaceForSubscription(env, 'muted-1', []);

    const exportRes = await app.request('/api/backup', { headers: { Cookie: cookie } }, env);
    expect(exportRes.status).toBe(200);
    const exported = await exportRes.json();
    expect(exported.reminderRules['muted-1']).toEqual([]);

    const restoreRes = await app.request(
      '/api/restore',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ backup: exported, mode: 'replace' })
      },
      env
    );
    expect(restoreRes.status).toBe(200);
    expect(await remindersRepo.listForSubscriptionRaw(env, 'muted-1')).toEqual([]);
  });

  it('sub_index 损坏时 fail-closed 报错，不伪装为空库', async () => {
    const cookie = await loginCookie();
    await env.SUBSCRIPTIONS_KV.put('sub_index', '{bad-json');

    await expect(subRepo.listIds(env)).rejects.toThrow('订阅索引');
    const subsRes = await app.request('/api/subscriptions', { headers: { Cookie: cookie } }, env);
    expect(subsRes.status).toBe(500);
    const exportRes = await app.request('/api/backup', { headers: { Cookie: cookie } }, env);
    expect(exportRes.status).toBe(500);
  });

  it('大批量订阅导出使用批量 KV 读取，避免 N+1 子请求', async () => {
    const map = new Map();
    const ids = Array.from({ length: 120 }, (_, i) => `sub-${i}`);
    map.set('sub_index', JSON.stringify(ids));
    for (const id of ids) {
      map.set(`sub:${id}`, JSON.stringify({ id, name: id, expiryDate: '2027-01-01T00:00:00.000Z', isActive: true }));
      map.set(`reminder_rules:${id}`, JSON.stringify([{ type: 'before_expiry', value: 3, unit: 'days' }]));
    }
    let getCalls = 0;
    const mockEnv = {
      SUBSCRIPTIONS_KV: {
        async get(k) {
          getCalls++;
          if (Array.isArray(k)) return new Map(k.map((x) => [x, map.get(x) ?? null]));
          return map.get(k) ?? null;
        }
      }
    };
    const subs = await subRepo.listAll(mockEnv);
    const rules = await remindersRepo.listManyForSubscriptionsRaw(mockEnv, ids);
    expect(subs).toHaveLength(120);
    expect(rules.size).toBe(120);
    // 1 次 sub_index + 2 批 sub:* + 2 批 reminder_rules:* = 5 次 KV get
    expect(getCalls).toBe(5);
  });
});
