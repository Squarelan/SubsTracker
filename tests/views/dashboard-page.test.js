// @ts-check
import { describe, it, expect } from 'vitest';
import dashboardPageHtml from '../../src/views/dashboardPage.html';

describe('dashboardPage.html D0 日期与价格显示修复', () => {
  it('不把缺失/空串/非整数的 daysUntilRenewal 归零为今天到期', () => {
    expect(dashboardPageHtml).not.toContain('Number(s.daysUntilRenewal) || 0');
    expect(dashboardPageHtml).toContain('resolveUpcomingDays');
    expect(dashboardPageHtml).toContain('到期日待确认');
    expect(dashboardPageHtml).toContain('7 天内到期（含今天）');
  });

  it('区分 unpriced / zero / priced，并支持按 subscriptionId 关联详情', () => {
    expect(dashboardPageHtml).toContain('priceState');
    expect(dashboardPageHtml).toContain('价格待确认');
    expect(dashboardPageHtml).toContain('subscriptionId');
    expect(dashboardPageHtml).not.toContain('— · 今天到期');
  });

  it('优先使用 renewalDate / paymentDate 按实例时区计算自然日差', () => {
    expect(dashboardPageHtml).toContain('daysBetweenInTimezone');
    expect(dashboardPageHtml).toContain('parsePlainCalendarDay');
    expect(dashboardPageHtml).toContain('s.renewalDate || s.expiryDate');
    expect(dashboardPageHtml).toContain('s.paymentDate || s.date');
  });
});
