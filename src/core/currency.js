import { getCurrentTimeInTimezone, getDaysBetween, getTimezoneDateParts } from './time.js';

const CATEGORY_SEPARATOR_REGEX = /[\/，,\s]+/;

// 兜底汇率配置（单位：1 CNY 可兑换的外币数量，与 Frankfurter ?base=CNY 返回口径一致）
// 当汇率接口不可用或缺少特定币种（如 ECB 未收录的 TWD）时使用
const FALLBACK_RATES = {
  'CNY': 1,
  'USD': 0.1497,
  'HKD': 1.1725,
  'TWD': 4.55,
  'JPY': 24.13,
  'EUR': 0.1383,
  'GBP': 0.1155,
  'KRW': 198.41,
  'TRY': 7.665
};

async function getDynamicRatesWithMeta(env) {
  const CACHE_KEY = 'SYSTEM_EXCHANGE_RATES_V2';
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
          date: cached.date || null,
          updatedAt: cached.ts
        };
      }
    }
    const fetchInit = {};
    try {
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        fetchInit.signal = AbortSignal.timeout(5000);
      }
    } catch {
      /* ignore */
    }
    const response = await fetch('https://api.frankfurter.dev/v1/latest?base=CNY', fetchInit);
    if (response.ok) {
      const data = await response.json();
      const newRates = {
        ...FALLBACK_RATES,
        ...(data && data.rates && typeof data.rates === 'object' ? data.rates : {}),
        'CNY': 1
      };
      const updatedAt = Date.now();
      const date = data && typeof data.date === 'string' ? data.date : null;

      await env.SUBSCRIPTIONS_KV.put(CACHE_KEY, JSON.stringify({
        ts: updatedAt,
        date,
        rates: newRates
      }));

      return { rates: newRates, source: 'live', date, updatedAt };
    } else {
      console.warn('[汇率] API 请求失败，尝试复用缓存或兜底汇率');
    }
  } catch (error) {
    console.error('[汇率] 获取过程出错:', error);
  }
  if (staleCached && staleCached.rates) {
    return {
      rates: staleCached.rates,
      source: 'stale-cache',
      date: staleCached.date || null,
      updatedAt: staleCached.ts || null
    };
  }
  return { rates: FALLBACK_RATES, source: 'fallback', date: null, updatedAt: null };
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

function calculateMonthlyExpense(subscriptions, timezone, rates) {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;
  const currentMonth = parts.month;

  let amount = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === currentYear && paymentParts.month === currentMonth) {
        amount += convertToCNY(payment.amount, payment.currency || sub.currency, rates);
      }
    });
  });

  const lastMonth = currentMonth === 1 ? 12 : currentMonth - 1;
  const lastMonthYear = currentMonth === 1 ? currentYear - 1 : currentYear;
  let lastMonthAmount = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === lastMonthYear && paymentParts.month === lastMonth) {
        lastMonthAmount += convertToCNY(payment.amount, payment.currency || sub.currency, rates);
      }
    });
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

function calculateYearlyExpense(subscriptions, timezone, rates) {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;

  let amount = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === currentYear) {
        amount += convertToCNY(payment.amount, payment.currency || sub.currency, rates);
      }
    });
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

function getRecentPayments(subscriptions, timezone, rates) {
  const now = getCurrentTimeInTimezone(timezone);
  const recentPayments = [];
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      const daysAgo = getDaysBetween(paymentDate, now, timezone);
      if (daysAgo >= 0 && daysAgo <= 7) {
        const currency = payment.currency || sub.currency || 'CNY';
        recentPayments.push({
          name: sub.name,
          amount: Number(payment.amount),
          currency,
          ...(rates ? { amountCNY: convertToCNY(payment.amount, currency, rates) } : {}),
          customType: sub.customType,
          paymentDate: payment.date,
          note: payment.note
        });
      }
    });
  });
  return recentPayments.sort((a, b) => new Date(b.paymentDate) - new Date(a.paymentDate));
}

function getUpcomingRenewals(subscriptions, timezone, rates) {
  const now = getCurrentTimeInTimezone(timezone);
  return subscriptions
    .filter(sub => {
      if (!sub || !sub.isActive || !sub.expiryDate) return false;
      const renewalDate = new Date(sub.expiryDate);
      if (Number.isNaN(renewalDate.getTime())) return false;
      const days = getDaysBetween(now, renewalDate, timezone);
      return days >= 0 && days <= 7;
    })
    .map(sub => {
      const renewalDate = new Date(sub.expiryDate);
      const daysUntilRenewal = getDaysBetween(now, renewalDate, timezone);
      const currency = sub.currency || 'CNY';
      const numAmt = Number(sub.amount);
      const amount = Number.isFinite(numAmt) && numAmt > 0 ? numAmt : 0;
      return {
        name: sub.name,
        amount,
        currency,
        ...(rates ? { amountCNY: convertToCNY(amount, currency, rates) } : {}),
        customType: sub.customType,
        renewalDate: sub.expiryDate,
        daysUntilRenewal
      };
    })
    .sort((a, b) => a.daysUntilRenewal - b.daysUntilRenewal);
}

function getExpenseByType(subscriptions, timezone, rates) {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;
  const typeMap = {};
  let total = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === currentYear) {
        const type = sub.customType || '未分类';
        const amountCNY = convertToCNY(payment.amount, payment.currency || sub.currency, rates);
        typeMap[type] = (typeMap[type] || 0) + amountCNY;
        total += amountCNY;
      }
    });
  });

  return Object.entries(typeMap)
    .map(([type, amount]) => ({
      type,
      amount,
      percentage: total > 0 ? Math.round((amount / total) * 100) : 0
    }))
    .sort((a, b) => b.amount - a.amount);
}

function getExpenseByCategory(subscriptions, timezone, rates) {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;

  const categoryMap = {};
  let total = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === currentYear) {
        const split = sub.category
          ? String(sub.category).split(CATEGORY_SEPARATOR_REGEX).map(c => c.trim()).filter(Boolean)
          : [];
        const categories = split.length > 0 ? split : ['未分类'];
        const amountCNY = convertToCNY(payment.amount, payment.currency || sub.currency, rates);

        categories.forEach(category => {
          categoryMap[category] = (categoryMap[category] || 0) + amountCNY / categories.length;
        });
        total += amountCNY;
      }
    });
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
  calculateMonthlyExpense,
  calculateYearlyExpense,
  calculateRecurringExpense,
  getRecentPayments,
  getUpcomingRenewals,
  getExpenseByType,
  getExpenseByCategory
};
