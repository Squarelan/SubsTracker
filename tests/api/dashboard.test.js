// @ts-check
/**
 * 仪表盘统计 API 与页面回归测试（覆盖 Issue #210 及同源问题）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import app from '../../src/app.js';
import * as schedulerLogsRepo from '../../src/data/scheduler-logs.repo.js';
import * as subRepo from '../../src/data/subscriptions.repo.js';
import dashboardPageHtml from '../../src/views/dashboardPage.html';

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
      JWT_SECRET: 'dash-test-secret',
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

beforeEach(async () => {
  await clearKv();
  vi.stubGlobal('fetch', async () => ({ ok: false, status: 500 }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('GET /api/dashboard/stats (#210)', () => {
  it('未登录返回 401', async () => {
    const res = await app.request('/api/dashboard/stats', {}, env);
    expect(res.status).toBe(401);
  });

  it('schedulerStatus 与 schedulerStatusHistory 均包含 lastRunAt、sent 与 sendResult 统计', async () => {
    const cookie = await loginCookie();

    await schedulerLogsRepo.writeLog(env, {
      startedAt: '2026-10-10T00:00:00.000Z',
      finishedAt: '2026-10-10T00:00:02.000Z',
      timezone: 'Asia/Shanghai',
      currentHour: '08',
      configuredHours: ['08'],
      inWindow: true,
      checkedCount: 3,
      matchedCount: 1,
      dedupedCount: 0,
      sentCount: 2,
      autoRenewedCount: 0,
      status: 'ok',
      reason: '发送到 3 个渠道，成功 2 / 失败 1',
      extra: {
        channelResults: {
          telegram: true,
          bark: true,
          webhook: false
        }
      }
    });

    await schedulerLogsRepo.writeLog(env, {
      startedAt: '2026-10-09T23:00:00.000Z',
      finishedAt: '2026-10-09T23:00:01.000Z',
      timezone: 'Asia/Shanghai',
      currentHour: '07',
      configuredHours: ['08'],
      inWindow: false,
      checkedCount: 3,
      matchedCount: 0,
      dedupedCount: 0,
      sentCount: 0,
      autoRenewedCount: 0,
      status: 'skipped',
      reason: '不在允许发送的小时内'
    });

    const res = await app.request('/api/dashboard/stats', { headers: { Cookie: cookie } }, env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);

    const { schedulerStatus, schedulerStatusHistory } = body.data;
    expect(schedulerStatus).toBeTruthy();
    expect(schedulerStatus.lastRunAt).toBe('2026-10-10T00:00:00.000Z');
    expect(schedulerStatus.startedAt).toBe('2026-10-10T00:00:00.000Z');
    expect(schedulerStatus.sent).toBe(true);
    expect(schedulerStatus.sendResult).toEqual({
      attempted: 3,
      successCount: 2,
      failedCount: 1
    });

    expect(schedulerStatusHistory).toHaveLength(2);
    expect(schedulerStatusHistory[0].lastRunAt).toBe('2026-10-10T00:00:00.000Z');
    expect(schedulerStatusHistory[0].sent).toBe(true);
    expect(schedulerStatusHistory[0].sendResult).toEqual({
      attempted: 3,
      successCount: 2,
      failedCount: 1
    });
    expect(schedulerStatusHistory[1].lastRunAt).toBe('2026-10-09T23:00:00.000Z');
    expect(schedulerStatusHistory[1].sent).toBe(false);
    expect(schedulerStatusHistory[1].status).toBe('skipped');
  });

  it('到期当天 00:01 后仍计入 expiringSoon 与 upcomingRenewals', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-10T02:00:00.000Z')); // 北京时间 10:00
    const cookie = await loginCookie();

    await subRepo.save(env, {
      id: 'today-sub',
      name: '今日到期订阅',
      isActive: true,
      expiryDate: '2026-10-09T16:00:00.000Z', // 北京时间 2026-10-10 00:00
      amount: 10,
      currency: 'CNY'
    });

    const res = await app.request('/api/dashboard/stats', { headers: { Cookie: cookie } }, env);
    const body = await res.json();
    expect(body.data.activeSubscriptions.expiringSoon).toBe(1);
    expect(body.data.upcomingRenewals).toHaveLength(1);
    expect(body.data.upcomingRenewals[0].daysUntilRenewal).toBe(0);
    expect(body.data.recurringExpense).toMatchObject({ pricedCount: 1 });
    expect(body.data.recurringExpense.monthly).toBeCloseTo(10, 4);
    expect(body.data.exchangeRatesMeta).toBeTruthy();
  });

  it('编辑订阅同时补填金额和更新 startDate 时，初始支付记录使用新的 startDate', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-13T02:00:00.000Z'));
    const cookie = await loginCookie();

    // 创建时无金额且 startDate 在上个月
    const createRes = await app.request(
      '/api/subscriptions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: 'JPY 服务',
          startDate: '2026-11-10',
          expiryDate: '2027-01-10',
          periodValue: 1,
          periodUnit: 'month',
          currency: 'JPY'
        })
      },
      env
    );
    const created = await createRes.json();
    expect(created.success).toBe(true);

    // 编辑时同时改为本月 startDate 并补填金额 1440 JPY
    const updateRes = await app.request(
      `/api/subscriptions/${created.subscription.id}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: 'JPY 服务',
          startDate: '2026-12-10',
          expiryDate: '2027-01-10',
          periodValue: 1,
          periodUnit: 'month',
          currency: 'JPY',
          amount: 1440
        })
      },
      env
    );
    const updated = await updateRes.json();
    expect(updated.success).toBe(true);
    expect(updated.subscription.paymentHistory).toHaveLength(1);
    expect(updated.subscription.paymentHistory[0].date).toBe(updated.subscription.startDate);

    // 仪表盘本月实付应计入该笔 1440 JPY 折合 CNY
    const statsRes = await app.request('/api/dashboard/stats', { headers: { Cookie: cookie } }, env);
    const stats = await statsRes.json();
    expect(stats.data.monthlyExpense.amount).toBeGreaterThan(50);
  });

  it('D0: 共用单次 now 并输出 subscriptionId、paymentId、asOf 与 priceState（区分 unpriced/zero/priced）', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T04:00:00.000Z')); // Asia/Shanghai 12:00
    const cookie = await loginCookie();

    await subRepo.save(env, { id: 'dup-a', name: '同名服务', isActive: true, expiryDate: '2026-12-30T16:00:00.000Z', amount: 12, currency: 'CNY', paymentHistory: [{ id: 'pay-dup-1', date: '2026-12-31T04:00:00.000Z', amount: 12, currency: 'CNY' }] });
    await subRepo.save(env, { id: 'dup-b', name: '同名服务', isActive: true, expiryDate: '2026-12-31T16:00:00.000Z', amount: 0, currency: 'CNY', paymentHistory: [] });
    await subRepo.save(env, { id: 'unpriced-null', name: '未定价Null', isActive: true, expiryDate: '2027-01-04T16:00:00.000Z', amount: null, currency: 'CNY', paymentHistory: [] });
    await subRepo.save(env, { id: 'unpriced-empty', name: '未定价空串', isActive: true, expiryDate: '2027-01-06T16:00:00.000Z', amount: '', currency: 'CNY', paymentHistory: [] });
    await subRepo.save(env, { id: 'inactive-sub', name: '停用项', isActive: false, expiryDate: '2027-01-01T16:00:00.000Z', amount: 9, currency: 'CNY', paymentHistory: [] });
    await subRepo.save(env, { id: 'out-of-window', name: '第8天', isActive: true, expiryDate: '2027-01-07T16:00:00.000Z', amount: 9, currency: 'CNY', paymentHistory: [] });

    const res = await app.request('/api/dashboard/stats', { headers: { Cookie: cookie } }, env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.asOf).toBe('2026-12-31T04:00:00.000Z');
    expect(body.data.activeSubscriptions.expiringSoon).toBe(body.data.upcomingRenewals.length);
    expect(body.data.upcomingRenewals).toHaveLength(4);
    expect(body.data.upcomingRenewals.map((x) => [x.subscriptionId, x.daysUntilRenewal, x.priceState])).toEqual([
      ['dup-a', 0, 'priced'],
      ['dup-b', 1, 'zero'],
      ['unpriced-null', 5, 'unpriced'],
      ['unpriced-empty', 7, 'unpriced']
    ]);
    expect(body.data.recentPayments).toHaveLength(1);
    expect(body.data.recentPayments[0].subscriptionId).toBe('dup-a');
    expect(body.data.recentPayments[0].paymentId).toBe('pay-dup-1');
    expect(body.data.recentPayments[0].paymentDate).toBe('2026-12-31T04:00:00.000Z');
  });
});

describe('dashboardPage.html 模板回归检查', () => {
  it('不再硬编码 (UTC) 时区标签，具备 HTML 转义与 startedAt/sentCount 兜底', () => {
    expect(dashboardPageHtml).not.toContain('当前小时 / 配置时段（UTC）');
    expect(dashboardPageHtml).toContain('function escapeHtml(');
    expect(dashboardPageHtml).toContain('item.lastRunAt || item.startedAt || item.finishedAt');
    expect(dashboardPageHtml).toContain('Number(item.sentCount) > 0');
    expect(dashboardPageHtml).toContain('https://cdnjs.cloudflare.com/ajax/libs/tailwindcss/2.2.19/tailwind.min.css');
  });
});
