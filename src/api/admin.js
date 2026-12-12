import { getUserFromRequest, maybeRefreshAuthCookie } from './handlers/auth.js';
import { loginPage, adminPage, configPage, dashboardPage, notifyLogsPage } from '../views/pages.js';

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

    const headers = { 'Content-Type': 'text/html; charset=utf-8' };
    const refreshedCookie = await maybeRefreshAuthCookie(user, config);
    if (refreshedCookie) {
      headers['Set-Cookie'] = refreshedCookie;
    }

    if (pathname === '/admin/config') {
      return new Response(configPage, { headers });
    }

    if (pathname === '/admin/dashboard') {
      return new Response(dashboardPage(), { headers });
    }

    if (pathname === '/admin/notify-logs') {
      return new Response(notifyLogsPage, { headers });
    }

    return new Response(adminPage, { headers });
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
