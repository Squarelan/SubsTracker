// @ts-check
/**
 * 移动端首屏聚合接口测试：GET /api/mobile/bootstrap
 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import app from '../../src/app.js';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
}

async function seedData() {
  await env.SUBSCRIPTIONS_KV.put(
    'config',
    JSON.stringify({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'password',
      JWT_SECRET: 'bootstrap-secret-jwt',
      TG_BOT_TOKEN: 'secret-tg-token',
      TIMEZONE: 'Asia/Shanghai'
    })
  );
  await env.SUBSCRIPTIONS_KV.put('categories', JSON.stringify(['云服务', '流媒体']));
  await env.SUBSCRIPTIONS_KV.put('sub_index', JSON.stringify(['sub-1']));
  await env.SUBSCRIPTIONS_KV.put(
    'sub:sub-1',
    JSON.stringify({
      id: 'sub-1',
      name: 'iCloud+',
      expiryDate: '2027-01-15T00:00:00.000Z',
      periodValue: 1,
      periodUnit: 'month',
      amount: 21,
      currency: 'CNY',
      category: '云服务',
      isActive: true
    })
  );
}

beforeEach(clearKv);

describe('GET /api/mobile/bootstrap', () => {
  it('未登录返回 401', async () => {
    await seedData();
    const res = await app.request('/api/mobile/bootstrap', {}, env);
    expect(res.status).toBe(401);
  });

  it('Bearer 鉴权返回脱敏配置、分类、订阅与元信息', async () => {
    await seedData();
    const loginRes = await app.request(
      '/api/login',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Auth-Mode': 'bearer'
        },
        body: JSON.stringify({ username: 'admin', password: 'password' })
      },
      env
    );
    const { token } = await loginRes.json();

    const envWithMcp = { ...env, MCP_API_TOKEN: 'env-mcp-secret' };
    const res = await app.request(
      '/api/mobile/bootstrap',
      { headers: { Authorization: `Bearer ${token}` } },
      envWithMcp
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(typeof body.data.version).toBe('string');
    expect(Number.isNaN(Date.parse(body.data.serverTime))).toBe(false);
    expect(body.data.timezone).toBe('Asia/Shanghai');

    const cfg = body.data.config;
    expect(cfg.TG_BOT_TOKEN).toBe('');
    expect(cfg.TG_BOT_TOKEN_CONFIGURED).toBe(true);
    expect(cfg.JWT_SECRET).toBeUndefined();
    expect(cfg.ADMIN_PASSWORD).toBeUndefined();
    expect(cfg.MCP_ENV_TOKEN_CONFIGURED).toBe(true);

    expect(body.data.categories).toEqual(['云服务', '流媒体']);
    expect(Array.isArray(body.data.subscriptions)).toBe(true);
    expect(body.data.subscriptions).toHaveLength(1);
    expect(body.data.subscriptions[0].id).toBe('sub-1');
  });

  it('Cookie 鉴权也可正常获取首屏聚合数据', async () => {
    await seedData();
    const loginRes = await app.request(
      '/api/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'password' })
      },
      env
    );
    const cookie = loginRes.headers.get('Set-Cookie')?.split(';')[0] || '';

    const res = await app.request(
      '/api/mobile/bootstrap',
      { headers: { Cookie: cookie } },
      env
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.config.MCP_ENV_TOKEN_CONFIGURED).toBe(false);
  });
});
