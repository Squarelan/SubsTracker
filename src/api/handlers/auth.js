import {
  AUTH_TTL_SECONDS,
  AUTH_REFRESH_THRESHOLD_SECONDS,
  generateJWT,
  verifyJWT,
  constantTimeEqual,
  hashPassword,
  verifyPassword
} from '../../core/auth.js';
import { getConfig, updateConfig } from '../../data/config.js';
import { getCookieValue, parseJsonObject } from '../utils.js';

const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_SECONDS = 300; // 5 分钟

function getClientIp(request) {
  const cfIp = request.headers.get('CF-Connecting-IP');
  if (cfIp) return cfIp.trim();
  const xff = request.headers.get('X-Forwarded-For');
  if (xff) return xff.split(',')[0].trim() || 'unknown';
  return 'unknown';
}

function buildAuthCookie(token, maxAge = AUTH_TTL_SECONDS) {
  const expires = new Date(Date.now() + maxAge * 1000).toUTCString();
  return `token=${token}; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=${maxAge}; Expires=${expires}`;
}

function hasBearerAuthHeader(request) {
  const authHeader = request?.headers?.get('Authorization');
  return typeof authHeader === 'string' && /^Bearer\b/i.test(authHeader.trim());
}

function extractBearerToken(request) {
  const authHeader = request?.headers?.get('Authorization');
  if (typeof authHeader !== 'string') return null;
  const match = authHeader.trim().match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  const token = match[1].trim();
  return token || null;
}

function buildTokenResponsePayload(token, ttlSeconds = AUTH_TTL_SECONDS) {
  return {
    token,
    expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
    expiresInSeconds: ttlSeconds
  };
}

async function maybeRefreshAuthCookie(user, config) {
  if (!user || !config || !config.JWT_SECRET) return null;
  const remaining = Number(user.exp) - Math.floor(Date.now() / 1000);
  if (!Number.isFinite(remaining) || remaining >= AUTH_REFRESH_THRESHOLD_SECONDS) return null;
  const freshToken = await generateJWT(user.username, config.JWT_SECRET);
  return buildAuthCookie(freshToken);
}

async function checkRateLimit(env, ip) {
  const key = `login_attempts:${ip}`;
  const raw = await env.SUBSCRIPTIONS_KV.get(key);
  const attempts = raw ? parseInt(raw, 10) : 0;
  return attempts >= MAX_LOGIN_ATTEMPTS;
}

async function recordFailedAttempt(env, ip) {
  const key = `login_attempts:${ip}`;
  const raw = await env.SUBSCRIPTIONS_KV.get(key);
  const attempts = (raw ? parseInt(raw, 10) : 0) + 1;
  await env.SUBSCRIPTIONS_KV.put(key, String(attempts), { expirationTtl: LOCKOUT_SECONDS });
  return attempts;
}

async function clearAttempts(env, ip) {
  await env.SUBSCRIPTIONS_KV.delete(`login_attempts:${ip}`);
}

async function handleLogin(request, env) {
  const ip = getClientIp(request);

  if (await checkRateLimit(env, ip)) {
    return new Response(
      JSON.stringify({ success: false, message: '登录尝试过多，请 5 分钟后再试' }),
      { status: 429, headers: { 'Content-Type': 'application/json' } }
    );
  }

  const parsed = await parseJsonObject(request);
  if (!parsed.ok) {
    return new Response(
      JSON.stringify({ success: false, message: '请求格式错误' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }
    );
  }
  const body = parsed.data;
  const username = typeof body.username === 'string' ? body.username : '';
  const password = typeof body.password === 'string' ? body.password : '';

  const config = await getConfig(env);
  const userOk = await constantTimeEqual(username, String(config.ADMIN_USERNAME || ''));

  // 密码校验：兼容 PBKDF2 哈希与历史明文两种存储
  const storedPassword = config.ADMIN_PASSWORD;
  let passOk = false;
  let needsMigration = false;
  if (typeof storedPassword === 'string' && storedPassword.startsWith('pbkdf2$')) {
    passOk = await verifyPassword(password, storedPassword);
  } else if (typeof storedPassword === 'string' && storedPassword) {
    passOk = await constantTimeEqual(password, storedPassword);
    needsMigration = passOk;
  }

  const wantsBearerToken =
    String(request.headers.get('X-Auth-Mode') || '').trim().toLowerCase() === 'bearer' ||
    body.returnToken === true;

  if (userOk && passOk) {
    let migratedHash;
    if (needsMigration) {
      try {
        migratedHash = await hashPassword(password);
        await updateConfig(env, current => {
          if (current.ADMIN_USERNAME !== config.ADMIN_USERNAME || current.ADMIN_PASSWORD !== storedPassword) return current;
          return { ...current, ADMIN_PASSWORD: migratedHash };
        });
      } catch (err) {
        console.error('[auth] 密码哈希迁移失败:', err);
      }
    }
    // 哈希计算期间可能发生改密码；只针对仍有效的凭据签发当前密钥的 Cookie。
    const latest = await getConfig(env);
    const stillValid = latest.ADMIN_PASSWORD === storedPassword || latest.ADMIN_PASSWORD === migratedHash ||
      (typeof latest.ADMIN_PASSWORD === 'string' && latest.ADMIN_PASSWORD.startsWith('pbkdf2$') &&
        await verifyPassword(password, latest.ADMIN_PASSWORD));
    if (latest.ADMIN_USERNAME === username && stillValid) {
      await clearAttempts(env, ip);
      const token = await generateJWT(username, latest.JWT_SECRET);
      const responseBody = wantsBearerToken
        ? { success: true, ...buildTokenResponsePayload(token) }
        : { success: true };
      return new Response(
        JSON.stringify(responseBody),
        {
          headers: {
            'Content-Type': 'application/json',
            'Set-Cookie': buildAuthCookie(token)
          }
        }
      );
    }
  }

  const attempts = await recordFailedAttempt(env, ip);
  const remaining = MAX_LOGIN_ATTEMPTS - attempts;
  const message = remaining > 0
    ? `用户名或密码错误（还可尝试 ${remaining} 次）`
    : '登录尝试过多，请 5 分钟后再试';

  return new Response(
    JSON.stringify({ success: false, message }),
    { status: remaining > 0 ? 200 : 429, headers: { 'Content-Type': 'application/json' } }
  );
}

function handleLogout() {
  return new Response('', {
    status: 302,
    headers: {
      'Location': '/',
      'Set-Cookie': 'token=; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT'
    }
  });
}

async function handleRefreshToken(user, config, authSource) {
  const freshToken = await generateJWT(user.username, config.JWT_SECRET);
  const meta = buildTokenResponsePayload(freshToken);
  if (authSource === 'bearer') {
    return new Response(
      JSON.stringify({
        success: true,
        token: meta.token,
        expiresAt: meta.expiresAt,
        expiresInSeconds: meta.expiresInSeconds
      }),
      { headers: { 'Content-Type': 'application/json' } }
    );
  }
  return new Response(
    JSON.stringify({
      success: true,
      expiresAt: meta.expiresAt,
      expiresInSeconds: meta.expiresInSeconds
    }),
    {
      headers: {
        'Content-Type': 'application/json',
        'Set-Cookie': buildAuthCookie(freshToken)
      }
    }
  );
}

async function getUserFromRequest(request, env, preloadedConfig = null) {
  const config = preloadedConfig || (await getConfig(env));
  if (hasBearerAuthHeader(request)) {
    const bearerToken = extractBearerToken(request);
    const payload = bearerToken ? await verifyJWT(bearerToken, config.JWT_SECRET) : null;
    const user =
      payload && payload.username === config.ADMIN_USERNAME ? payload : null;
    // 显式携带 Bearer 头但校验失败时不回退 Cookie，避免过期/伪造 Bearer 被旧 Cookie 掩盖。
    return { user, config, authSource: user ? 'bearer' : null };
  }
  const token = getCookieValue(request.headers.get('Cookie'), 'token');
  const payload = token ? await verifyJWT(token, config.JWT_SECRET) : null;
  const user =
    payload && payload.username === config.ADMIN_USERNAME ? payload : null;
  return { user, config, authSource: user ? 'cookie' : null };
}

export {
  handleLogin,
  handleLogout,
  handleRefreshToken,
  getUserFromRequest,
  buildAuthCookie,
  maybeRefreshAuthCookie,
  extractBearerToken,
  hasBearerAuthHeader,
  buildTokenResponsePayload
};
