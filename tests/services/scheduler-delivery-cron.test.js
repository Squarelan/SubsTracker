import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import worker from '../../src/index.js';
import { checkExpiringSubscriptions } from '../../src/services/scheduler.js';
import { createDeliveryJobsRepository } from '../../src/data/delivery-jobs.repo.js';
import * as subRepo from '../../src/data/subscriptions.repo.js';
import * as remindersRepo from '../../src/data/reminders.repo.js';
import { getRecent } from '../../src/data/scheduler-logs.repo.js';

let testEnv;
let deliveries;
let recovered;

async function fixture({ expiry = '2026-05-25T12:00:00.000Z', rule = {}, config = {} } = {}) {
  await env.SUBSCRIPTIONS_KV.put('config', JSON.stringify({
    JWT_SECRET: 'cron-local-test', TIMEZONE: 'UTC', NOTIFICATION_HOURS: [],
    ENABLED_NOTIFIERS: ['webhook', 'serverchan'],
    WEBHOOK_URL: 'https://cron-healthy.invalid/hook', SERVERCHAN_SENDKEY: 'SCTcron-local-secret',
    ...config
  }));
  await subRepo.save(testEnv, {
    id: 'cron-sub', name: 'Original Cron subscription', expiryDate: expiry,
    isActive: true, autoRenew: false, currency: 'CNY', amount: 10
  });
  await remindersRepo.replaceForSubscription(testEnv, 'cron-sub', [{
    id: 'cron-rule', type: 'before_expiry', value: 1, unit: 'days', isEnabled: true, ...rule
  }]);
}

function tick() {
  return worker.scheduled({ cron: '0 * * * *', scheduledTime: Date.now() }, testEnv, {});
}

beforeEach(async () => {
  const keys = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(keys.keys.map((key) => env.SUBSCRIPTIONS_KV.delete(key.name)));
  testEnv = { ...env, REQUIRE_COORDINATORS: 'true', COORDINATOR_KEY: `cron-${crypto.randomUUID()}` };
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-05-24T08:00:00.000Z'));
  deliveries = [];
  recovered = false;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url) === 'https://cron-healthy.invalid/hook') {
      deliveries.push({ channel: 'webhook', body: JSON.parse(init.body) });
      return new Response('ok');
    }
    if (String(url).startsWith('https://sctapi.ftqq.com/')) {
      deliveries.push({ channel: 'serverchan', body: Object.fromEntries(new URLSearchParams(init.body)) });
      return new Response(JSON.stringify({ code: recovered ? 0 : 503 }), { status: 200 });
    }
    throw new Error(`Unexpected local test request: ${url}`);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('real Cron delivery with SQLite coordination', () => {
  it.each([
    ['hour', '2026-05-24T09:00:00.000Z', '2026-05-24T09:00:00.000Z', { unit: 'hours', value: 1 }],
    ['day', '2026-05-25T08:00:00.000Z', '2026-05-25T12:00:00.000Z', { unit: 'days', value: 1 }]
  ])('two Cron ticks recover after the exact-match %s window without repeating healthy delivery', async (_kind, retryAt, expiry, rule) => {
    await fixture({ expiry, rule });
    await tick();
    const repo = createDeliveryJobsRepository(testEnv);
    const pending = await repo.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0].pendingChannels).toEqual(['serverchan']);
    const originalPayload = pending[0].payload;
    const occurrenceIds = pending[0].occurrences.map((item) => item.id);

    vi.setSystemTime(new Date(retryAt));
    recovered = true;
    // Recreate both the environment view and repository to exclude process-only
    // scheduler state as a source of retry persistence.
    testEnv = { ...testEnv };
    await tick();

    expect(deliveries.filter((item) => item.channel === 'webhook')).toHaveLength(1);
    expect(deliveries.filter((item) => item.channel === 'serverchan')).toHaveLength(2);
    const saved = await createDeliveryJobsRepository(testEnv).get(pending[0].id);
    expect(saved.status).toBe('completed');
    expect(saved.payload).toEqual(originalPayload);
    expect(saved.occurrences.map((item) => item.id)).toEqual(occurrenceIds);
    expect(saved.receipts.webhook.attempts).toBe(1);
    expect(saved.receipts.serverchan.attempts).toBe(2);
    const [latest] = await getRecent(testEnv, 1);
    expect(latest.dedupedCount).toBe(latest.matchedCount);
    expect(latest.sendResult).toEqual({ attempted: 1, successCount: 1, failedCount: 0 });
  });

  it('retries failed channel outside NOTIFICATION_HOURS before midnight autoRenew cancels it', async () => {
    vi.setSystemTime(new Date('2026-05-24T12:00:34.000Z')); // Asia/Shanghai 20:00:34 (last window)
    await fixture({
      expiry: '2026-05-24T00:00:00.000Z',
      rule: { type: 'on_expiry', value: 0, unit: 'days' },
      config: { TIMEZONE: 'Asia/Shanghai', NOTIFICATION_HOURS: ['10', '16', '20'] }
    });
    const sub = await subRepo.getById(testEnv, 'cron-sub');
    await subRepo.save(testEnv, { ...sub, autoRenew: true, periodValue: 1, periodUnit: 'month' });

    await tick();
    expect(deliveries.filter((item) => item.channel === 'webhook')).toHaveLength(1);
    expect(deliveries.filter((item) => item.channel === 'serverchan')).toHaveLength(1);

    // 21:00 Asia/Shanghai is outside NOTIFICATION_HOURS, but pending retry must still execute
    recovered = true;
    vi.setSystemTime(new Date('2026-05-24T13:00:34.000Z'));
    await tick();

    expect(deliveries.filter((item) => item.channel === 'webhook')).toHaveLength(1);
    expect(deliveries.filter((item) => item.channel === 'serverchan')).toHaveLength(2);
    expect(await createDeliveryJobsRepository(testEnv).pending()).toHaveLength(0);
    const [latest] = await getRecent(testEnv, 1);
    expect(latest.inWindow).toBe(false);
    expect(latest.sendResult).toEqual({ attempted: 1, successCount: 1, failedCount: 0 });
  });

  it('competing real Cron handlers lease one delivery even with a failed peer channel', async () => {
    await fixture();
    await Promise.all([tick(), tick()]);
    expect(deliveries.filter((item) => item.channel === 'webhook')).toHaveLength(1);
    expect(deliveries.filter((item) => item.channel === 'serverchan')).toHaveLength(1);
    const [job] = await createDeliveryJobsRepository(testEnv).pending();
    expect(job.attempts).toBe(1);
    expect(job.pendingChannels).toEqual(['serverchan']);
  });

  it.each([
    ['subscription disabled', {}, async () => {
      const sub = await subRepo.getById(testEnv, 'cron-sub');
      await subRepo.save(testEnv, { ...sub, isActive: false });
    }],
    ['rule disabled', {}, async () => remindersRepo.updateRule(testEnv, 'cron-sub', 'cron-rule', { isEnabled: false })],
    ['rule removed', {}, async () => remindersRepo.replaceForSubscription(testEnv, 'cron-sub', [])],
    ['expiry cycle changed', {}, async () => {
      const sub = await subRepo.getById(testEnv, 'cron-sub');
      await subRepo.save(testEnv, { ...sub, expiryDate: '2026-05-30T12:00:00.000Z' });
    }],
    ['rule acknowledged', {
      expiry: '2026-05-23T12:00:00.000Z',
      rule: { type: 'after_expiry', repeatInterval: 24, repeatUntil: 'acknowledged' }
    }, async () => remindersRepo.acknowledgeRule(testEnv, 'cron-sub', 'cron-rule')]
  ])('stops the persisted failed delivery when %s, including outside notification hours', async (_name, setup, change) => {
    await fixture({ ...setup, config: { NOTIFICATION_HOURS: ['08'] } });
    await tick();
    const repo = createDeliveryJobsRepository(testEnv);
    const pending = await repo.pending();
    expect(pending).toHaveLength(1);
    await change();
    vi.setSystemTime(new Date('2026-05-24T09:00:00.000Z'));
    await tick();
    expect(deliveries).toHaveLength(2);
    expect(await repo.pending()).toHaveLength(0);
    expect((await repo.get(pending[0].id)).status).toBe('cancelled');
  });

  it.each(['disabled', 'renewed', 'acknowledged'])(
    'rebases a two-member aggregate when A is %s without losing B after the match window',
    async (change) => {
      const after = change === 'acknowledged';
      const expiry = after ? '2026-05-23T09:00:00.000Z' : '2026-05-24T09:00:00.000Z';
      const rule = after
        ? { type: 'after_expiry', repeatInterval: 24, repeatUntil: 'acknowledged' }
        : { type: 'before_expiry', unit: 'hours', value: 1 };
      await fixture({ expiry, rule });
      const memberA = await subRepo.getById(testEnv, 'cron-sub');
      await subRepo.save(testEnv, { ...memberA, name: 'Aggregate A' });
      await subRepo.save(testEnv, {
        ...memberA, id: 'member-B', name: 'Aggregate B', notes: 'Frozen note for B'
      });
      await remindersRepo.replaceForSubscription(testEnv, 'member-B', [{
        id: 'rule-B', isEnabled: true, ...rule
      }]);
      await tick();
      const repo = createDeliveryJobsRepository(testEnv);
      const [pending] = await repo.pending();
      expect(pending.occurrences).toHaveLength(2);
      const occurrenceB = pending.occurrences.find((item) => item.subId === 'member-B');

      if (change === 'disabled') await subRepo.save(testEnv, { ...memberA, name: 'Aggregate A', isActive: false });
      if (change === 'renewed') await subRepo.save(testEnv, { ...memberA, name: 'Aggregate A', expiryDate: '2026-06-24T09:00:00.000Z' });
      if (change === 'acknowledged') await remindersRepo.acknowledgeRule(testEnv, 'cron-sub', 'cron-rule');
      // Later edits to still-valid B must not replace its captured notification
      // snapshot while removing stale A from the failed channel's payload.
      const memberB = await subRepo.getById(testEnv, 'member-B');
      await subRepo.save(testEnv, { ...memberB, notes: 'Changed note must not replace the snapshot' });
      recovered = true;
      vi.setSystemTime(new Date('2026-05-24T09:00:00.000Z'));
      await tick();

      expect(deliveries.filter((item) => item.channel === 'webhook')).toHaveLength(1);
      const server = deliveries.filter((item) => item.channel === 'serverchan');
      expect(server).toHaveLength(2);
      expect(server[1].body.desp).toContain('Aggregate B');
      expect(server[1].body.desp).toContain('Frozen note for B');
      expect(server[1].body.desp).not.toContain('Aggregate A');
      expect(server[1].body.desp).not.toContain('Changed note');
      const saved = await repo.get(pending.id);
      expect(saved.status).toBe('completed');
      expect(saved.occurrences.map((item) => item.id)).toEqual([occurrenceB.id]);
      expect(saved.cancelledOccurrences).toHaveLength(1);
      expect(saved.cancelledOccurrences[0].status).toBe('cancelled');
      expect(saved.receipts.webhook.attempts).toBe(1);
      expect(saved.receipts.serverchan.attempts).toBe(2);
      const [latest] = await getRecent(testEnv, 1);
      expect(latest.dedupedCount).toBe(latest.matchedCount);
      expect(latest.sendResult).toEqual({ attempted: 1, successCount: 1, failedCount: 0 });
    }
  );

  it('a new expiry cycle creates a new occurrence while cancelling the old failed job', async () => {
    await fixture();
    await checkExpiringSubscriptions(testEnv);
    const repo = createDeliveryJobsRepository(testEnv);
    const [oldJob] = await repo.pending();
    expect(oldJob).toBeDefined();
    const sub = await subRepo.getById(testEnv, 'cron-sub');
    await subRepo.save(testEnv, { ...sub, expiryDate: '2026-05-25T15:00:00.000Z' });
    vi.setSystemTime(new Date('2026-05-24T09:00:00.000Z'));
    await checkExpiringSubscriptions(testEnv);

    const [next] = await repo.pending();
    expect((await repo.get(oldJob.id)).status).toBe('cancelled');
    expect(next.occurrences[0].id).not.toBe(oldJob.occurrences[0].id);
    expect(next.occurrences[0].expiryCycle).toBe('2026-05-25T15:00:00.000Z');
    expect(deliveries.filter((item) => item.channel === 'webhook')).toHaveLength(2);
    expect(deliveries.filter((item) => item.channel === 'serverchan')).toHaveLength(2);
  });
});
