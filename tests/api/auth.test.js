// @ts-check
/**
 * 认证相关测试
 * 覆盖：登录成功/失败、限流、登出、JWT 签名与过期校验
 */
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import app from '../../src/app.js';
import { generateJWT, verifyJWT } from '../../src/core/auth.js';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
}

async function seedAdmin() {
  await env.SUBSCRIPTIONS_KV.put(
    'config',
    JSON.stringify({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'password',
      JWT_SECRET: 'test-secret-key'
    })
  );
}

beforeEach(clearKv);
afterEach(() => {
  vi.useRealTimers();
});

describe('POST /api/login', () => {
  it('正确凭据 → 200 + Set-Cookie token', async () => {
    await seedAdmin();
    const res = await app.request(
      '/api/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'password' })
      },
      env
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    const setCookie = res.headers.get('Set-Cookie') || '';
    expect(setCookie).toMatch(/token=/);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/Max-Age=2592000/);
    expect(setCookie).toMatch(/SameSite=Lax/i);
    expect(setCookie).toMatch(/Expires=/i);
  });

  it('错误密码 → success=false', async () => {
    await seedAdmin();
    const res = await app.request(
      '/api/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'wrong' })
      },
      env
    );
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(String(body.message)).toMatch(/错误|尝试/);
  });

  it('连续失败 5 次后限流 429', async () => {
    await seedAdmin();
    for (let i = 0; i < 5; i++) {
      await app.request(
        '/api/login',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'CF-Connecting-IP': '1.2.3.4'
          },
          body: JSON.stringify({ username: 'admin', password: 'wrong' })
        },
        env
      );
    }
    const res = await app.request(
      '/api/login',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'CF-Connecting-IP': '1.2.3.4'
        },
        body: JSON.stringify({ username: 'admin', password: 'password' })
      },
      env
    );
    expect(res.status).toBe(429);
  });
});

describe('GET /api/logout', () => {
  it('清除 cookie 并重定向', async () => {
    await seedAdmin();
    const res = await app.request('/api/logout', { method: 'GET' }, env);
    expect([302, 200].includes(res.status)).toBe(true);
    const setCookie = res.headers.get('Set-Cookie') || '';
    expect(setCookie).toMatch(/Max-Age=0|token=;/);
  });
});

describe('JWT 单元', () => {
  it('签名正确可验证', async () => {
    const token = await generateJWT('admin', 'sec');
    const payload = await verifyJWT(token, 'sec');
    expect(payload).toBeTruthy();
    expect(payload.username).toBe('admin');
  });

  it('错误密钥验证失败', async () => {
    const token = await generateJWT('admin', 'sec');
    expect(await verifyJWT(token, 'other')).toBeNull();
  });

  it('过期 token 验证失败', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const token = await generateJWT('admin', 'sec');
    // 推进超过 30 天持久化有效期
    vi.setSystemTime(new Date('2026-02-05T00:00:00Z'));
    expect(await verifyJWT(token, 'sec')).toBeNull();
  });

  it('篡改 payload 后签名失败', async () => {
    const token = await generateJWT('admin', 'sec');
    const parts = token.split('.');
    const fakePayload = btoa(JSON.stringify({ username: 'hacker', exp: 9999999999 }));
    const tampered = parts[0] + '.' + fakePayload + '.' + parts[2];
    expect(await verifyJWT(tampered, 'sec')).toBeNull();
  });
  it('支持中文用户名生成与验证 JWT', async () => {
    const token = await generateJWT('管理员小明', 'sec');
    const payload = await verifyJWT(token, 'sec');
    expect(payload).toBeTruthy();
    expect(payload.username).toBe('管理员小明');
  });

  it('缺少 exp 的 token 验证失败', async () => {
    const token = await generateJWT('admin', 'sec');
    const parts = token.split('.');
    expect(parts).toHaveLength(3);
    // 手工拼接无 exp 载荷（即使签名一致也会被拒；此处用真实签名验证）
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', enc.encode('sec'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const payloadB64 = btoa(JSON.stringify({ username: 'admin' }));
    const input = `${parts[0]}.${payloadB64}`;
    const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(input));
    const sigHex = Array.from(new Uint8Array(sigBuf)).map((b) => b.toString(16).padStart(2, '0')).join('');
    expect(await verifyJWT(`${input}.${sigHex}`, 'sec')).toBeNull();
  });
});

describe('受保护路由鉴权', () => {
  it('过期 cookie 访问 /api/config → 401', async () => {
    await seedAdmin();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const token = await generateJWT('admin', 'test-secret-key');
    vi.setSystemTime(new Date('2026-02-05T00:00:00Z'));
    const res = await app.request(
      '/api/config',
      { headers: { Cookie: 'token=' + token } },
      env
    );
    expect(res.status).toBe(401);
  });

  it('无空格紧凑 Cookie（a=1;token=...）可正常鉴权', async () => {
    await seedAdmin();
    const token = await generateJWT('admin', 'test-secret-key');
    const res = await app.request(
      '/api/config',
      { headers: { Cookie: `foo=bar;token=${token}` } },
      env
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
  });

  it('访问管理页时，剩余有效期不足 15 天自动滑动续期 30 天 Cookie', async () => {
    await seedAdmin();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const token = await generateJWT('admin', 'test-secret-key');

    // 刚登录（剩余 30 天）不重复下发 Set-Cookie
    const freshRes = await app.request('/admin', { headers: { Cookie: 'token=' + token } }, env);
    expect(freshRes.status).toBe(200);
    expect(freshRes.headers.get('Set-Cookie')).toBeNull();

    // 16 天后（剩余 14 天 < 15 天阈值）自动滑动续期
    vi.setSystemTime(new Date('2026-01-17T00:00:00Z'));
    const renewedRes = await app.request('/admin', { headers: { Cookie: 'token=' + token } }, env);
    expect(renewedRes.status).toBe(200);
    const renewedCookie = renewedRes.headers.get('Set-Cookie') || '';
    expect(renewedCookie).toMatch(/token=/);
    expect(renewedCookie).toMatch(/Max-Age=2592000/);
  });
});

describe('Bearer Token 鉴权与 /api/auth/refresh', () => {
  it('POST /api/login 携带 X-Auth-Mode: bearer 返回 token、expiresAt、expiresInSeconds 及 Set-Cookie', async () => {
    await seedAdmin();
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
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(typeof body.token).toBe('string');
    expect(body.expiresInSeconds).toBe(2592000);
    expect(Number.isNaN(Date.parse(body.expiresAt))).toBe(false);
    const payload = await verifyJWT(body.token, 'test-secret-key');
    expect(payload?.username).toBe('admin');
    expect(res.headers.get('Set-Cookie') || '').toMatch(/token=/);
  });

  it('POST /api/login body.returnToken=true 返回 token，普通登录不返回 token', async () => {
    await seedAdmin();
    const tokenRes = await app.request(
      '/api/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'password', returnToken: true })
      },
      env
    );
    expect(tokenRes.status).toBe(200);
    const tokenBody = await tokenRes.json();
    expect(tokenBody.success).toBe(true);
    expect(typeof tokenBody.token).toBe('string');

    const plainRes = await app.request(
      '/api/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'password' })
      },
      env
    );
    const plainBody = await plainRes.json();
    expect(plainBody.success).toBe(true);
    expect(plainBody.token).toBeUndefined();
  });

  it('受保护路由支持仅携带 Authorization: Bearer 鉴权', async () => {
    await seedAdmin();
    const token = await generateJWT('admin', 'test-secret-key');
    const res = await app.request(
      '/api/config',
      { headers: { Authorization: `Bearer ${token}` } },
      env
    );
    expect(res.status).toBe(200);
  });

  it('显式携带无效 Bearer 头时绝不回退到有效 Cookie', async () => {
    await seedAdmin();
    const validCookieToken = await generateJWT('admin', 'test-secret-key');
    const res = await app.request(
      '/api/config',
      {
        headers: {
          Authorization: 'Bearer invalid.token.here',
          Cookie: `token=${validCookieToken}`
        }
      },
      env
    );
    expect(res.status).toBe(401);
  });

  it('POST /api/auth/refresh 未授权返回 401', async () => {
    await seedAdmin();
    const res = await app.request('/api/auth/refresh', { method: 'POST' }, env);
    expect(res.status).toBe(401);
  });

  it('POST /api/auth/refresh Bearer 模式返回新 token（无 Set-Cookie）且 exp 顺延', async () => {
    await seedAdmin();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const oldToken = await generateJWT('admin', 'test-secret-key');
    const oldPayload = await verifyJWT(oldToken, 'test-secret-key');

    vi.setSystemTime(new Date('2026-01-17T00:00:00Z'));
    const res = await app.request(
      '/api/auth/refresh',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${oldToken}` }
      },
      env
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Set-Cookie')).toBeNull();
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(typeof body.token).toBe('string');
    expect(body.expiresInSeconds).toBe(2592000);
    expect(Number.isNaN(Date.parse(body.expiresAt))).toBe(false);
    const newPayload = await verifyJWT(body.token, 'test-secret-key');
    expect(newPayload.exp).toBeGreaterThan(oldPayload.exp);
  });

  it('POST /api/auth/refresh Cookie 模式返回 Set-Cookie 且 body 不含 token', async () => {
    await seedAdmin();
    const token = await generateJWT('admin', 'test-secret-key');
    const res = await app.request(
      '/api/auth/refresh',
      {
        method: 'POST',
        headers: { Cookie: `token=${token}` }
      },
      env
    );
    expect(res.status).toBe(200);
    const setCookie = res.headers.get('Set-Cookie') || '';
    expect(setCookie).toMatch(/token=/);
    expect(setCookie).toMatch(/Max-Age=2592000/);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.token).toBeUndefined();
    expect(body.expiresInSeconds).toBe(2592000);
    expect(Number.isNaN(Date.parse(body.expiresAt))).toBe(false);
  });
});
