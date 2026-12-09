import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { dispatch } from '../../../src/services/notify/dispatch.js';
import { query } from '../../../src/data/notification-logs.repo.js';

const config = {
  ENABLED_NOTIFIERS: ['webhook', 'serverchan'],
  WEBHOOK_URL: 'https://dispatch.invalid/hook',
  SERVERCHAN_SENDKEY: 'SCTdispatch-local-secret'
};

beforeEach(async () => {
  const keys = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(keys.keys.map((key) => env.SUBSCRIPTIONS_KV.delete(key.name)));
});

afterEach(() => vi.restoreAllMocks());

describe('dispatch channel-selective delivery receipts', () => {
  it('sends only requested pending channels and retains attempted/success/failed statistics', async () => {
    const urls = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    });

    const result = await dispatch({ title: 'T', content: 'C' }, config, { channels: ['serverchan'] });
    expect(urls).toEqual(['https://sctapi.ftqq.com/SCTdispatch-local-secret.send']);
    expect(result.attempted).toBe(1);
    expect(result.successCount).toBe(1);
    expect(result.failedCount).toBe(0);
    expect(result.channelResults).toEqual({ serverchan: true });
  });

  it('records a healthy channel immediately while another provider remains in flight', async () => {
    const acknowledged = [];
    let releaseServer;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url) === config.WEBHOOK_URL) return new Response('ok');
      return new Promise((resolve) => { releaseServer = resolve; });
    });

    const pending = dispatch({ title: 'T', content: 'C' }, config, {
      onResult: async (result) => { acknowledged.push(result.channel); }
    });
    // Response.text() crosses workerd's I/O boundary; flushing only JS
    // microtasks does not complete it. Bound the wait on the receipt itself.
    for (let i = 0; i < 100 && acknowledged.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    try {
      expect(acknowledged).toEqual(['webhook']);
    } finally {
      releaseServer(new Response(JSON.stringify({ code: 503 }), { status: 200 }));
      await pending;
    }
    expect(acknowledged).toEqual(['webhook', 'serverchan']);
  });

  it('passes sanitized results to persistent receipts and fails closed if a receipt write fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      code: 503, message: `invalid ${config.SERVERCHAN_SENDKEY}`
    }), { status: 200 }));
    const recorded = [];
    await expect(dispatch({ title: 'T', content: 'C' }, config, {
      channels: ['serverchan'],
      onResult: async (result) => {
        recorded.push(result);
        throw new Error('receipt storage unavailable');
      }
    })).rejects.toThrow(/receipt|回执/i);
    expect(recorded).toHaveLength(1);
    expect(JSON.stringify(recorded)).not.toContain(config.SERVERCHAN_SENDKEY);
  });

  it('logs aggregate membership for every subscription/rule without resending the provider payload', async () => {
    const deliveries = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      deliveries.push(JSON.parse(init.body));
      return new Response('ok');
    });
    const result = await dispatch({ title: 'Aggregate', content: 'A + B' }, config, {
      env, subId: 'sub-A', ruleId: 'rule-A', channels: ['webhook'],
      occurrences: [{ subId: 'sub-A', ruleId: 'rule-A' }, { subId: 'sub-B', ruleId: 'rule-B' }]
    });
    expect(deliveries).toHaveLength(1);
    expect(result.attempted).toBe(1);
    const logsA = await query(env, { subId: 'sub-A' });
    const logsB = await query(env, { subId: 'sub-B' });
    expect(logsA).toHaveLength(1);
    expect(logsB).toHaveLength(1);
    expect(logsB[0].ruleId).toBe('rule-B');
  });
});
