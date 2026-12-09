import { describe, expect, it } from 'vitest';
import dashboardHtml from '../../src/views/dashboardPage.html';
import historyHtml from '../../src/views/notifyLogsPage.html';

// Execute the actual inline scripts in a function sandbox (the old Workers
// test pool does not provide node:vm). Only DOM/timers/network boundaries are
// replaced; there are no browser, remote fetch or production-secret calls.
class Element {
  value = '';
  disabled = false;
  children = [];
  listeners = new Map();
  classes = new Set();
  html = '';
  text = '';
  classList = {
    add: name => this.classes.add(name),
    remove: name => this.classes.delete(name),
    contains: name => this.classes.has(name),
    toggle: (name, force) => {
      const add = force === undefined ? !this.classes.has(name) : force;
      if (add) this.classes.add(name); else this.classes.delete(name);
      return add;
    }
  };
  get innerHTML() { return this.html; }
  set innerHTML(value) { this.html = String(value); this.children = []; }
  get textContent() { return this.text; }
  set textContent(value) { this.text = String(value); }
  addEventListener(type, callback) {
    this.listeners.set(type, [...(this.listeners.get(type) || []), callback]);
  }
  async dispatch(type) {
    for (const callback of this.listeners.get(type) || []) await callback({ type, target: this });
  }
  appendChild(child) { this.children.push(child); }
  setAttribute() {}
  querySelector() { return null; }
  querySelectorAll() { return []; }
  contains(target) { return target === this; }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function executeInline(html, globals = {}, exports = []) {
  const elements = new Map();
  for (const match of html.matchAll(/<[^>]+\bid="([^"]+)"[^>]*>/g)) {
    const el = new Element();
    const classes = match[0].match(/\bclass="([^"]*)"/);
    for (const name of (classes?.[1] || '').split(/\s+/)) el.classes.add(name);
    elements.set(match[1], el);
  }
  if (elements.has('filterLimit')) elements.get('filterLimit').value = '100';
  if (elements.has('filterSince')) elements.get('filterSince').value = '72';
  const document = {
    hidden: true,
    getElementById: id => elements.get(id) || null,
    createElement: () => new Element(),
    addEventListener() {}
  };
  let now = Date.parse('2026-12-09T05:00:00.000Z');
  class ClockDate extends Date {
    constructor(value) { super(value === undefined ? now : value); }
    static now() { return now; }
  }
  const timers = new Map();
  let timerId = 0;
  const errors = [];
  function DateTimeFormat(locale, options) {
    const formatter = new Intl.DateTimeFormat(locale, options);
    if (!options?.timeZone) {
      const resolved = formatter.resolvedOptions();
      formatter.resolvedOptions = () => ({ ...resolved, timeZone: 'UTC' });
    }
    return formatter;
  }
  const sandbox = {
    window: { location: { href: '' } }, document,
    fetch: () => { throw new Error('Unexpected network boundary'); },
    ApiClient: { get: () => { throw new Error('Unexpected API boundary'); } },
    Date: ClockDate, Intl: { DateTimeFormat },
    setInterval: (callback, delay) => { const id = ++timerId; timers.set(id, { callback, delay }); return id; },
    clearInterval: id => timers.delete(id),
    console: { error: (...args) => errors.push(args) },
    ...globals
  };
  const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map(match => match[1]);
  expect(scripts).toHaveLength(1);
  const run = new Function(...Object.keys(sandbox), scripts[0] + '\nreturn {' + exports.join(',') + '};');
  const functions = run(...Object.values(sandbox));
  return { elements, timers, errors, functions, advance: ms => { now += ms; } };
}

function dashboardData(timezone = 'Asia/Shanghai', schedulerStatus = null) {
  return {
    timezone, schedulerStatus, schedulerStatusHistory: schedulerStatus ? [schedulerStatus] : [],
    monthlyExpense: { amount: 0, trend: 0, trendDirection: 'flat' },
    yearlyExpense: { amount: 0, monthlyAverage: 0 },
    activeSubscriptions: { active: 0, total: 0, expiringSoon: 0 },
    recentPayments: [], upcomingRenewals: [], expenseByType: [], expenseByCategory: []
  };
}

function dashboardResponse(data) {
  return { ok: true, status: 200, json: async () => ({ success: true, data }) };
}

function historyLog(key, title, status = 'success') {
  return { key, title, status, subId: 's1', channel: 'telegram', ruleId: 'manual', timestamp: '2026-12-09T05:00:00.000Z' };
}

function executeHistory(responses) {
  const requests = [];
  const ApiClient = {
    get: async (url, params) => {
      if (url === '/api/config') return { TIMEZONE: 'Asia/Shanghai' };
      if (url === '/api/subscriptions') return [{ id: 's1', name: 'Subscription' }];
      if (url === '/api/scheduler-logs') return { success: true, logs: [] };
      if (url !== '/api/notification-logs') throw new Error('Unexpected API URL');
      requests.push({ ...params });
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return await response;
    }
  };
  return { ...executeInline(historyHtml, { ApiClient }), requests };
}

describe('dashboard actual inline behavior', () => {
  it('updates the clock to delayed config timezone and subsequent timezone changes', async () => {
    const pending = deferred();
    let response = pending.promise;
    const ui = executeInline(dashboardHtml, { fetch: async () => await response }, ['loadDashboardData']);
    expect(ui.elements.get('systemTimeDisplay').textContent).toContain('05:00:00');
    pending.resolve(dashboardResponse(dashboardData()));
    await settle();
    for (const timer of ui.timers.values()) if (timer.delay === 1000) timer.callback();
    expect(ui.elements.get('systemTimeDisplay').textContent).toContain('中国标准时间');
    expect(ui.elements.get('mobileTimeDisplay').textContent).toContain('13:00:00');
    response = Promise.resolve(dashboardResponse(dashboardData('America/Los_Angeles')));
    await ui.functions.loadDashboardData();
    for (const timer of ui.timers.values()) if (timer.delay === 1000) timer.callback();
    expect(ui.elements.get('systemTimeDisplay').textContent).toContain('美国太平洋时间');
    expect(ui.elements.get('systemTimeDisplay').textContent).toContain('21:00:00');
    expect(ui.errors).toEqual([]);
  });

  it('keeps one clock interval when the clock is started repeatedly', async () => {
    const ui = executeInline(dashboardHtml, { fetch: async () => dashboardResponse(dashboardData()) }, ['showSystemTime']);
    await settle();
    await ui.functions.showSystemTime();
    await ui.functions.showSystemTime();
    expect([...ui.timers.values()].filter(timer => timer.delay === 1000)).toHaveLength(1);
  });

  it('shows partial channel failures in current and history badges without inflating success counts', async () => {
    const status = {
      status: 'partial', sent: true, sentCount: 9,
      startedAt: '2026-12-09T05:00:00.000Z', timezone: 'UTC',
      sendResult: { attempted: 2, successCount: 1, failedCount: 1 }, reason: 'one channel failed'
    };
    const ui = executeInline(dashboardHtml, { fetch: async () => dashboardResponse(dashboardData('UTC', status)) });
    await settle();
    const current = ui.elements.get('schedulerStatus').innerHTML;
    const history = ui.elements.get('schedulerStatusHistory').innerHTML;
    expect(current).toContain('部分');
    expect(current).not.toContain('本次有发送');
    expect(current).toContain('尝试 2 个渠道，成功 1，失败 1');
    expect(history).toContain('部分');
    expect(history).not.toContain('>已发送</span>');
    expect(ui.errors).toEqual([]);
  });

  it('does not show a green sent badge for failed channels despite legacy sent=true', async () => {
    const status = {
      status: 'error', sent: true, sentCount: 1,
      startedAt: '2026-12-09T05:00:00.000Z',
      sendResult: { attempted: 2, successCount: 0, failedCount: 2 }
    };
    const ui = executeInline(dashboardHtml, { fetch: async () => dashboardResponse(dashboardData('UTC', status)) });
    await settle();
    expect(ui.elements.get('schedulerStatus').innerHTML).toContain('发送失败');
    expect(ui.elements.get('schedulerStatus').innerHTML).not.toContain('本次有发送');
    expect(ui.elements.get('schedulerStatusHistory').innerHTML).not.toContain('>已发送</span>');
  });
});

describe('notification history actual inline pagination', () => {
  it('loads older pages, freezes the original time filter and retains escaped rows and loaded metrics', async () => {
    const ui = executeHistory([
      { success: true, logs: [historyLog('new', '<new>')], cursor: 'older-cursor', hasMore: true, truncated: false, indexComplete: true },
      { success: true, logs: [historyLog('old', 'older', 'failed')], cursor: null, hasMore: false, truncated: false, indexComplete: true }
    ]);
    await settle();
    const button = ui.elements.get('loadMoreLogsBtn');
    expect(button).toBeDefined();
    expect(button.classList.contains('hidden')).toBe(false);
    ui.advance(5000);
    await button.dispatch('click');
    expect(ui.requests[1].cursor).toBe('older-cursor');
    expect(ui.requests[1].since).toBe(ui.requests[0].since);
    expect(ui.elements.get('logsBody').innerHTML).toContain('&lt;new&gt;');
    expect(ui.elements.get('logsBody').innerHTML).toContain('older');
    expect(ui.elements.get('logsBody').innerHTML).not.toContain('<new>');
    expect(ui.elements.get('metricTotal').textContent).toBe('2');
    expect(ui.elements.get('metricSuccess').textContent).toBe('1');
    expect(ui.elements.get('metricFailed').textContent).toBe('1');
    expect(button.classList.contains('hidden')).toBe(true);
    expect(ui.elements.get('truncationHint').classList.contains('hidden')).toBe(true);
  });

  it('offers continuation for an empty budget-limited page rather than claiming no matching history', async () => {
    const ui = executeHistory([
      { success: true, logs: [], cursor: 'keep-scanning', hasMore: true, truncated: true, indexComplete: true },
      { success: true, logs: [historyLog('match', 'late match')], cursor: null, hasMore: false, truncated: false, indexComplete: true }
    ]);
    await settle();
    const button = ui.elements.get('loadMoreLogsBtn');
    expect(button).toBeDefined();
    expect(ui.elements.get('logsBody').innerHTML).not.toContain('没有匹配的记录');
    expect(ui.elements.get('truncationHint').classList.contains('hidden')).toBe(false);
    await button.dispatch('click');
    expect(ui.elements.get('logsBody').innerHTML).toContain('late match');
    expect(ui.requests[1].cursor).toBe('keep-scanning');
  });

  it('discards stale load-more responses after filters change and resets the cursor', async () => {
    const oldPage = deferred();
    const ui = executeHistory([
      { success: true, logs: [historyLog('first', 'first filter')], cursor: 'old-filter-cursor', hasMore: true, indexComplete: true },
      oldPage.promise,
      { success: true, logs: [historyLog('new-filter', 'new filter')], cursor: null, hasMore: false, indexComplete: true }
    ]);
    await settle();
    const button = ui.elements.get('loadMoreLogsBtn');
    expect(button).toBeDefined();
    const oldLoad = button.dispatch('click');
    ui.elements.get('filterChannel').value = 'bark';
    await ui.elements.get('filterChannel').dispatch('change');
    expect(ui.requests[2].channel).toBe('bark');
    expect(ui.requests[2].cursor).toBeUndefined();
    oldPage.resolve({ success: true, logs: [historyLog('stale', 'stale older page')], cursor: 'stale-cursor', hasMore: true, indexComplete: true });
    await oldLoad;
    const body = ui.elements.get('logsBody').innerHTML;
    expect(body).toContain('new filter');
    expect(body).not.toContain('first filter');
    expect(body).not.toContain('stale older page');
    expect(ui.elements.get('metricTotal').textContent).toBe('1');
    expect(button.classList.contains('hidden')).toBe(true);
  });

  it('keeps the current rows and retry cursor when an older-page request fails', async () => {
    const ui = executeHistory([
      { success: true, logs: [historyLog('first', 'keep me')], cursor: 'retry-cursor', hasMore: true, indexComplete: true },
      new Error('<temporary failure>'),
      { success: true, logs: [historyLog('second', 'retried')], cursor: null, hasMore: false, indexComplete: true }
    ]);
    await settle();
    const button = ui.elements.get('loadMoreLogsBtn');
    expect(button).toBeDefined();
    await button.dispatch('click');
    expect(ui.elements.get('logsBody').innerHTML).toContain('keep me');
    expect(ui.elements.get('metricTotal').textContent).toBe('1');
    expect(ui.elements.get('truncationHintText').textContent).toContain('<temporary failure>');
    expect(button.disabled).toBe(false);
    await button.dispatch('click');
    expect(ui.requests[2].cursor).toBe('retry-cursor');
    expect(ui.elements.get('logsBody').innerHTML).toContain('retried');
    expect(ui.elements.get('metricTotal').textContent).toBe('2');
  });
});
