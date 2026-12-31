// @ts-check
/**
 * auth + currency 边界
 */
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import { generateJWT, verifyJWT } from '../../src/core/auth.js';
import {
  FALLBACK_RATES,
  convertToCNY,
  getDynamicRates,
  getDynamicRatesWithMeta,
  calculateRecurringExpense,
  getRecentPayments,
  getUpcomingRenewals,
  getExpenseByCategory,
  calculateMonthlyExpense
} from '../../src/core/currency.js';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
}

beforeEach(clearKv);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('convertToCNY', () => {
  // Frankfurter base=CNY 口径：1 CNY = rate 外币
  const rates = { CNY: 1, USD: 0.14, EUR: 0.125 };

  it('CNY 原样', () => {
    expect(convertToCNY(10, 'CNY', rates)).toBe(10);
  });

  it('USD 用 base=CNY 汇率换算 amount/rate', () => {
    expect(convertToCNY(14, 'USD', rates)).toBeCloseTo(100, 4);
    expect(convertToCNY(10, 'EUR', rates)).toBeCloseTo(80, 4);
  });

  it('FALLBACK_RATES 口径与 base=CNY 一致（TWD/USD/JPY 不倒置）', () => {
    // 100 TWD ≈ 22 CNY（不是 454 CNY）
    const twd = convertToCNY(100, 'TWD', FALLBACK_RATES);
    expect(twd).toBeGreaterThan(15);
    expect(twd).toBeLessThan(30);
    // 10 USD ≈ 72 CNY（不是 1.4 CNY）
    const usd = convertToCNY(10, 'USD', FALLBACK_RATES);
    expect(usd).toBeGreaterThan(60);
    expect(usd).toBeLessThan(85);
    // 1000 JPY ≈ 47 CNY
    const jpy = convertToCNY(1000, 'JPY', FALLBACK_RATES);
    expect(jpy).toBeGreaterThan(35);
    expect(jpy).toBeLessThan(65);
  });

  it('未知币种不抛错，返回原金额', () => {
    expect(convertToCNY(5, 'XYZ', rates)).toBe(5);
  });

  it('非正金额返回 0', () => {
    expect(convertToCNY(0, 'USD', rates)).toBe(0);
    expect(convertToCNY(-1, 'USD', rates)).toBe(0);
  });
});

describe('getDynamicRates', () => {
  it('API 失败时返回 FALLBACK', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 500 }));
    const rates = await getDynamicRates(env);
    expect(rates.CNY).toBe(1);
    expect(rates.USD).toBeLessThan(1);
    expect(rates.TWD).toBeGreaterThan(1);
  });

  it('API 成功时合并并缓存', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => ({ rates: { USD: 0.141, EUR: 0.129 } })
    }));
    const rates = await getDynamicRates(env);
    expect(rates.USD).toBe(0.141);
    expect(rates.TWD).toBe(FALLBACK_RATES.TWD);
    // 第二次应走缓存，不再 fetch
    let called = 0;
    vi.stubGlobal('fetch', async () => {
      called++;
      return { ok: true, json: async () => ({ rates: { USD: 1 } }) };
    });
    const rates2 = await getDynamicRates(env);
    expect(called).toBe(0);
    expect(rates2.USD).toBe(0.141);
  });

  it('缓存过期且接口失败时优先复用过期缓存而非回退硬编码兜底', async () => {
    await env.SUBSCRIPTIONS_KV.put(
      'SYSTEM_EXCHANGE_RATES_V3',
      JSON.stringify({
        ts: Date.now() - 25 * 3600 * 1000,
        provider: 'open.er-api',
        date: '2026-12-10',
        rates: { CNY: 1, USD: 0.148, JPY: 24.5 }
      })
    );
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 503 }));
    const res = await getDynamicRatesWithMeta(env);
    expect(res.source).toBe('stale-cache');
    expect(res.date).toBe('2026-12-10');
    expect(res.rates.JPY).toBe(24.5);
  });

  it('主源 open.er-api 成功时解析 TWD 与更新日期；主源失败自动切换备源 frankfurter', async () => {
    vi.stubGlobal('fetch', async (url) => {
      if (String(url).includes('open.er-api.com')) {
        return {
          ok: true,
          json: async () => ({
            result: 'success',
            time_last_update_utc: 'Sat, 12 Dec 2026 00:02:32 +0000',
            rates: { CNY: 1, TWD: 4.9505, JPY: 24.12 }
          })
        };
      }
      return { ok: false, status: 500 };
    });
    const live = await getDynamicRatesWithMeta(env);
    expect(live.provider).toBe('open.er-api');
    expect(live.date).toBe('2026-12-12');
    expect(live.rates.TWD).toBe(4.9505);

    // 清空缓存，模拟主源 503 切备源 frankfurter
    await clearKv();
    vi.stubGlobal('fetch', async (url) => {
      if (String(url).includes('open.er-api.com')) {
        return { ok: false, status: 503 };
      }
      return {
        ok: true,
        json: async () => ({
          date: '2026-12-11',
          rates: { USD: 0.1497, JPY: 24.13 }
        })
      };
    });
    const fallbackSrc = await getDynamicRatesWithMeta(env);
    expect(fallbackSrc.provider).toBe('frankfurter');
    expect(fallbackSrc.date).toBe('2026-12-11');
    expect(fallbackSrc.rates.JPY).toBe(24.13);
    expect(fallbackSrc.rates.TWD).toBe(FALLBACK_RATES.TWD);
  });
});

describe('折合月/年费与过去7天支付边界', () => {
  it('calculateRecurringExpense 按日/月/年周期和多币种准确折算，忽略停用和无金额订阅', () => {
    const rates = { CNY: 1, JPY: 24, USD: 0.15 };
    const subs = [
      { id: '1', isActive: true, amount: 1440, currency: 'JPY', periodValue: 1, periodUnit: 'month' }, // 60 CNY/mo
      { id: '2', isActive: true, amount: 180, currency: 'USD', periodValue: 1, periodUnit: 'year' },  // 1200 CNY/yr = 100/mo
      { id: '3', isActive: false, amount: 999, currency: 'CNY', periodValue: 1, periodUnit: 'month' }, // 停用跳过
      { id: '4', isActive: true, amount: null, currency: 'CNY', periodValue: 1, periodUnit: 'month' }  // 免费跳过
    ];
    const rec = calculateRecurringExpense(subs, rates);
    expect(rec.pricedCount).toBe(2);
    expect(rec.monthly).toBeCloseTo(160, 4);
    expect(rec.yearly).toBeCloseTo(1920, 4);
  });

  it('过去第 7 个日历天 00:00 的支付在今天白天仍包含在最近支付中', () => {
    vi.useFakeTimers();
    // 北京时间 2026-06-15 10:00:00
    vi.setSystemTime(new Date('2026-06-15T02:00:00.000Z'));
    const rates = { CNY: 1, JPY: 24 };
    const subs = [
      {
        id: 's7',
        name: '7天前支付',
        currency: 'JPY',
        paymentHistory: [
          // 北京时间 2026-06-08 00:00:00（正好 7 个日历天前）
          { date: '2026-06-07T16:00:00.000Z', amount: 1440, currency: 'JPY' }
        ]
      }
    ];
    const recent = getRecentPayments(subs, 'Asia/Shanghai', rates);
    expect(recent).toHaveLength(1);
    expect(recent[0].amountCNY).toBeCloseTo(60, 4);
  });
});

describe('支出与即将续费边界', () => {
  it('到期当天 00:01 后仍保留在即将续费列表（daysUntilRenewal=0）', () => {
    vi.useFakeTimers();
    // 北京时间 2026-06-15 10:00:00
    vi.setSystemTime(new Date('2026-06-15T02:00:00.000Z'));
    const subs = [
      {
        id: 'today',
        name: '今日到期',
        isActive: true,
        expiryDate: '2026-06-14T16:00:00.000Z', // 北京时间 2026-06-15 00:00:00
        amount: 20,
        currency: 'CNY'
      }
    ];
    const upcoming = getUpcomingRenewals(subs, 'Asia/Shanghai');
    expect(upcoming).toHaveLength(1);
    expect(upcoming[0].daysUntilRenewal).toBe(0);
    expect(upcoming[0].subscriptionId).toBe('today');
    expect(upcoming[0].priceState).toBe('priced');
  });

  it('getUpcomingRenewals 与 getRecentPayments 保留字段、支持注入 now 并区分 unpriced/zero/priced', () => {
    const fixedNow = new Date('2026-12-31T04:00:00.000Z');
    const subs = [
      { id: 'u-empty', name: 'Empty', isActive: true, expiryDate: '2026-12-30T16:00:00.000Z', amount: '', currency: 'CNY', paymentHistory: [] },
      { id: 'u-null', name: 'Null', isActive: true, expiryDate: '2026-12-31T16:00:00.000Z', amount: null, currency: 'CNY', paymentHistory: [] },
      { id: 'u-zero', name: 'Zero', isActive: true, expiryDate: '2027-01-04T16:00:00.000Z', amount: 0, currency: 'CNY', paymentHistory: [{ id: 'p-1', date: '2026-12-31T04:00:00.000Z', amount: 15, currency: 'CNY' }] },
      { id: 'u-zero-str', name: 'ZeroStr', isActive: true, expiryDate: '2027-01-06T16:00:00.000Z', amount: '0', currency: 'CNY', paymentHistory: [] }
    ];
    const upcoming = getUpcomingRenewals(subs, 'Asia/Shanghai', null, fixedNow);
    expect(upcoming.map((x) => [x.subscriptionId, x.daysUntilRenewal, x.priceState])).toEqual([
      ['u-empty', 0, 'unpriced'],
      ['u-null', 1, 'unpriced'],
      ['u-zero', 5, 'zero'],
      ['u-zero-str', 7, 'zero']
    ]);
    const payments = getRecentPayments(subs, 'Asia/Shanghai', null, fixedNow);
    expect(payments).toHaveLength(1);
    expect(payments[0].subscriptionId).toBe('u-zero');
    expect(payments[0].paymentId).toBe('p-1');
  });

  it('支付记录优先使用 payment.currency 且跳过非法日期，纯分隔符分类归入未分类', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-15T02:00:00.000Z'));
    const rates = { CNY: 1, USD: 0.14 };
    const subs = [
      {
        id: 's1',
        name: 'Sub',
        currency: 'CNY',
        category: ' , / ',
        paymentHistory: [
          { date: '2026-06-10T00:00:00.000Z', amount: 14, currency: 'USD' },
          { date: 'invalid-date', amount: 999, currency: 'CNY' }
        ]
      }
    ];
    const monthly = calculateMonthlyExpense(subs, 'Asia/Shanghai', rates);
    expect(monthly.amount).toBeCloseTo(100, 4);
    const byCat = getExpenseByCategory(subs, 'Asia/Shanghai', rates);
    expect(byCat).toHaveLength(1);
    expect(byCat[0].category).toBe('未分类');
    expect(byCat[0].percentage).toBe(100);
  });
});

describe('JWT 边界', () => {
  it('空 token/secret → null', async () => {
    expect(await verifyJWT('', 's')).toBeNull();
    expect(await verifyJWT('a.b.c', '')).toBeNull();
  });

  it('格式错误 → null', async () => {
    expect(await verifyJWT('not-a-jwt', 's')).toBeNull();
  });
});
