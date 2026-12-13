import { getUserFromRequest, maybeRefreshAuthCookie } from './handlers/auth.js';
import { buildSafeConfig } from './handlers/config.js';
import { VERSION } from './handlers/extras.js';
import { getAllSubscriptions } from '../data/subscriptions.js';
import { loginPage, adminPage, configPage, dashboardPage, notifyLogsPage } from '../views/pages.js';

function serializeBootstrapPayload(payload) {
  return JSON.stringify(payload)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function injectBootstrap(html, payload) {
  if (!payload || typeof html !== 'string') return html;
  const tag = `<script>window.__SUBSTRACKER_BOOTSTRAP__=${serializeBootstrapPayload(payload)};</script>`;
  const headOpenMatch = html.match(/<head[^>]*>/i);
  if (headOpenMatch && headOpenMatch.index !== undefined) {
    const insertPos = headOpenMatch.index + headOpenMatch[0].length;
    return html.slice(0, insertPos) + tag + html.slice(insertPos);
  }
  const headCloseIdx = html.indexOf('</head>');
  if (headCloseIdx === -1) return tag + html;
  return html.slice(0, headCloseIdx) + tag + html.slice(headCloseIdx);
}

async function handleAdminRequest(request, env) {
  try {
    const url = new URL(request.url);
    const pathname = url.pathname;

    const { user, config } = await getUserFromRequest(request, env);
    if (!user) {
      return new Response('', {
        status: 302,
        headers: { 'Location': '/' }
      });
    }

    const headers = {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store'
    };
    const refreshedCookie = await maybeRefreshAuthCookie(user, config);
    if (refreshedCookie) {
      headers['Set-Cookie'] = refreshedCookie;
    }

    const safeConfig = buildSafeConfig(config);
    const timezone = safeConfig.TIMEZONE || 'Asia/Shanghai';

    if (pathname === '/admin/config') {
      return new Response(
        injectBootstrap(configPage, { config: safeConfig, timezone }),
        { headers }
      );
    }

    if (pathname === '/admin/dashboard') {
      return new Response(
        injectBootstrap(dashboardPage(), { timezone }),
        { headers }
      );
    }

    if (pathname === '/admin/notify-logs') {
      return new Response(
        injectBootstrap(notifyLogsPage, { timezone }),
        { headers }
      );
    }

    let subscriptions = null;
    try {
      subscriptions = await getAllSubscriptions(env);
    } catch (err) {
      console.error('[管理页面] 预加载订阅失败，回退客户端拉取:', err);
    }

    return new Response(
      injectBootstrap(adminPage, {
        config: safeConfig,
        timezone,
        subscriptions,
        version: VERSION
      }),
      { headers }
    );
  } catch (error) {
    console.error('[管理页面] 处理请求时出错:', error);
    return new Response('服务器内部错误', {
      status: 500,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }
}

function handleLoginPage() {
  return new Response(loginPage, {
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  });
}

export { handleAdminRequest, handleLoginPage };
