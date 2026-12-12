import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import worker from '../../src/index.js';
import { checkExpiringSubscriptions } from '../../src/services/scheduler.js';
import * as subRepo from '../../src/data/subscriptions.repo.js';
import * as remindersRepo from '../../src/data/reminders.repo.js';
import { getRecent } from '../../src/data/scheduler-logs.repo.js';

// Explicitly exercise the supported KV-only development path. Production
// coordination gets separate real SQLite Durable Object integration tests.
function developmentEnv() {
  return { ...env, DELIVERY_COORDINATOR: undefined, REQUIRE_COORDINATORS: 'false' };
}

async function configure(overrides = {}) {
  await env.SUBSCRIPTIONS_KV.put('config', JSON.stringify({
    JWT_SECRET: 'local-notification-test',
    TIMEZONE: 'UTC',
    NOTIFICATION_HOURS: [],
    ENABLED_NOTIFIERS: ['webhook', 'serverchan'],
    WEBHOOK_URL: 'https://healthy.invalid/hook',
    SERVERCHAN_SENDKEY: 'SCTlocal-test-key',
    ...overrides
  }));
}

async function subscription(id, expiryDate, rule = {}) {
  await subRepo.save(env, {
    id, name: id, expiryDate, isActive: true, autoRenew: false,
    currency: 'CNY', amount: 10, periodValue: 1, periodUnit: 'month'
  });
  await remindersRepo.replaceForSubscription(env, id, [{
    id: `rule-${id}`, type: 'before_expiry', value: 1, unit: 'days',
    isEnabled: true, ...rule
  }]);
}

function providers({ serverHealthy = () => false, webhookHealthy = true } = {}) {
  const deliveries = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url) === 'https://healthy.invalid/hook') {
      deliveries.push({ channel: 'webhook', body: JSON.parse(init.body) });
      return new Response(webhookHealthy ? 'ok' : 'unavailable', { status: webhookHealthy ? 200 : 503 });
    }
    if (String(url).startsWith('https://sctapi.ftqq.com/')) {
      deliveries.push({ channel: 'serverchan', body: Object.fromEntries(new URLSearchParams(init.body)) });
      return new Response(JSON.stringify({ code: serverHealthy() ? 0 : 503, message: 'local response' }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    }
    throw new Error(`Unexpected test request: ${url}`);
  });
  return deliveries;
}

beforeEach(async () => {
  const keys = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(keys.keys.map((key) => env.SUBSCRIPTIONS_KV.delete(key.name)));
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-05-24T08:00:00.000Z'));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('persisted notification delivery behavior', () => {
  it('reports partial delivery without losing the existing sendResult counts', async () => {
    await configure();
    await subscription('partial', '2026-05-25T12:00:00.000Z');
    providers();

    const result = await checkExpiringSubscriptions(developmentEnv());
    expect(result.status).toBe('partial');
    expect(result.sendResult).toEqual({ attempted: 2, successCount: 1, failedCount: 1 });
  });

  it('retries only the failed channel on a later hour without repeating a healthy channel', async () => {
    await configure();
    await subscription('hour-change', '2026-05-25T12:00:00.000Z');
    let recovered = false;
    const deliveries = providers({ serverHealthy: () => recovered });

    await checkExpiringSubscriptions(developmentEnv());
    recovered = true;
    vi.setSystemTime(new Date('2026-05-24T09:00:00.000Z'));
    const retry = await checkExpiringSubscriptions(developmentEnv());

    expect(deliveries.filter((item) => item.channel === 'webhook')).toHaveLength(1);
    expect(deliveries.filter((item) => item.channel === 'serverchan')).toHaveLength(2);
    expect(retry.sendResult).toEqual({ attempted: 1, successCount: 1, failedCount: 0 });
  });

  it('recovers an hour-rule failure after its original exact-match hour has passed', async () => {
    await configure();
    await subscription('hour-rule', '2026-05-24T09:00:00.000Z', { value: 1, unit: 'hours' });
    let recovered = false;
    const deliveries = providers({ serverHealthy: () => recovered });

    await checkExpiringSubscriptions(developmentEnv());
    recovered = true;
    vi.setSystemTime(new Date('2026-05-24T09:00:00.000Z'));
    const retry = await checkExpiringSubscriptions(developmentEnv());

    expect(retry.dedupedCount).toBe(retry.matchedCount);
    expect(deliveries.filter((item) => item.channel === 'webhook')).toHaveLength(1);
    expect(deliveries.filter((item) => item.channel === 'serverchan')).toHaveLength(2);
    expect(retry.sentCount).toBe(1);
  });

  it('two actual Cron handler ticks on different days recover the persisted original aggregate', async () => {
    await configure({ NOTIFICATION_HOURS: ['08'] });
    await subscription('Aggregate A', '2026-05-25T12:00:00.000Z');
    await subscription('Aggregate B', '2026-05-25T15:00:00.000Z');
    let recovered = false;
    const deliveries = providers({ serverHealthy: () => recovered });
    const tick = () => worker.scheduled({ cron: '0 * * * *', scheduledTime: Date.now() }, developmentEnv(), {});

    await tick();
    const original = deliveries.find((item) => item.channel === 'serverchan').body;
    expect(original.desp).toContain('Aggregate A');
    expect(original.desp).toContain('Aggregate B');

    recovered = true;
    vi.setSystemTime(new Date('2026-05-25T08:00:00.000Z'));
    await tick();

    const serverDeliveries = deliveries.filter((item) => item.channel === 'serverchan');
    expect(serverDeliveries).toHaveLength(2);
    expect(serverDeliveries[1].body).toEqual(original);
    expect(deliveries.filter((item) => item.channel === 'webhook')).toHaveLength(1);
    const [latest] = await getRecent(env, 1);
    expect(latest.dedupedCount).toBe(latest.matchedCount);
    expect(latest.sentCount).toBe(1);
  });

  it('does not immediately hammer a failing endpoint on repeated same-hour ticks', async () => {
    await configure({ ENABLED_NOTIFIERS: ['serverchan'] });
    await subscription('backoff', '2026-05-25T12:00:00.000Z');
    const deliveries = providers();

    await checkExpiringSubscriptions(developmentEnv());
    await checkExpiringSubscriptions(developmentEnv());
    expect(deliveries).toHaveLength(1);

    vi.setSystemTime(new Date('2026-05-24T09:00:00.000Z'));
    await checkExpiringSubscriptions(developmentEnv());
    expect(deliveries).toHaveLength(2);
  });

  it('stops after five failed attempts even when hourly matching continues', async () => {
    await configure({ ENABLED_NOTIFIERS: ['serverchan'] });
    await subscription('exhaustion', '2026-05-25T12:00:00.000Z');
    const deliveries = providers();

    for (const iso of [
      '2026-05-24T08:00:00.000Z', '2026-05-24T09:00:00.000Z',
      '2026-05-24T11:00:00.000Z', '2026-05-24T15:00:00.000Z',
      '2026-05-24T23:00:00.000Z', '2026-05-24T23:30:00.000Z'
    ]) {
      vi.setSystemTime(new Date(iso));
      await checkExpiringSubscriptions(developmentEnv());
    }
    expect(deliveries).toHaveLength(5);
  });

  it('concurrent scheduler invocations lease one aggregate instead of sending it twice', async () => {
    await configure({ ENABLED_NOTIFIERS: ['webhook'] });
    await subscription('concurrent', '2026-05-25T12:00:00.000Z');
    const deliveries = providers();

    await Promise.all([
      checkExpiringSubscriptions(developmentEnv()),
      checkExpiringSubscriptions(developmentEnv())
    ]);
    expect(deliveries).toHaveLength(1);
  });

  it('production refuses delivery when the durable coordinator binding is missing', async () => {
    await configure({ ENABLED_NOTIFIERS: ['webhook'] });
    await subscription('required', '2026-05-25T12:00:00.000Z');
    const deliveries = providers();

    const result = await checkExpiringSubscriptions({
      ...developmentEnv(), REQUIRE_COORDINATORS: 'true'
    });
    expect(deliveries).toHaveLength(0);
    expect(result.status).toBe('error');
    expect(result.reason).toContain('DELIVERY_COORDINATOR');
  });
});
