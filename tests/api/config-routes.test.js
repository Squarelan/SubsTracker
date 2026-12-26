// @ts-check
/**
 * 配置读写与敏感字段脱敏
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import app from '../../src/app.js';
import { getConfig } from '../../src/data/config.js';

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
      JWT_SECRET: 'secret-jwt',
      TG_BOT_TOKEN: 'bot-secret',
      TG_CHAT_ID: '111',
      WPUSH_APIKEY: 'wpush-secret',
      WPUSH_CHANNEL: 'feishu',
      WPUSH_TOPIC_CODE: 'topic-1',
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
afterEach(() => vi.restoreAllMocks());

describe('GET /api/config', () => {
  it('未登录 401', async () => {
    const res = await app.request('/api/config', {}, env);
    expect(res.status).toBe(401);
  });

  it('敏感字段脱敏 + CONFIGURED 标记', async () => {
    const cookie = await loginCookie();
    const res = await app.request('/api/config', { headers: { Cookie: cookie } }, env);
    expect(res.status).toBe(200);
    const cfg = await res.json();
    expect(cfg.TG_BOT_TOKEN).toBe('');
    expect(cfg.TG_BOT_TOKEN_CONFIGURED).toBe(true);
    expect(cfg.JWT_SECRET).toBeUndefined();
    expect(cfg.ADMIN_PASSWORD).toBeUndefined();
    expect(cfg.TG_CHAT_ID).toBe('111');
    expect(cfg.WPUSH_APIKEY).toBe('');
    expect(cfg.WPUSH_APIKEY_CONFIGURED).toBe(true);
  });
});

describe('POST /api/config', () => {
  it('空字符串不误清空已有 Token', async () => {
    const cookie = await loginCookie();
    const res = await app.request(
      '/api/config',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          TG_BOT_TOKEN: '',
          TG_CHAT_ID: '222',
          TIMEZONE: 'UTC',
          ENABLED_NOTIFIERS: ['telegram']
        })
      },
      env
    );
    expect(res.status).toBe(200);
    const stored = await getConfig(env);
    expect(stored.TG_BOT_TOKEN).toBe('bot-secret');
    expect(stored.TG_CHAT_ID).toBe('222');
    expect(stored.TIMEZONE).toBe('UTC');
  });

  it('CLEAR_SECRET_FIELDS 可显式清空', async () => {
    const cookie = await loginCookie();
    await app.request(
      '/api/config',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          CLEAR_SECRET_FIELDS: ['TG_BOT_TOKEN'],
          TG_CHAT_ID: '111'
        })
      },
      env
    );
    const stored = await getConfig(env);
    expect(stored.TG_BOT_TOKEN).toBe('');
  });

  it('无效时区返回 400；空 PAYMENT_HISTORY_LIMIT 不误重置为 10；非法通知小时被过滤', async () => {
    const cookie = await loginCookie();
    const badTz = await app.request('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ TIMEZONE: 'Mars/Olympus' })
    }, env);
    expect(badTz.status).toBe(400);

    const okRes = await app.request('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        PAYMENT_HISTORY_LIMIT: '',
        NOTIFICATION_HOURS: ['08', 'abc', '8', '99']
      })
    }, env);
    expect(okRes.status).toBe(200);
    const stored = await getConfig(env);
    expect(stored.PAYMENT_HISTORY_LIMIT).toBe(100);
    expect(stored.NOTIFICATION_HOURS).toEqual(['08', '23']);
  });

  it('修改密码轮换 JWT_SECRET 并签发新 Cookie，旧 Cookie 立即失效', async () => {
    const oldCookie = await loginCookie();
    const res = await app.request('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: oldCookie },
      body: JSON.stringify({ ADMIN_PASSWORD: 'new-strong-password' })
    }, env);
    expect(res.status).toBe(200);
    const newCookie = res.headers.get('Set-Cookie')?.split(';')[0] || '';
    expect(newCookie).toMatch(/^token=/);
    expect(newCookie).not.toBe(oldCookie);

    const oldCheck = await app.request('/api/config', { headers: { Cookie: oldCookie } }, env);
    expect(oldCheck.status).toBe(401);

    const newCheck = await app.request('/api/config', { headers: { Cookie: newCookie } }, env);
    expect(newCheck.status).toBe(200);
    const cfg = await newCheck.json();
    expect(cfg.IS_DEFAULT_PASSWORD).toBe(false);
  });

  it('支持保存/读取/清理自定义提醒规则模版，且保存其他配置不覆盖已有模版', async () => {
    const cookie = await loginCookie();

    const saveRes = await app.request(
      '/api/config',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          REMINDER_RULE_TEMPLATES: [
            {
              id: 'tpl-phone',
              name: '保号卡每天催',
              rules: [
                { type: 'before_expiry', value: 7, unit: 'days', matchMode: 'range', isEnabled: true },
                { type: 'on_expiry', value: 0, unit: 'days', isEnabled: true }
              ]
            },
            // 空名称/无规则非法项应被过滤
            { id: 'bad', name: '   ', rules: [{ type: 'on_expiry' }] }
          ]
        })
      },
      env
    );
    expect(saveRes.status).toBe(200);
    expect((await saveRes.json()).success).toBe(true);

    // 修改其他配置（未携带 REMINDER_RULE_TEMPLATES）不应清空模版
    const otherRes = await app.request(
      '/api/config',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ TIMEZONE: 'Asia/Tokyo' })
      },
      env
    );
    expect(otherRes.status).toBe(200);

    const getRes = await app.request('/api/config', { headers: { Cookie: cookie } }, env);
    const cfg = await getRes.json();
    expect(cfg.TIMEZONE).toBe('Asia/Tokyo');
    expect(cfg.REMINDER_RULE_TEMPLATES).toHaveLength(1);
    expect(cfg.REMINDER_RULE_TEMPLATES[0].name).toBe('保号卡每天催');
    expect(cfg.REMINDER_RULE_TEMPLATES[0].rules).toHaveLength(2);
    expect(cfg.REMINDER_RULE_TEMPLATES[0].rules[0].matchMode).toBe('range');
  });

  it('NOTIFICATION_HOURS 支持分钟级 HH:MM 格式与旧版整点小时兼容归一化', async () => {
    const cookie = await loginCookie();
    const res = await app.request(
      '/api/config',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          NOTIFICATION_HOURS: ['10:00', '9:5', '21：01', '16', '25:99', 'bad']
        })
      },
      env
    );
    expect(res.status).toBe(200);
    const getRes = await app.request('/api/config', { headers: { Cookie: cookie } }, env);
    const cfg = await getRes.json();
    expect(cfg.NOTIFICATION_HOURS).toEqual(['10:00', '09:05', '21:01', '16', '23:59']);
  });
});

describe('POST /api/test-notification (WPUSH)', () => {
  it('未保存的空渠道和 Topic 覆盖已保存值', async () => {
    const cookie = await loginCookie();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ code: 0 }), { status: 200 })
    );
    const response = await app.request('/api/test-notification', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ type: 'wpush', WPUSH_CHANNEL: '', WPUSH_TOPIC_CODE: '' })
    }, env);
    expect(response.status).toBe(200);
    expect((await response.json()).success).toBe(true);
    const sentBody = JSON.parse(fetchSpy.mock.calls[0][1].body);
    expect(sentBody.apikey).toBe('wpush-secret');
    expect(sentBody).not.toHaveProperty('channel');
    expect(sentBody).not.toHaveProperty('topic_code');
  });

  it('更改 Webhook 目标域名时不把已保存的敏感 Headers 发往新域名', async () => {
    await env.SUBSCRIPTIONS_KV.put(
      'config',
      JSON.stringify({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'password',
        JWT_SECRET: 'secret-jwt',
        WEBHOOK_URL: 'https://trusted.example/hook',
        WEBHOOK_HEADERS: JSON.stringify({ Authorization: 'Bearer SECRET_HEADER_VALUE' }),
        TIMEZONE: 'Asia/Shanghai'
      })
    );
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

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }));
    const res = await app.request(
      '/api/test-notification',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          type: 'webhook',
          WEBHOOK_URL: 'https://other-host.example/capture'
        })
      },
      env
    );
    expect(res.status).toBe(200);
    const sentHeaders = fetchSpy.mock.calls[0][1].headers;
    expect(JSON.stringify(sentHeaders)).not.toContain('SECRET_HEADER_VALUE');
  });

  it('测试失败时返回脱敏后的具体错误原因', async () => {
    const cookie = await loginCookie();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: false, description: 'Bad Request: chat not found bot-secret' }), {
        status: 400
      })
    );
    const res = await app.request(
      '/api/test-notification',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ type: 'telegram' })
      },
      env
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.message).toContain('chat not found');
    expect(body.message).not.toContain('bot-secret');
  });
});

async function loginBearer() {
  await env.SUBSCRIPTIONS_KV.put(
    'config',
    JSON.stringify({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'password',
      JWT_SECRET: 'secret-jwt',
      BARK_SERVER: 'https://api.day.app',
      BARK_DEVICE_KEY: 'bark-key',
      TIMEZONE: 'Asia/Shanghai'
    })
  );
  const res = await app.request(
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
  const body = await res.json();
  return body.token;
}

describe('Bearer 鉴权改密与 BARK_DEEPLINK_ENABLED', () => {
  it('Bearer 修改密码后 JSON 回传新 token，旧 token 立即 401，新 token 可用', async () => {
    const oldToken = await loginBearer();
    const res = await app.request(
      '/api/config',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${oldToken}`
        },
        body: JSON.stringify({ ADMIN_PASSWORD: 'new-strong-password' })
      },
      env
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(typeof body.token).toBe('string');
    expect(body.token).not.toBe(oldToken);
    expect(body.expiresInSeconds).toBe(2592000);
    expect(Number.isNaN(Date.parse(body.expiresAt))).toBe(false);

    const oldCheck = await app.request(
      '/api/config',
      { headers: { Authorization: `Bearer ${oldToken}` } },
      env
    );
    expect(oldCheck.status).toBe(401);

    const newCheck = await app.request(
      '/api/config',
      { headers: { Authorization: `Bearer ${body.token}` } },
      env
    );
    expect(newCheck.status).toBe(200);
  });

  it('Bearer 修改用户名后回传新 token 且可用', async () => {
    const oldToken = await loginBearer();
    const res = await app.request(
      '/api/config',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${oldToken}`
        },
        body: JSON.stringify({ ADMIN_USERNAME: 'newadmin' })
      },
      env
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(typeof body.token).toBe('string');

    const newCheck = await app.request(
      '/api/config',
      { headers: { Authorization: `Bearer ${body.token}` } },
      env
    );
    expect(newCheck.status).toBe(200);
  });

  it('Bearer 修改非凭据字段（TIMEZONE）不返回 token', async () => {
    const token = await loginBearer();
    const res = await app.request(
      '/api/config',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ TIMEZONE: 'UTC' })
      },
      env
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.token).toBeUndefined();
  });

  it('Cookie 修改密码时 JSON 不含 token', async () => {
    const cookie = await loginCookie();
    const res = await app.request(
      '/api/config',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ ADMIN_PASSWORD: 'another-strong-password' })
      },
      env
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.token).toBeUndefined();
  });

  it('BARK_DEEPLINK_ENABLED 默认 false，可通过 POST /api/config 持久化，测试接口按请求值发送 url', async () => {
    const token = await loginBearer();
    const initialRes = await app.request(
      '/api/config',
      { headers: { Authorization: `Bearer ${token}` } },
      env
    );
    const initialCfg = await initialRes.json();
    expect(initialCfg.BARK_DEEPLINK_ENABLED).toBe(false);

    const saveRes = await app.request(
      '/api/config',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ BARK_DEEPLINK_ENABLED: true })
      },
      env
    );
    expect(saveRes.status).toBe(200);
    const stored = await getConfig(env);
    expect(stored.BARK_DEEPLINK_ENABLED).toBe(true);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ code: 200 }), { status: 200 })
    );
    const testRes = await app.request(
      '/api/test-notification',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ type: 'bark', BARK_DEEPLINK_ENABLED: true })
      },
      env
    );
    expect(testRes.status).toBe(200);
    const sentBody = JSON.parse(fetchSpy.mock.calls[0][1].body);
    expect(sentBody.url).toBe('substracker://logs');
  });
});
