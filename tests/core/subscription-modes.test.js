// @ts-check
import { describe, it, expect } from 'vitest';
import payloads from '../../contracts/subscription-modes/v1/payloads.json';
import transitions from '../../contracts/subscription-modes/v1/transitions.json';
import {
  normalizeMode,
  projectMode,
  decideTransition,
  isValidCalendarDay,
  getLocalDayInTimezone,
  calendarDayToUtcIso,
  RETENTION_MS
} from '../../src/core/subscription-modes.js';

const NOW = new Date('2027-01-10T04:00:00Z');
const TZ = 'Asia/Shanghai';

describe('subscription-modes core contract (M01–M07)', () => {
  it('matches all 24 transition vectors verbatim', () => {
    expect(transitions).toHaveLength(24);
    expect(new Set(transitions.map((c) => c.id)).size).toBe(transitions.length);
    for (const c of transitions) {
      expect(decideTransition(c, c.now, c.timezone), `vector ${c.id}`).toBe(c.expected);
    }
    expect(RETENTION_MS).toBe(168 * 3600 * 1000);
  });

  it('validates all 6 canonical create payloads cleanly', () => {
    expect(payloads.create).toHaveLength(6);
    for (const item of payloads.create) {
      const res = normalizeMode(item, null, { now: NOW, timezone: TZ, isCreate: true });
      expect(res.ok, `${item.subscriptionMode}/${item.expiryAction}: ${JSON.stringify(res)}`).toBe(true);
      if (res.ok) {
        expect(res.value.subscriptionMode).toBe(item.subscriptionMode);
        expect('deleteConfirmed' in res.value).toBe(false);
        if (item.subscriptionMode === 'lifetime') {
          expect(res.value.expiryDate).toBeNull();
          expect(res.value.periodValue).toBeNull();
          expect(res.value.autoRenew).toBe(false);
          expect(res.value.reminderRules).toEqual([]);
        }
        if (item.subscriptionMode === 'once') {
          expect(res.value.expiryDay).toBe('2027-01-15');
          expect(res.value.periodValue).toBeNull();
          expect(res.value.autoRenew).toBe(false);
          expect(res.value.retentionDays).toBe(item.expiryAction === 'delete' ? 7 : null);
        }
      }
    }
  });

  it('rejects all 10 invalid patches with 422', () => {
    expect(payloads.invalid).toHaveLength(10);
    for (const [mode, patch, expectedStatus] of payloads.invalid) {
      const base = payloads.create.find((x) => x.subscriptionMode === mode);
      const res = normalizeMode({ ...base, ...patch }, null, { now: NOW, timezone: TZ, isCreate: true });
      expect(res.ok, `patch ${JSON.stringify(patch)} should fail`).toBe(false);
      if (!res.ok) {
        expect(res.status, `patch ${JSON.stringify(patch)}`).toBe(expectedStatus);
      }
    }
  });

  it('defaults omitted once expiryAction to keep on create and switch', () => {
    const created = normalizeMode(
      { name: '券', subscriptionMode: 'once', expiryDate: '2027-01-20' },
      null,
      { now: NOW, timezone: TZ, isCreate: true }
    );
    expect(created.ok).toBe(true);
    if (created.ok) {
      expect(created.value.expiryAction).toBe('keep');
      expect(created.value.retentionDays).toBeNull();
    }

    const fromCycle = {
      id: 'sub-1',
      name: '月卡',
      subscriptionMode: 'cycle',
      expiryDate: '2027-02-01T00:00:00Z',
      periodValue: 1,
      periodUnit: 'month',
      autoRenew: true,
      useLunar: false,
      endOfMonth: false,
      amount: 15,
      isActive: true,
      reminderRules: [{ id: 'r1', type: 'before_expiry', unit: 'day', value: 3 }]
    };
    const switched = normalizeMode({ subscriptionMode: 'once' }, fromCycle, { now: NOW, timezone: TZ });
    expect(switched.ok).toBe(true);
    if (switched.ok) {
      expect(switched.value.expiryAction).toBe('keep');
      expect(switched.value.autoRenew).toBe(false);
      expect(switched.value.periodValue).toBeNull();
      expect(switched.value.periodUnit).toBeNull();
      expect(switched.switchedMode).toBe(true);
    }
  });

  it('handles all 12 directed mode transitions safely', () => {
    const samples = {
      cycle: {
        subscriptionMode: 'cycle',
        expiryDate: '2027-02-01T00:00:00Z',
        periodValue: 1,
        periodUnit: 'month',
        autoRenew: true,
        reminderRules: [{ id: 'r1', type: 'before_expiry', unit: 'day', value: 3 }]
      },
      reset: {
        subscriptionMode: 'reset',
        expiryDate: '2027-02-01T00:00:00Z',
        periodValue: 1,
        periodUnit: 'month',
        autoRenew: true,
        reminderRules: []
      },
      once: {
        subscriptionMode: 'once',
        expiryDate: '2027-02-01T00:00:00Z',
        expiryDay: '2027-02-01',
        periodValue: null,
        periodUnit: null,
        autoRenew: false,
        expiryAction: 'keep',
        retentionDays: null,
        reminderRules: []
      },
      lifetime: {
        subscriptionMode: 'lifetime',
        expiryDate: null,
        expiryDay: null,
        periodValue: null,
        periodUnit: null,
        autoRenew: false,
        expiryAction: null,
        retentionDays: null,
        reminderRules: []
      }
    };
    const modes = ['cycle', 'reset', 'once', 'lifetime'];
    let count = 0;
    for (const from of modes) {
      for (const to of modes) {
        if (from === to) continue;
        count++;
        /** @type {Record<string, any>} */
        const patch = { subscriptionMode: to };
        if (from === 'lifetime' && to !== 'lifetime') {
          patch.expiryDate = '2027-02-15';
        }
        if ((from === 'once' || from === 'lifetime') && (to === 'cycle' || to === 'reset')) {
          patch.periodValue = 1;
          patch.periodUnit = 'month';
        }
        const res = normalizeMode(patch, samples[from], { now: NOW, timezone: TZ });
        expect(res.ok, `${from}->${to}: ${JSON.stringify(res)}`).toBe(true);
        if (res.ok && to === 'lifetime') {
          expect(res.value.expiryDate).toBeNull();
          expect(res.value.reminderRules).toEqual([]);
          expect(res.clearedReminderCount).toBe(samples[from].reminderRules.length);
        }
        if (res.ok && (from === 'once' || from === 'lifetime') && (to === 'cycle' || to === 'reset')) {
          expect(res.value.autoRenew).toBe(false);
        }
      }
    }
    expect(count).toBe(12);
  });

  it('requires explicit initialPaymentDate for future-dated paid nonrecurring create (M24)', () => {
    const blocked = normalizeMode(
      {
        name: '未来买断',
        subscriptionMode: 'lifetime',
        startDate: '2027-02-01',
        amount: 299
      },
      null,
      { now: NOW, timezone: TZ, isCreate: true }
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.status).toBe(422);
      expect(blocked.field).toBe('initialPaymentDate');
    }

    const allowed = normalizeMode(
      {
        name: '未来买断',
        subscriptionMode: 'lifetime',
        startDate: '2027-02-01',
        amount: 299,
        initialPaymentDate: '2027-01-10'
      },
      null,
      { now: NOW, timezone: TZ, isCreate: true }
    );
    expect(allowed.ok).toBe(true);
  });

  it('projects unknown mode as read-only and never defaults to cycle (M05)', () => {
    const p = projectMode({ subscriptionMode: 'alien-v9', expiryDate: '2027-01-10' }, '2027-01-10');
    expect(p.isUnknownMode).toBe(true);
    expect(p.renewable).toBe(false);
    expect(p.upcomingEligible).toBe(false);
    expect(p.canScheduleExpiry).toBe(false);

    const lt = projectMode({ subscriptionMode: 'lifetime', expiryDate: null, isActive: true }, '2027-01-10');
    expect(lt.upcomingEligible).toBe(false);
    expect(lt.expired).toBe(false);
    expect(lt.renewable).toBe(false);
    expect(lt.recurring).toBe(false);
  });

  it('requires deleteConfirmed when advancing expiryDate earlier or reactivating expired once(delete)', () => {
    const existingActiveOnce = {
      id: 'once-adv-1',
      name: '限时券',
      subscriptionMode: 'once',
      startDate: '2027-01-01T00:00:00Z',
      expiryDate: '2027-01-25T00:00:00Z',
      expiryDay: '2027-01-25',
      expiryAction: 'delete',
      retentionDays: 7,
      isActive: true,
      autoRenew: false,
      reminderRules: []
    };

    const advBlocked = normalizeMode({ expiryDate: '2027-01-18' }, existingActiveOnce, { now: NOW, timezone: TZ });
    expect(advBlocked.ok).toBe(false);
    if (!advBlocked.ok) {
      expect(advBlocked.status).toBe(422);
      expect(advBlocked.code).toBe('DELETE_CONFIRM_REQUIRED');
    }

    const advAllowed = normalizeMode(
      { expiryDate: '2027-01-18', deleteConfirmed: true },
      existingActiveOnce,
      { now: NOW, timezone: TZ }
    );
    expect(advAllowed.ok).toBe(true);

    const existingDisabledExpired = {
      ...existingActiveOnce,
      id: 'once-exp-1',
      expiryDate: '2027-01-05T00:00:00Z',
      expiryDay: '2027-01-05',
      isActive: false
    };

    const reactBlocked = normalizeMode({ isActive: true }, existingDisabledExpired, { now: NOW, timezone: TZ });
    expect(reactBlocked.ok).toBe(false);
    if (!reactBlocked.ok) {
      expect(reactBlocked.status).toBe(422);
      expect(reactBlocked.code).toBe('DELETE_CONFIRM_REQUIRED');
      expect(reactBlocked.message).toContain('已过期');
    }

    const reactAllowed = normalizeMode(
      { isActive: true, deleteConfirmed: true },
      existingDisabledExpired,
      { now: NOW, timezone: TZ }
    );
    expect(reactAllowed.ok).toBe(true);
  });

  it('validates leap days and timezone conversion strictly', () => {
    expect(isValidCalendarDay('2028-02-29')).toBe(true);
    expect(isValidCalendarDay('2027-02-29')).toBe(false);
    expect(isValidCalendarDay('2027-02-30')).toBe(false);
    expect(getLocalDayInTimezone('2027-01-15T15:59:59Z', 'Asia/Shanghai')).toBe('2027-01-15');
    expect(getLocalDayInTimezone('2027-01-15T16:00:00Z', 'Asia/Shanghai')).toBe('2027-01-16');
    expect(getLocalDayInTimezone('2027-01-15T16:00:00Z', 'Wrong/Zone')).toBeNull();
    expect(calendarDayToUtcIso('2027-01-15', 'Asia/Shanghai')).toBe('2027-01-14T16:00:00.000Z');
  });
});
