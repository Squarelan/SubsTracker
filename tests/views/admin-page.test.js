// @ts-check
import { describe, expect, it } from 'vitest';
import adminPage from '../../src/views/adminPage.html';

describe('admin page subscription list', () => {
  it('re-renders the subscription table when the lunar display checkbox changes', () => {
    expect(adminPage).toMatch(
      /listShowLunar\.addEventListener\(['"]change['"],\s*handleListLunarToggle\)/
    );
  });

  it('evaluates arithmetic expressions (+ - * / parentheses) safely for amount inputs', () => {
    const start = adminPage.indexOf('function evaluateAmountExpression(raw)');
    const end = adminPage.indexOf('function formatCalculatedAmount(num)');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const fnSrc = adminPage.slice(start, end);
    const evaluate = new Function(`${fnSrc}; return evaluateAmountExpression;`)();

    expect(evaluate('720*2')).toEqual({ ok: true, empty: false, value: 1440, isExpression: true });
    expect(evaluate('720 × 2')).toEqual({ ok: true, empty: false, value: 1440, isExpression: true });
    expect(evaluate('(15 + 3) * 12 / 2')).toEqual({ ok: true, empty: false, value: 108, isExpression: true });
    expect(evaluate('100/3')).toEqual({ ok: true, empty: false, value: 33.33, isExpression: true });
    expect(evaluate('15.50')).toEqual({ ok: true, empty: false, value: 15.5, isExpression: false });
    expect(evaluate('')).toEqual({ ok: true, empty: true, value: null, isExpression: false });
    expect(evaluate('100/0').ok).toBe(false);
    expect(evaluate('10-20').ok).toBe(false);
    expect(evaluate('alert(1)').ok).toBe(false);
  });
});
