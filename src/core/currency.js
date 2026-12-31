import { getCurrentTimeInTimezone, getDaysBetween, getTimezoneDateParts } from './time.js';

const CATEGORY_SEPARATOR_REGEX = /[\/，,\s]+/;

// 兜底汇率配置（单位：1 CNY 可兑换的外币数量，与 open.er-api / Frankfurter base=CNY 返回口径一致）
// 仅在主备实时接口均不可用且无可用缓存时使用
const FALLBACK_RATES = {
  'CNY': 1,
  'USD': 0.1494,
  'HKD': 1.1702,
  'TWD': 4.95,
  'JPY': 24.12,
  'EUR': 0.1385,
  'GBP': 0.1157,
  'KRW': 198.97,
  'TRY': 7.6336
};

const EXCHANGE_RATE_SOURCES = [
  { provider: 'open.er-api', url: 'https://open.er-api.com/v6/latest/CNY' },
  { provider: 'frankfurter', url: 'https://api.frankfurter.dev/v1/latest?base=CNY' }
];

function extractRateDate(data) {
  if (!data || typeof data !== 'object') return null;
  if (typeof data.date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(data.date)) {
    return data.date.slice(0, 10);
  }
  if (typeof data.time_last_update_utc === 'string') {
    const parsed = new Date(data.time_last_update_utc);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  }
  return null;
}

async function getDynamicRatesWithMeta(env) {
  const CACHE_KEY = 'SYSTEM_EXCHANGE_RATES_V3';
  const CACHE_TTL = 86400000; // 24小时
  let staleCached = null;

  try {
    const cached = await env.SUBSCRIPTIONS_KV.get(CACHE_KEY, { type: 'json' });
    if (cached && cached.rates && typeof cached.rates === 'object') {
      staleCached = cached;
      if (cached.ts && (Date.now() - cached.ts < CACHE_TTL)) {
        return {
          rates: cached.rates,
          source: 'cache',
          provider: cached.provider || null,
          date: cached.date || null,
          updatedAt: cached.ts
        };
      }
    }

    for (const src of EXCHANGE_RATE_SOURCES) {
      try {
        const fetchInit = {};
        try {
          if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
            fetchInit.signal = AbortSignal.timeout(5000);
          }
        } catch {
          /* ignore */
        }
        const response = await fetch(src.url, fetchInit);
        if (!response.ok) {
          console.warn(`[汇率] ${src.provider} 请求失败 (HTTP ${response.status})，尝试下一个源`);
          continue;
        }
        const data = await response.json();
        const resultOk = !data || data.result === undefined || data.result === 'success';
        if (!resultOk || !data || !data.rates || typeof data.rates !== 'object') {
          console.warn(`[汇率] ${src.provider} 返回格式异常，尝试下一个源`);
          continue;
        }

        const newRates = {
          ...FALLBACK_RATES,
          ...data.rates,
          'CNY': 1
        };
        const updatedAt = Date.now();
        const date = extractRateDate(data);

        await env.SUBSCRIPTIONS_KV.put(CACHE_KEY, JSON.stringify({
          ts: updatedAt,
          provider: src.provider,
          date,
          rates: newRates
        }));

        return { rates: newRates, source: 'live', provider: src.provider, date, updatedAt };
      } catch (err) {
        console.warn(`[汇率] ${src.provider} 获取异常:`, err);
      }
    }
  } catch (error) {
    console.error('[汇率] 获取过程出错:', error);
  }
  if (staleCached && staleCached.rates) {
    return {
      rates: staleCached.rates,
      source: 'stale-cache',
      provider: staleCached.provider || null,
      date: staleCached.date || null,
      updatedAt: staleCached.ts || null
    };
  }
  return { rates: FALLBACK_RATES, source: 'fallback', provider: 'fallback', date: null, updatedAt: null };
}

async function getDynamicRates(env) {
  const res = await getDynamicRatesWithMeta(env);
  return res.rates;
}

function convertToCNY(amount, currency, rates) {
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const code = String(currency || 'CNY').trim().toUpperCase();
  if (code === 'CNY') return num;
  const rate = rates && rates[code];
  if (!Number.isFinite(rate) || rate <= 0) return num;
  return num / rate;
}

function listActualPayments(subscriptions, ledgerEntries = []) {
  const seen = new Set();
  const out = [];
  const normalIds = new Set();

  for (const sub of subscriptions || []) {
    if (!sub || typeof sub !== 'object') continue;
    const subId = String(sub.id || '');
    if (subId) normalIds.add(subId);
    const history = Array.isArray(sub.paymentHistory) ? sub.paymentHistory : [];
    for (let i = 0; i < history.length; i++) {
      const payment = history[i];
      if (!payment || typeof payment !== 'object') continue;
      const amt = Number(payment.amount);
      if (!Number.isFinite(amt) || amt <= 0) continue;
      const pid =
        typeof payment.id === 'string' && payment.id.trim()
          ? payment.id.trim()
          : `legacy-${subId}-${i}-${String(payment.date || '').slice(0, 19)}-${amt.toFixed(2)}`;
      const key = `${subId}::${pid}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        subscriptionId: sub.id ?? null,
        paymentId: pid,
        name: sub.name || '',
        amount: amt,
        currency: payment.currency || sub.currency || 'CNY',
        customType: sub.customType || '',
        category: sub.category || '',
        paymentDate: payment.date,
        note: payment.note || '',
        subscriptionPurged: false
      });
    }
  }

  for (const entry of ledgerEntries || []) {
    if (!entry || typeof entry !== 'object') continue;
    const subId = String(entry.subId || '');
    // 正常态订阅由 live paymentHistory 权威提供，避免双计
    if (subId && normalIds.has(subId)) continue;
    const amt = Number(entry.amount);
    if (!Number.isFinite(amt) || amt <= 0) continue;
    const pid = String(entry.paymentId || '');
    const key = `${subId}::${pid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      subscriptionId: subId || null,
      paymentId: pid || null,
      name: entry.subscriptionPurged ? '原订阅已清理' : (entry.name || '已归档/回收订阅'),
      amount: amt,
      currency: entry.currency || 'CNY',
      customType: entry.customType || '',
      category: entry.category || '',
      paymentDate: entry.date,
      note: entry.subscriptionPurged ? '原订阅已清理' : '',
      subscriptionPurged: !!entry.subscriptionPurged
    });
  }

  return out;
}

function calculateMonthlyExpense(subscriptions, timezone, rates, ledgerEntries = []) {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;
  const currentMonth = parts.month;
  const payments = listActualPayments(subscriptions, ledgerEntries);

  let amount = 0;
  payments.forEach(payment => {
    const paymentDate = new Date(payment.paymentDate);
    if (Number.isNaN(paymentDate.getTime())) return;
    const paymentParts = getTimezoneDateParts(paymentDate, timezone);
    if (paymentParts.year === currentYear && paymentParts.month === currentMonth) {
      amount += convertToCNY(payment.amount, payment.currency, rates);
    }
  });

  const lastMonth = currentMonth === 1 ? 12 : currentMonth - 1;
  const lastMonthYear = currentMonth === 1 ? currentYear - 1 : currentYear;
  let lastMonthAmount = 0;
  payments.forEach(payment => {
    const paymentDate = new Date(payment.paymentDate);
    if (Number.isNaN(paymentDate.getTime())) return;
    const paymentParts = getTimezoneDateParts(paymentDate, timezone);
    if (paymentParts.year === lastMonthYear && paymentParts.month === lastMonth) {
      lastMonthAmount += convertToCNY(payment.amount, payment.currency, rates);
    }
  });

  let trend = 0;
  let trendDirection = 'flat';
  if (lastMonthAmount > 0) {
    trend = Math.round(((amount - lastMonthAmount) / lastMonthAmount) * 100);
    if (trend > 0) trendDirection = 'up';
    else if (trend < 0) trendDirection = 'down';
  } else if (amount > 0) {
    trend = 100;
    trendDirection = 'up';
  }
  return { amount, trend: Math.abs(trend), trendDirection };
}

function calculateYearlyExpense(subscriptions, timezone, rates, ledgerEntries = []) {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;

  let amount = 0;
  listActualPayments(subscriptions, ledgerEntries).forEach(payment => {
    const paymentDate = new Date(payment.paymentDate);
    if (Number.isNaN(paymentDate.getTime())) return;
    const paymentParts = getTimezoneDateParts(paymentDate, timezone);
    if (paymentParts.year === currentYear) {
      amount += convertToCNY(payment.amount, payment.currency, rates);
    }
  });

  const monthlyAverage = amount / parts.month;
  return { amount, monthlyAverage };
}

function calculateRecurringExpense(subscriptions, rates) {
  let monthly = 0;
  let yearly = 0;
  let pricedCount = 0;
  (subscriptions || []).forEach(sub => {
    if (!sub || !sub.isActive) return;
    if (sub.lifecycleState && sub.lifecycleState !== 'normal') return;
    const mode = sub.subscriptionMode || 'cycle';
    if (mode !== 'cycle' && mode !== 'reset') return;
    const amountCNY = convertToCNY(sub.amount, sub.currency, rates);
    if (amountCNY <= 0) return;
    const rawVal = Number(sub.periodValue);
    const periodValue = Number.isFinite(rawVal) && rawVal > 0 ? rawVal : 1;
    const unit = sub.periodUnit || 'month';
    let subMonthly = 0;
    let subYearly = 0;
    if (unit === 'day') {
      subYearly = (amountCNY / periodValue) * 365.25;
      subMonthly = subYearly / 12;
    } else if (unit === 'year') {
      subYearly = amountCNY / periodValue;
      subMonthly = subYearly / 12;
    } else {
      subMonthly = amountCNY / periodValue;
      subYearly = subMonthly * 12;
    }
    monthly += subMonthly;
    yearly += subYearly;
    pricedCount++;
  });
  return { monthly, yearly, pricedCount };
}

function derivePriceState(rawAmount) {
  if (rawAmount === null || rawAmount === undefined || typeof rawAmount === 'boolean') {
    return 'unpriced';
  }
  if (typeof rawAmount === 'string' && rawAmount.trim() === '') {
    return 'unpriced';
  }
  const num = Number(rawAmount);
  if (!Number.isFinite(num) || num < 0) return 'unpriced';
  return num === 0 ? 'zero' : 'priced';
}

function getRecentPayments(subscriptions, timezone, rates, injectedNow = null, ledgerEntries = []) {
  const now = injectedNow instanceof Date ? injectedNow : getCurrentTimeInTimezone(timezone);
  const recentPayments = [];
  listActualPayments(subscriptions, ledgerEntries).forEach(payment => {
    const paymentDate = new Date(payment.paymentDate);
    if (Number.isNaN(paymentDate.getTime())) return;
    const daysAgo = getDaysBetween(paymentDate, now, timezone);
    if (daysAgo >= 0 && daysAgo <= 7) {
      recentPayments.push({
        subscriptionId: payment.subscriptionId,
        paymentId: payment.paymentId,
        name: payment.name,
        amount: payment.amount,
        currency: payment.currency,
        ...(rates ? { amountCNY: convertToCNY(payment.amount, payment.currency, rates) } : {}),
        customType: payment.customType,
        paymentDate: payment.paymentDate,
        note: payment.note,
        subscriptionPurged: payment.subscriptionPurged
      });
    }
  });
  return recentPayments.sort((a, b) => new Date(b.paymentDate) - new Date(a.paymentDate));
}

function getUpcomingRenewals(subscriptions, timezone, rates, injectedNow = null) {
  const now = injectedNow instanceof Date ? injectedNow : getCurrentTimeInTimezone(timezone);
  return subscriptions
    .filter(sub => {
      if (!sub || !sub.isActive) return false;
      if (sub.lifecycleState && sub.lifecycleState !== 'normal') return false;
      const mode = sub.subscriptionMode || 'cycle';
      if (mode !== 'cycle' && mode !== 'reset' && mode !== 'once') return false;
      if (!sub.expiryDate) return false;
      const renewalDate = new Date(sub.expiryDate);
      if (Number.isNaN(renewalDate.getTime())) return false;
      const days = getDaysBetween(now, renewalDate, timezone);
      return days >= 0 && days <= 7;
    })
    .map(sub => {
      const renewalDate = new Date(sub.expiryDate);
      const daysUntilRenewal = getDaysBetween(now, renewalDate, timezone);
      const currency = sub.currency || 'CNY';
      const priceState = derivePriceState(sub.amount);
      const numAmt = Number(sub.amount);
      const amount = priceState === 'priced' && Number.isFinite(numAmt) ? numAmt : 0;
      return {
        subscriptionId: sub.id ?? null,
        subscriptionMode: sub.subscriptionMode || 'cycle',
        name: sub.name,
        amount,
        priceState,
        currency,
        ...(rates ? { amountCNY: convertToCNY(amount, currency, rates) } : {}),
        customType: sub.customType,
        renewalDate: sub.expiryDate,
        daysUntilRenewal
      };
    })
    .sort((a, b) => a.daysUntilRenewal - b.daysUntilRenewal);
}

function getExpenseByType(subscriptions, timezone, rates, ledgerEntries = []) {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;
  const typeMap = {};
  let total = 0;
  listActualPayments(subscriptions, ledgerEntries).forEach(payment => {
    const paymentDate = new Date(payment.paymentDate);
    if (Number.isNaN(paymentDate.getTime())) return;
    const paymentParts = getTimezoneDateParts(paymentDate, timezone);
    if (paymentParts.year === currentYear) {
      const type = payment.customType || '未分类';
      const amountCNY = convertToCNY(payment.amount, payment.currency, rates);
      typeMap[type] = (typeMap[type] || 0) + amountCNY;
      total += amountCNY;
    }
  });

  return Object.entries(typeMap)
    .map(([type, amount]) => ({
      type,
      amount,
      percentage: total > 0 ? Math.round((amount / total) * 100) : 0
    }))
    .sort((a, b) => b.amount - a.amount);
}

function getExpenseByCategory(subscriptions, timezone, rates, ledgerEntries = []) {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;

  const categoryMap = {};
  let total = 0;
  listActualPayments(subscriptions, ledgerEntries).forEach(payment => {
    const paymentDate = new Date(payment.paymentDate);
    if (Number.isNaN(paymentDate.getTime())) return;
    const paymentParts = getTimezoneDateParts(paymentDate, timezone);
    if (paymentParts.year === currentYear) {
      const split = payment.category
        ? String(payment.category).split(CATEGORY_SEPARATOR_REGEX).map(c => c.trim()).filter(Boolean)
        : [];
      const categories = split.length > 0 ? split : ['未分类'];
      const amountCNY = convertToCNY(payment.amount, payment.currency, rates);

      categories.forEach(category => {
        categoryMap[category] = (categoryMap[category] || 0) + amountCNY / categories.length;
      });
      total += amountCNY;
    }
  });

  return Object.entries(categoryMap)
    .map(([category, amount]) => ({
      category,
      amount,
      percentage: total > 0 ? Math.round((amount / total) * 100) : 0
    }))
    .sort((a, b) => b.amount - a.amount);
}

export {
  FALLBACK_RATES,
  getDynamicRates,
  getDynamicRatesWithMeta,
  convertToCNY,
  listActualPayments,
  calculateMonthlyExpense,
  calculateYearlyExpense,
  calculateRecurringExpense,
  getRecentPayments,
  getUpcomingRenewals,
  derivePriceState,
  getExpenseByType,
  getExpenseByCategory
};
