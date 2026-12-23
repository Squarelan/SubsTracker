// @ts-check
/**
 * 原生 /mcp Streamable HTTP MCP 服务端集成测试
 * 覆盖：Fail-closed 鉴权、CORS、协议握手、tools/list、订阅 CRUD、局部更新、续订、提醒规则、分类、仪表盘、日志、配置与备份脱敏
 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import app from '../../src/app.js';

const TEST_TOKEN = 'test-mcp-secret-token-2026';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
}

function mcpEnv(token = TEST_TOKEN) {
  return token === undefined ? { ...env, MCP_API_TOKEN: undefined } : { ...env, MCP_API_TOKEN: token };
}

async function mcpPost(payload, { token = TEST_TOKEN, authHeader } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (authHeader !== undefined) {
    if (authHeader) headers.Authorization = authHeader;
  } else if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return app.request(
    '/mcp',
    {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    },
    mcpEnv(token)
  );
}

async function callTool(name, args = {}) {
  const res = await mcpPost({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args }
  });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.error).toBeUndefined();
  const parsed = JSON.parse(body.result.content[0].text);
  return { isError: !!body.result.isError, data: parsed };
}

beforeEach(async () => {
  await clearKv();
  await env.SUBSCRIPTIONS_KV.put(
    'config',
    JSON.stringify({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'super-secret-password',
      JWT_SECRET: 'super-secret-jwt-key',
      TIMEZONE: 'Asia/Shanghai',
      TG_BOT_TOKEN: '123456:FAKE_TG_TOKEN',
      TG_CHAT_ID: '999999',
      ENABLED_NOTIFIERS: ['telegram']
    })
  );
});

describe('/mcp 鉴权与协议层', () => {
  it('未配置 MCP_API_TOKEN 时 Fail-closed 返回 503', async () => {
    const res = await app.request(
      '/mcp',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_TOKEN}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
      },
      mcpEnv('')
    );
    expect(res.status).toBe(503);
  });

  it('支持在系统配置中设置 MCP_API_TOKEN 与 MCP_ENABLED 开关（优先于 env Secret）', async () => {
    const loginRes = await app.request(
      '/api/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'super-secret-password' })
      },
      mcpEnv(TEST_TOKEN)
    );
    const cookie = loginRes.headers.get('Set-Cookie')?.split(';')[0] || '';
    expect(cookie).toContain('token=');

    // 1. 通过 /api/config 保存网页端 MCP 令牌
    const saveRes = await app.request(
      '/api/config',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          MCP_ENABLED: true,
          MCP_API_TOKEN: 'ui-saved-mcp-token',
          ENABLED_NOTIFIERS: ['telegram']
        })
      },
      mcpEnv(TEST_TOKEN)
    );
    expect(saveRes.status).toBe(200);

    // GET /api/config 脱敏回显标记
    const getCfgRes = await app.request('/api/config', { headers: { Cookie: cookie } }, mcpEnv(TEST_TOKEN));
    const safeCfg = await getCfgRes.json();
    expect(safeCfg.MCP_API_TOKEN).toBe('');
    expect(safeCfg.MCP_API_TOKEN_CONFIGURED).toBe(true);
    expect(safeCfg.MCP_ENV_TOKEN_CONFIGURED).toBe(true);
    expect(safeCfg.MCP_ENABLED).toBe(true);

    // 网页端配置的 token 生效（即使未配置 env Secret）
    const okRes = await app.request(
      '/mcp',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ui-saved-mcp-token' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
      },
      mcpEnv('')
    );
    expect(okRes.status).toBe(200);

    // 网页端 token 优先覆盖 env Secret
    const oldEnvRes = await app.request(
      '/mcp',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_TOKEN}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
      },
      mcpEnv(TEST_TOKEN)
    );
    expect(oldEnvRes.status).toBe(401);

    // 2. 通过 /api/config 关闭 MCP_ENABLED 时直接返回 503
    const offRes = await app.request(
      '/api/config',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          MCP_ENABLED: false,
          ENABLED_NOTIFIERS: ['telegram']
        })
      },
      mcpEnv(TEST_TOKEN)
    );
    expect(offRes.status).toBe(200);

    const disabledRes = await app.request(
      '/mcp',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ui-saved-mcp-token' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
      },
      mcpEnv(TEST_TOKEN)
    );
    expect(disabledRes.status).toBe(503);
  });

  it('缺少或错误 Bearer Token 返回 401', async () => {
    const res1 = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'ping' }, { authHeader: '' });
    expect(res1.status).toBe(401);

    const res2 = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'ping' }, { authHeader: 'Bearer wrong-token' });
    expect(res2.status).toBe(401);
  });

  it('支持 OPTIONS 预检、GET 返回 405、DELETE 返回 200', async () => {
    const optRes = await app.request('/mcp', { method: 'OPTIONS' }, mcpEnv());
    expect(optRes.status).toBe(204);
    expect(optRes.headers.get('Access-Control-Allow-Origin')).toBe('*');

    const getRes = await app.request(
      '/mcp',
      { method: 'GET', headers: { Authorization: `Bearer ${TEST_TOKEN}` } },
      mcpEnv()
    );
    expect(getRes.status).toBe(405);

    const delRes = await app.request(
      '/mcp',
      { method: 'DELETE', headers: { Authorization: `Bearer ${TEST_TOKEN}` } },
      mcpEnv()
    );
    expect(delRes.status).toBe(200);
  });

  it('initialize / notifications/initialized / ping / tools/list 正常响应', async () => {
    const initRes = await mcpPost({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } }
    });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get('Cache-Control')).toBe('no-store');
    const initBody = await initRes.json();
    expect(initBody.result.protocolVersion).toBe('2025-03-26');
    expect(initBody.result.serverInfo.name).toBe('substracker');

    const notifRes = await mcpPost({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notifRes.status).toBe(202);

    const listRes = await mcpPost({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const listBody = await listRes.json();
    const toolNames = listBody.result.tools.map((t) => t.name);
    expect(toolNames).toContain('sub_list');
    expect(toolNames).toContain('sub_create');
    expect(toolNames).toContain('sub_renew');
    expect(toolNames).toContain('sub_dashboard');
  });
});

describe('/mcp 业务工具全生命周期', () => {
  it('创建 → 列表筛选 → 详情 → 局部更新 → 续订 → 提醒规则 → 启停 → 仪表盘 → 删除', async () => {
    // 1. 创建订阅
    const created = await callTool('sub_create', {
      name: 'Cloudflare Pro',
      expiryDate: '2027-06-15',
      amount: 20,
      currency: 'USD',
      periodValue: 1,
      periodUnit: 'month',
      category: 'VPS与云服务',
      notes: '测试备注'
    });
    expect(created.isError).toBe(false);
    const subId = created.data.subscription.id;
    expect(subId).toBeTruthy();
    expect(created.data.subscription.reminderRules.length).toBe(4);

    // 2. 列表与筛选
    const listed = await callTool('sub_list', { query: 'cloudflare', category: 'VPS与云服务' });
    expect(listed.isError).toBe(false);
    expect(listed.data.total).toBe(1);
    expect(listed.data.subscriptions[0].id).toBe(subId);

    // 3. 按名称查详情
    const detail = await callTool('sub_get', { name: 'Cloudflare' });
    expect(detail.isError).toBe(false);
    expect(detail.data.id).toBe(subId);
    expect(detail.data.reminderRules.length).toBe(4);

    // 4. 局部更新（仅传 amount 和 notes，自动保留名称和到期日）
    const updated = await callTool('sub_update', {
      id: subId,
      amount: 25,
      notes: '已涨价'
    });
    expect(updated.isError).toBe(false);
    expect(updated.data.subscription.name).toBe('Cloudflare Pro');
    expect(updated.data.subscription.amount).toBe(25);
    expect(updated.data.subscription.notes).toBe('已涨价');

    // 5. 手动续订 2 个周期
    const renewed = await callTool('sub_renew', {
      id: subId,
      periodMultiplier: 2,
      note: 'MCP 测试续订'
    });
    expect(renewed.isError).toBe(false);
    expect(renewed.data.subscription.expiryDate.startsWith('2027-08-')).toBe(true);

    // 6. 提醒规则替换与查看
    const replaced = await callTool('sub_reminders_manage', {
      subId,
      action: 'replace',
      rules: [{ type: 'before_expiry', value: 5, unit: 'days', matchMode: 'exact', isEnabled: true }]
    });
    expect(replaced.isError).toBe(false);
    expect(replaced.data.rules.length).toBe(1);
    expect(replaced.data.rules[0].value).toBe(5);

    // 7. 停用再启用
    const toggled = await callTool('sub_toggle', { id: subId, isActive: false });
    expect(toggled.isError).toBe(false);
    expect(toggled.data.subscription.isActive).toBe(false);

    // 8. 分类、仪表盘与日志
    const cats = await callTool('sub_categories', { action: 'add', name: 'AI 工具' });
    expect(cats.isError).toBe(false);
    expect(cats.data.categories).toContain('AI 工具');

    const dash = await callTool('sub_dashboard', {});
    expect(dash.isError).toBe(false);
    expect(dash.data.activeSubscriptions.total).toBe(1);

    const logs = await callTool('sub_logs', { kind: 'scheduler', limit: 5 });
    expect(logs.isError).toBe(false);
    expect(Array.isArray(logs.data.logs)).toBe(true);

    // 9. 删除
    const deleted = await callTool('sub_delete', { id: subId });
    expect(deleted.isError).toBe(false);
    const after = await callTool('sub_list', {});
    expect(after.data.total).toBe(0);
  });

  it('sub_config_get 与 sub_backup_export 强制脱敏，绝不泄露密钥或密码', async () => {
    const cfgRes = await callTool('sub_config_get', {});
    expect(cfgRes.isError).toBe(false);
    expect(cfgRes.data.TG_BOT_TOKEN).toBe('');
    expect(cfgRes.data.TG_BOT_TOKEN_CONFIGURED).toBe(true);
    expect(cfgRes.data.MCP_API_TOKEN).toBe('');
    expect(cfgRes.data.JWT_SECRET).toBeUndefined();
    expect(cfgRes.data.ADMIN_PASSWORD).toBeUndefined();

    const bakRes = await callTool('sub_backup_export', {});
    expect(bakRes.isError).toBe(false);
    expect(bakRes.data.includeSecrets).toBe(false);
    expect(bakRes.data.config.TG_BOT_TOKEN).toBe('');
    expect(bakRes.data.config.JWT_SECRET).toBeUndefined();
    expect(bakRes.data.config.ADMIN_PASSWORD).toBeUndefined();
  });
});
