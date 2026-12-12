// @ts-check
/**
 * 调度器：日规则按本地日去重；发送失败不占 dedupe；after_expiry 写 lastFire
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import { checkExpiringSubscriptions } from '../../src/services/scheduler.js';
import * as subRepo from '../../src/data/subscriptions.repo.js';
import * as remindersRepo from '../../src/data/reminders.repo.js';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
}

beforeEach(clearKv);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('日级去重与成功后占位', () => {
  it('日规则：同一天不同小时第二次应被 dedupe', async () => {
    vi.useFakeTimers();
    // 到期 2026-06-08，当前 6/1 → daysDiff=7
    vi.setSystemTime(new Date('2026-06-01T08:00:00Z'));
    await env.SUBSCRIPTIONS_KV.put(
      'config',
      JSON.stringify({
        TIMEZONE: 'UTC',
        NOTIFICATION_HOURS: [],
        ENABLED_NOTIFIERS: ['webhook'],
        WEBHOOK_URL: 'https://example.com/h',
        WEBHOOK_METHOD: 'POST'
      })
    );
    await subRepo.save(env, {
      id: 'day-1',
      name: 'DayRule',
      expiryDate: '2026-06-08T00:00:00.000Z',
      isActive: true,
      autoRenew: false
    });
    await remindersRepo.replaceForSubscription(env, 'day-1', [
      remindersRepo.normalizeRule({
        id: 'r7',
        type: 'before_expiry',
        value: 7,
        unit: 'days',
        isEnabled: true
      })
    ]);

    vi.stubGlobal(
      'fetch',
      async () =>
        /** @type {any} */ ({
          ok: true,
          json: async () => ({ ok: true }),
          text: async () => 'ok'
        })
    );

    const first = await checkExpiringSubscriptions(env);
    expect(first.matchedCount).toBeGreaterThanOrEqual(1);
    expect(first.sentCount).toBeGreaterThanOrEqual(1);

    // 同一天晚些时候
    vi.setSystemTime(new Date('2026-06-01T20:00:00Z'));
    const second = await checkExpiringSubscriptions(env);
    expect(second.dedupedCount).toBeGreaterThanOrEqual(1);
    expect(second.sentCount).toBe(0);

    // 临期区间内的后续自然日（如剩 2 天、当天）每天仍可提醒一次
    vi.setSystemTime(new Date('2026-06-06T08:00:00Z'));
    const dayTwoLeft = await checkExpiringSubscriptions(env);
    expect(dayTwoLeft.sentCount).toBe(1);

    vi.setSystemTime(new Date('2026-06-08T08:00:00Z'));
    const expiryDay = await checkExpiringSubscriptions(env);
    expect(expiryDay.sentCount).toBe(1);
  });

  it('默认 7/3/1/当天 预设使用 exact 模式：仅在第 7/3/1/0 天触发，中间天静默', async () => {
    vi.useFakeTimers();
    await env.SUBSCRIPTIONS_KV.put(
      'config',
      JSON.stringify({
        TIMEZONE: 'UTC',
        NOTIFICATION_HOURS: [],
        ENABLED_NOTIFIERS: ['webhook'],
        WEBHOOK_URL: 'https://example.com/h',
        WEBHOOK_METHOD: 'POST'
      })
    );
    await subRepo.save(env, {
      id: 'preset-1',
      name: 'PresetSub',
      expiryDate: '2026-06-08T00:00:00.000Z',
      isActive: true,
      autoRenew: false
    });
    await remindersRepo.replaceForSubscription(env, 'preset-1', remindersRepo.defaultPresetRules());

    vi.stubGlobal('fetch', async () => /** @type {any} */ ({ ok: true, json: async () => ({ ok: true }), text: async () => 'ok' }));

    /** @type {Array<[string, number]>} */
    const schedule = [
      ['2026-06-01T08:00:00Z', 1], // 剩 7 天
      ['2026-06-02T08:00:00Z', 0], // 剩 6 天（静默）
      ['2026-06-04T08:00:00Z', 0], // 剩 4 天（静默）
      ['2026-06-05T08:00:00Z', 1], // 剩 3 天
      ['2026-06-06T08:00:00Z', 0], // 剩 2 天（静默）
      ['2026-06-07T08:00:00Z', 1], // 剩 1 天
      ['2026-06-08T08:00:00Z', 1]  // 当天
    ];
    for (const [iso, expectedSent] of schedule) {
      vi.setSystemTime(new Date(iso));
      const log = await checkExpiringSubscriptions(env);
      expect(log.sentCount).toBe(expectedSent);
    }
  });

  it('发送全失败不写成功 dedupe，退避后在下个小时重试持久化任务', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T08:00:00Z'));
    await env.SUBSCRIPTIONS_KV.put(
      'config',
      JSON.stringify({
        TIMEZONE: 'UTC',
        NOTIFICATION_HOURS: [],
        ENABLED_NOTIFIERS: ['webhook'],
        WEBHOOK_URL: 'https://example.com/h',
        WEBHOOK_METHOD: 'POST'
      })
    );
    await subRepo.save(env, {
      id: 'fail-1',
      name: 'FailSend',
      expiryDate: '2026-06-08T00:00:00.000Z',
      isActive: true,
      autoRenew: false
    });
    await remindersRepo.replaceForSubscription(env, 'fail-1', [
      remindersRepo.normalizeRule({
        id: 'r7',
        type: 'before_expiry',
        value: 7,
        unit: 'days',
        isEnabled: true
      })
    ]);

    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      calls++;
      if (calls === 1) {
        return /** @type {any} */ ({
          ok: false,
          status: 500,
          json: async () => ({ error: 'down' }),
          text: async () => 'down'
        });
      }
      return /** @type {any} */ ({
        ok: true,
        json: async () => ({ ok: true }),
        text: async () => 'ok'
      });
    });

    const first = await checkExpiringSubscriptions(env);
    expect(first.sentCount).toBe(0);
    expect(await env.SUBSCRIPTIONS_KV.get('notify_dedupe:fail-1:r7:20260601')).toBeNull();

    const immediate = await checkExpiringSubscriptions(env);
    expect(immediate.sentCount).toBe(0);
    expect(calls).toBe(1);

    vi.setSystemTime(new Date('2026-06-01T09:00:00Z'));
    const second = await checkExpiringSubscriptions(env);
    expect(second.sentCount).toBe(1);
    expect(calls).toBe(2);
    expect(await env.SUBSCRIPTIONS_KV.get('notify_dedupe:fail-1:r7:20260601')).toBe('1');
  });

  it('after_expiry：成功后写 lastFire，间隔内不再匹配发送', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-10T08:00:00Z'));
    await env.SUBSCRIPTIONS_KV.put(
      'config',
      JSON.stringify({
        TIMEZONE: 'UTC',
        NOTIFICATION_HOURS: [],
        ENABLED_NOTIFIERS: ['webhook'],
        WEBHOOK_URL: 'https://example.com/h',
        WEBHOOK_METHOD: 'POST'
      })
    );
    await subRepo.save(env, {
      id: 'ae-1',
      name: 'After',
      expiryDate: '2026-06-01T00:00:00.000Z',
      isActive: true,
      autoRenew: false
    });
    await remindersRepo.replaceForSubscription(env, 'ae-1', [
      remindersRepo.normalizeRule({
        id: 'ra',
        type: 'after_expiry',
        value: 0,
        unit: 'days',
        repeatInterval: 24,
        isEnabled: true
      })
    ]);
    vi.stubGlobal(
      'fetch',
      async () =>
        /** @type {any} */ ({
          ok: true,
          json: async () => ({}),
          text: async () => 'ok'
        })
    );

    const first = await checkExpiringSubscriptions(env);
    expect(first.matchedCount).toBeGreaterThanOrEqual(1);
    expect(first.sentCount).toBeGreaterThanOrEqual(1);

    // +2 小时仍在 24h 间隔内，且不同小时桶
    vi.setSystemTime(new Date('2026-06-10T10:00:00Z'));
    const second = await checkExpiringSubscriptions(env);
    // shouldFire 因 lastFire 拒绝 → matched 可为 0
    expect(second.sentCount).toBe(0);
  });
});
