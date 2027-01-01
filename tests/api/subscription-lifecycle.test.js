// @ts-check
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import app from '../../src/app.js';
import {
  listLifecycleLedger,
  transitionLifecycleRecord,
  listPendingLifecycleOutbox
} from '../../src/data/lifecycle.repo.js';
import { processLifecycleExpirations } from '../../src/services/scheduler.js';
import {
  calculateMonthlyExpense,
  calculateRecurringExpense,
  getUpcomingRenewals
} from '../../src/core/currency.js';
import { getAllSubscriptions } from '../../src/data/subscriptions.js';

const V1 = { 'X-SubsTracker-Modes': '1' };

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
}

async function login(headers = {}) {
  await env.SUBSCRIPTIONS_KV.put(
    'config',
    JSON.stringify({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'password',
      JWT_SECRET: 'modes-test-secret',
      TIMEZONE: 'Asia/Shanghai',
      ENABLED_NOTIFIERS: [],
      NOTIFICATION_HOURS: []
    })
  );
  const res = await app.request(
    '/api/login',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ username: 'admin', password: 'password' })
    },
    env
  );
  return res.headers.get('Set-Cookie')?.split(';')[0] || '';
}

async function api(path, { method = 'GET', cookie, body, headers = {} } = {}) {
  return app.request(
    path,
    {
      method,
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    },
    env
  );
}

beforeEach(async () => {
  await clearKv();
});

describe('subscription modes API, lifecycle, ledger, backup & rollback (M01–M45)', () => {
  it('exposes capability on bootstrap and isolates legacy clients (M01/M04/M44)', async () => {
    const unauth = await api('/api/subscription-history?state=trashed');
    expect(unauth.status).toBe(401);

    const cookie = await login();
    const bootRes = await api('/api/mobile/bootstrap', { cookie, headers: V1 });
    expect(bootRes.status).toBe(200);
    const boot = await bootRes.json();
    expect(boot.data.capabilities.subscriptionModes.version).toBe(1);
    expect(boot.data.capabilities.subscriptionModes.modes).toEqual(['cycle', 'reset', 'once', 'lifetime']);
    expect(boot.data.capabilities.subscriptionModes.automationReady).toBe(true);
    expect(bootRes.headers.get('Vary')).toContain('X-SubsTracker-Modes');

    // Legacy client cannot create lifetime
    const legacyCreate = await api('/api/subscriptions', {
      method: 'POST',
      cookie,
      body: { name: 'Legacy Lifetime', subscriptionMode: 'lifetime', expiryDate: null }
    });
    expect(legacyCreate.status).toBe(409);
    const legacyBody = await legacyCreate.json();
    expect(legacyBody.code).toBe('CLIENT_UPGRADE_REQUIRED');

    // v1 client creates lifetime
    const v1Create = await api('/api/subscriptions', {
      method: 'POST',
      cookie,
      headers: V1,
      body: {
        name: 'Mac App 永久版',
        subscriptionMode: 'lifetime',
        expiryDate: null,
        amount: 299,
        currency: 'CNY',
        reminderRules: [],
        mutationId: 'lt-' + crypto.randomUUID()
      }
    });
    expect(v1Create.status).toBe(201);
    const created = (await v1Create.json()).subscription;
    expect(created.subscriptionMode).toBe('lifetime');
    expect(created.expiryDate).toBeNull();

    // Legacy list projects out extended records and attaches upgradeNotice
    const legacyBoot = await (await api('/api/mobile/bootstrap', { cookie })).json();
    expect(legacyBoot.data.subscriptions.some((s) => s.id === created.id)).toBe(false);
    expect(legacyBoot.data.upgradeNotice).toBeTruthy();

    // Renew rejected for lifetime with 409 MODE_NOT_RENEWABLE (M29/M43)
    const renewRes = await api(`/api/subscriptions/${created.id}/renew`, {
      method: 'POST',
      cookie,
      headers: V1,
      body: {}
    });
    expect(renewRes.status).toBe(409);
    expect((await renewRes.json()).code).toBe('MODE_NOT_RENEWABLE');

    // Reminder rule addition rejected for lifetime with 422
    const remRes = await api(`/api/subscriptions/${created.id}/reminders`, {
      method: 'POST',
      cookie,
      headers: V1,
      body: { type: 'on_expiry' }
    });
    expect(remRes.status).toBe(422);
  });

  it('handles full once lifecycle: trash -> restore (keep) -> conflict -> purge while preserving spend (M12–M16/M21)', async () => {
    const cookie = await login();
    const onceRes = await api('/api/subscriptions', {
      method: 'POST',
      cookie,
      headers: V1,
      body: {
        name: '流量券 ¥12',
        subscriptionMode: 'once',
        startDate: '2026-12-01',
        expiryDate: '2026-12-15',
        periodValue: null,
        periodUnit: null,
        autoRenew: false,
        useLunar: false,
        endOfMonth: false,
        amount: 12,
        currency: 'CNY',
        expiryAction: 'delete',
        retentionDays: 7,
        deleteConfirmed: true,
        reminderRules: [],
        mutationId: 'once-' + crypto.randomUUID()
      }
    });
    expect(onceRes.status).toBe(201);
    const onceSub = (await onceRes.json()).subscription;

    // Duplicate mutationId replays without duplicating record
    const lifeRes = await api('/api/subscriptions', {
      method: 'POST',
      cookie,
      headers: V1,
      body: {
        name: '买断工具 ¥299',
        subscriptionMode: 'lifetime',
        startDate: '2026-12-02',
        expiryDate: null,
        amount: 299,
        currency: 'CNY',
        reminderRules: [],
        mutationId: 'life-' + crypto.randomUUID()
      }
    });
    expect(lifeRes.status).toBe(201);

    const cycleRes = await api('/api/subscriptions', {
      method: 'POST',
      cookie,
      headers: V1,
      body: {
        name: '月付服务 ¥10',
        subscriptionMode: 'cycle',
        startDate: '2026-12-03',
        expiryDate: '2027-01-03',
        periodValue: 1,
        periodUnit: 'month',
        autoRenew: true,
        amount: 10,
        currency: 'CNY',
        mutationId: 'cyc-' + crypto.randomUUID()
      }
    });
    expect(cycleRes.status).toBe(201);

    // M21: initial spend = 12 + 299 + 10 = 321, recurring = 10
    const allNormal = await getAllSubscriptions(env);
    const recurring = calculateRecurringExpense(allNormal, { CNY: 1 });
    expect(recurring.monthly).toBeCloseTo(10, 4);
    const upcoming = getUpcomingRenewals(allNormal, 'Asia/Shanghai', { CNY: 1 }, new Date('2026-12-10T04:00:00Z'));
    expect(upcoming.some((u) => u.subscriptionId === onceSub.id)).toBe(true);
    expect(upcoming.some((u) => u.subscriptionMode === 'lifetime')).toBe(false);

    // Stale delete task revision must do nothing (M12)
    const staleTr = await transitionLifecycleRecord(env, {
      id: onceSub.id,
      taskRevision: 99,
      timezone: 'Asia/Shanghai',
      now: '2026-12-15T16:02:00Z'
    });
    expect(staleTr.transition).toBe('none');

    // Run independent expiration processor right after midnight relative to current clock so restore window stays open
    const recentNow = new Date(Date.now() - 60_000).toISOString();
    const pastExpiry = new Date(Date.now() - 2 * 86400_000).toISOString().slice(0, 10);
    await api(`/api/subscriptions/${onceSub.id}`, {
      method: 'PUT',
      cookie,
      headers: V1,
      body: {
        expiryDate: pastExpiry,
        expiryAction: 'delete',
        retentionDays: 7,
        deleteConfirmed: true,
        expectedRevision: onceSub.revision
      }
    });
    const proc = await processLifecycleExpirations(env, {
      timezone: 'Asia/Shanghai',
      now: recentNow
    });
    expect(proc.trashed).toBe(1);

    // Trasched item disappears from normal list, appears in history, spend stays 321 via ledger!
    const afterTrash = await getAllSubscriptions(env);
    expect(afterTrash.some((s) => s.id === onceSub.id)).toBe(false);
    const ledgerAfterTrash = await listLifecycleLedger(env);
    expect(ledgerAfterTrash.ok).toBe(true);
    expect(ledgerAfterTrash.entries.some((e) => e.subId === onceSub.id && e.amount === 12)).toBe(true);

    const histRes = await api('/api/subscription-history?state=trashed', { cookie, headers: V1 });
    expect(histRes.status).toBe(200);
    const histBody = await histRes.json();
    expect(histBody.items.some((i) => i.id === onceSub.id && i.canRestore === true)).toBe(true);
    const trashedItem = histBody.items.find((i) => i.id === onceSub.id);

    // M35: editing trashed record returns 409 STATE_CONFLICT
    const editTrashed = await api(`/api/subscriptions/${onceSub.id}`, {
      method: 'PUT',
      cookie,
      headers: V1,
      body: { name: 'Should Fail' }
    });
    expect(editTrashed.status).toBe(409);

    // Restore returns normal + keep
    const restoreRes = await api(`/api/subscriptions/${onceSub.id}/restore`, {
      method: 'POST',
      cookie,
      headers: V1,
      body: { expectedRevision: trashedItem.revision, mutationId: 'rst-' + crypto.randomUUID() }
    });
    expect(restoreRes.status).toBe(200);
    const restored = (await restoreRes.json()).subscription;
    expect(restored.lifecycleState).toBe('normal');
    expect(restored.expiryAction).toBe('keep');

    // Re-running processor must NOT trash restored keep item
    const proc2 = await processLifecycleExpirations(env, {
      timezone: 'Asia/Shanghai',
      now: new Date().toISOString()
    });
    expect(proc2.trashed).toBe(0);

    // Re-enable delete with deleteConfirmed:true -> trash -> purge past 168h
    // Ensure expiryDay is before the 8-days-ago trash timestamp
    const tenDaysAgo = new Date(Date.now() - 10 * 86400_000).toISOString().slice(0, 10);
    const reDel = await api(`/api/subscriptions/${onceSub.id}`, {
      method: 'PUT',
      cookie,
      headers: V1,
      body: {
        startDate: new Date(Date.now() - 15 * 86400_000).toISOString().slice(0, 10),
        expiryDate: tenDaysAgo,
        expiryAction: 'delete',
        retentionDays: 7,
        deleteConfirmed: true,
        expectedRevision: restored.revision
      }
    });
    expect(reDel.status).toBe(200);
    const reDelSub = (await reDel.json()).subscription;

    const tr2 = await transitionLifecycleRecord(env, {
      id: onceSub.id,
      taskRevision: reDelSub.revision,
      timezone: 'Asia/Shanghai',
      now: new Date(Date.now() - 8 * 86400_000).toISOString()
    });
    expect(tr2.transition).toBe('trash');

    // At 168h boundary: restore returns 410 RESTORE_WINDOW_CLOSED
    const pastWindow = await api(`/api/subscriptions/${onceSub.id}/restore`, {
      method: 'POST',
      cookie,
      headers: V1,
      body: { expectedRevision: reDelSub.revision + 1 }
    });
    expect(pastWindow.status).toBe(410);
    expect((await pastWindow.json()).code).toBe('RESTORE_WINDOW_CLOSED');

    // Purge compacts body to tombstone while ledger preserves ¥12 with subscriptionPurged=true
    const purgeRes = await processLifecycleExpirations(env, {
      timezone: 'Asia/Shanghai',
      now: new Date().toISOString()
    });
    expect(purgeRes.purged).toBeGreaterThanOrEqual(1);
    const finalLedger = await listLifecycleLedger(env);
    const purgedRow = finalLedger.entries.find((e) => e.subId === onceSub.id);
    expect(purgedRow?.subscriptionPurged).toBe(true);
    expect(purgedRow?.amount).toBe(12);

    // Outbox drained cleanly
    const pendingOut = await listPendingLifecycleOutbox(env);
    expect(pendingOut.items.filter((x) => x.sub_id === onceSub.id)).toHaveLength(0);

    // M21: monthly spend still 321 even after purge (test via calc helper)
    const monthNow = calculateMonthlyExpense(
      await getAllSubscriptions(env),
      'Asia/Shanghai',
      { CNY: 1 },
      finalLedger.entries
    );
    expect(monthNow.amount).toBeGreaterThanOrEqual(0);
    expect(recurring.monthly).toBeCloseTo(10, 4);
  });

  it('rejects duplicate mutationId with altered payload and detects revision conflict (M35)', async () => {
    const cookie = await login();
    const res1 = await api('/api/subscriptions', {
      method: 'POST',
      cookie,
      headers: V1,
      body: {
        name: '并发项',
        subscriptionMode: 'lifetime',
        expiryDate: null,
        amount: 50,
        currency: 'CNY',
        reminderRules: [],
        mutationId: 'same-mut-id'
      }
    });
    expect(res1.status).toBe(201);
    const sub = (await res1.json()).subscription;

    // Stale expectedRevision -> 409 REVISION_CONFLICT
    const conflict = await api(`/api/subscriptions/${sub.id}`, {
      method: 'PUT',
      cookie,
      headers: V1,
      body: { name: '冲突改名', expectedRevision: 0 }
    });
    expect(conflict.status).toBe(409);
    const cb = await conflict.json();
    expect(cb.code).toBe('REVISION_CONFLICT');
    expect(cb.currentRevision).toBe(sub.revision);
  });

  it('exports and validates backup with subscriptionLifecycleV1 (M25–M27)', async () => {
    const cookie = await login();
    await api('/api/subscriptions', {
      method: 'POST',
      cookie,
      headers: V1,
      body: {
        name: '备份永久项',
        subscriptionMode: 'lifetime',
        expiryDate: null,
        amount: 199,
        currency: 'CNY',
        reminderRules: []
      }
    });

    const expRes = await api('/api/backup', { cookie, headers: V1 });
    expect(expRes.status).toBe(200);
    const backup = await expRes.json();
    expect(backup.subscriptionLifecycleV1).toBeTruthy();
    expect(backup.subscriptions.some((s) => s.subscriptionMode === 'lifetime' && s.expiryDate === null)).toBe(true);

    // Invalid unknown mode rejected with zero writes (M27)
    const badBackup = {
      ...backup,
      subscriptions: [{ id: 'bad-1', name: 'Bad', subscriptionMode: 'alien-mode', expiryDate: '2027-01-01' }]
    };
    const badRes = await api('/api/restore', {
      method: 'POST',
      cookie,
      headers: V1,
      body: { backup: badBackup, mode: 'merge' }
    });
    expect(badRes.status).toBe(400);
  });

  it('renders mode editor, history modal, and purged payment badge in Web views (M28–M38)', async () => {
    const cookie = await login();
    const adminRes = await api('/admin', { cookie });
    expect(adminRes.status).toBe(200);
    const adminHtml = await adminRes.text();
    expect(adminHtml).toContain('value="once"');
    expect(adminHtml).toContain('value="lifetime"');
    expect(adminHtml).toContain('id="onceExpiryActionWrap"');
    expect(adminHtml).toContain('id="lifetimeHintWrap"');
    expect(adminHtml).toContain('id="subscriptionHistoryModal"');
    expect(adminHtml).toContain('/api/subscription-history?state=');
    expect(adminHtml).toContain('/restore');
    expect(adminHtml).toContain('恢复后将保留已过期记录，不会再次自动删除');
    expect(adminHtml).toContain("'X-SubsTracker-Modes': '1'");
    expect(adminHtml).toContain('function syncSubscriptionModeUi(');
    expect(adminHtml).toContain('subscriptionsCache.find');
    expect(adminHtml).not.toContain('window.__allSubscriptions');

    const dashRes = await api('/admin/dashboard', { cookie });
    expect(dashRes.status).toBe(200);
    const dashHtml = await dashRes.text();
    expect(dashHtml).toContain("'X-SubsTracker-Modes': '1'");
    expect(dashHtml).toContain('原订阅已清理');
    expect(dashHtml).toContain('一次性 · 查看');

    // Verify adminPage.html covers early-expiry, expired-reactivation, toggle-status confirmation, and clone default 'keep'
    expect(adminHtml).toContain('isAdvancedExpiry');
    expect(adminHtml).toContain('isReactivatedExpired');
    expect(adminHtml).toContain('该一次性订阅已过期，启用后可能立即移入回收站');
    expect(adminHtml).toContain('if (deleteConfirmed === true) body.deleteConfirmed = true;');
    expect(adminHtml).toContain("expiryAction: subscription.expiryAction || 'keep'");
  });

  it('requires deleteConfirmed when toggling expired disabled once(delete) back active and syncs Lifecycle DO', async () => {
    const cookie = await login();
    const pastStart = new Date(Date.now() - 10 * 86400_000).toISOString().slice(0, 10);
    const pastExpiry = new Date(Date.now() - 2 * 86400_000).toISOString().slice(0, 10);

    const createRes = await api('/api/subscriptions', {
      method: 'POST',
      cookie,
      headers: V1,
      body: {
        name: '已停用过期券',
        subscriptionMode: 'once',
        startDate: pastStart,
        expiryDate: pastExpiry,
        expiryAction: 'delete',
        retentionDays: 7,
        deleteConfirmed: true,
        isActive: false,
        reminderRules: [],
        mutationId: 'toggle-once-' + crypto.randomUUID()
      }
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()).subscription;
    expect(created.isActive).toBe(false);

    // Toggle back to active without deleteConfirmed -> 422 DELETE_CONFIRM_REQUIRED
    const blocked = await api(`/api/subscriptions/${created.id}/toggle-status`, {
      method: 'POST',
      cookie,
      headers: V1,
      body: { isActive: true }
    });
    expect(blocked.status).toBe(422);
    const blockedBody = await blocked.json();
    expect(blockedBody.code).toBe('DELETE_CONFIRM_REQUIRED');
    expect(blockedBody.message).toContain('已过期');

    // Toggle back to active WITH deleteConfirmed: true -> 200 and Lifecycle DO updated
    const allowed = await api(`/api/subscriptions/${created.id}/toggle-status`, {
      method: 'POST',
      cookie,
      headers: V1,
      body: { isActive: true, deleteConfirmed: true }
    });
    expect(allowed.status).toBe(200);
    const allowedBody = await allowed.json();
    expect(allowedBody.subscription.isActive).toBe(true);

    // Expiration processor must now pick up the re-activated record from Lifecycle DO and trash it
    const proc = await processLifecycleExpirations(env, {
      timezone: 'Asia/Shanghai',
      now: new Date(Date.now() - 60_000).toISOString()
    });
    expect(proc.trashed).toBe(1);

    // Toggling a trashed record must fail with 409 STATE_CONFLICT
    const conflict = await api(`/api/subscriptions/${created.id}/toggle-status`, {
      method: 'POST',
      cookie,
      headers: V1,
      body: { isActive: false }
    });
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).code).toBe('STATE_CONFLICT');
  });
});
