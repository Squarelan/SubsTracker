// @ts-check
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import app from '../../src/app.js';
import * as subRepo from '../../src/data/subscriptions.repo.js';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
}

async function loginCookie(customEnv = env) {
  await customEnv.SUBSCRIPTIONS_KV.put(
    'config',
    JSON.stringify({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'password',
      JWT_SECRET: 'icons-test-secret',
      TIMEZONE: 'Asia/Shanghai'
    })
  );
  const res = await app.request(
    '/api/login',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'password' })
    },
    customEnv
  );
  return res.headers.get('Set-Cookie')?.split(';')[0] || '';
}

async function createSub(cookie, overrides = {}) {
  const res = await app.request(
    '/api/subscriptions',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'GitHub Pro',
        customType: 'dev',
        category: '工具',
        expiryDate: '2027-02-01',
        amount: 10,
        currency: 'USD',
        ...overrides
      })
    },
    env
  );
  expect(res.status).toBe(201);
  const data = await res.json();
  return data.subscription;
}

async function putIcon(cookie, id, body, targetEnv = env) {
  return app.request(
    `/api/subscriptions/${encodeURIComponent(id)}/icon`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(body)
    },
    targetEnv
  );
}

beforeEach(async () => {
  await clearKv();
});

describe('Subscription Icon Coordinator & API (W2)', () => {
  it('declares capability in bootstrap and supports GET/PUT icon lifecycle with optimistic concurrency and idempotency', async () => {
    const cookie = await loginCookie();
    const sub = await createSub(cookie);

    const bootRes = await app.request(
      '/api/mobile/bootstrap',
      { headers: { Cookie: cookie } },
      env
    );
    expect(bootRes.status).toBe(200);
    const boot = await bootRes.json();
    expect(boot.data.capabilities.subscriptionIcons).toEqual({
      version: 1,
      catalog: 1,
      writable: true
    });
    const bootSub = boot.data.subscriptions.find((s) => s.id === sub.id);
    expect(bootSub.iconState.revision).toBe(0);
    expect(bootSub.iconState.resolved).toEqual({ mode: 'symbol', value: 'code', color: 'black' });

    // Validation errors: 428 missing revision, 422 invalid icon/null/v2/extra
    const noRev = await putIcon(cookie, sub.id, {
      mutationId: 'm-no-rev',
      icon: { v: 1, mode: 'symbol', value: 'cloud', color: 'blue' }
    });
    expect(noRev.status).toBe(428);

    for (const badIcon of [
      null,
      { v: 1, mode: 'symbol', value: 'cloud.fill', color: null },
      { v: 2, mode: 'auto', value: null, color: null },
      { v: 1, mode: 'character', value: 'Ab', color: null },
      { v: 1, mode: 'auto', value: null, color: null, extra: 1 }
    ]) {
      const badRes = await putIcon(cookie, sub.id, {
        expectedRevision: 0,
        mutationId: `m-bad-${Math.random()}`,
        icon: badIcon
      });
      expect(badRes.status).toBe(422);
    }

    // Two concurrent writers at revision 0 -> exactly one 200 (rev 1) and one 409 revision_conflict
    const [w1, w2] = await Promise.all([
      putIcon(cookie, sub.id, {
        expectedRevision: 0,
        mutationId: 'm-race-1',
        icon: { v: 1, mode: 'symbol', value: 'cloud', color: 'blue' }
      }),
      putIcon(cookie, sub.id, {
        expectedRevision: 0,
        mutationId: 'm-race-2',
        icon: { v: 1, mode: 'character', value: '云', color: 'purple' }
      })
    ]);
    const statuses = [w1.status, w2.status].sort();
    expect(statuses).toEqual([200, 409]);
    const conflictRes = w1.status === 409 ? w1 : w2;
    const conflictBody = await conflictRes.json();
    expect(conflictBody.code).toBe('revision_conflict');
    expect(conflictBody.current.revision).toBe(1);

    const winnerBody = await (w1.status === 200 ? w1 : w2).json();
    const winnerMutId = w1.status === 200 ? 'm-race-1' : 'm-race-2';
    const winnerIcon = winnerBody.iconState.icon;
    expect(winnerBody.iconState.revision).toBe(1);
    expect(conflictRes.headers.get('Cache-Control')).toBe('no-store');

    // Idempotent replay with identical mutationId & payload -> 200, revision stays 1
    const replay = await putIcon(cookie, sub.id, {
      expectedRevision: 0,
      mutationId: winnerMutId,
      icon: winnerIcon
    });
    expect(replay.status).toBe(200);
    const replayBody = await replay.json();
    expect(replayBody.iconState.revision).toBe(1);

    // Same mutationId with different payload -> 409 mutation_id_reused
    const reused = await putIcon(cookie, sub.id, {
      expectedRevision: 0,
      mutationId: winnerMutId,
      icon: { v: 1, mode: 'symbol', value: 'heart', color: 'red' }
    });
    expect(reused.status).toBe(409);
    expect((await reused.json()).code).toBe('mutation_id_reused');

    // Explicit business edit, renew, and toggle-status keep icon revision & strip iconState from KV
    const editRes = await app.request(
      `/api/subscriptions/${sub.id}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: 'GitHub Enterprise',
          expiryDate: '2027-02-01',
          iconState: { revision: 999, icon: { v: 1, mode: 'auto', value: null, color: null } },
          icon: { v: 1, mode: 'auto', value: null, color: null }
        })
      },
      env
    );
    expect(editRes.status).toBe(200);
    const kvRaw = await subRepo.getById(env, sub.id);
    expect(kvRaw.iconState).toBeUndefined();
    expect(kvRaw.icon).toBeUndefined();

    const renewRes = await app.request(
      `/api/subscriptions/${sub.id}/renew`,
      { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: '{}' },
      env
    );
    expect(renewRes.status).toBe(200);

    const toggleRes = await app.request(
      `/api/subscriptions/${sub.id}/toggle-status`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ isActive: false })
      },
      env
    );
    expect(toggleRes.status).toBe(200);

    const iconGet = await app.request(
      `/api/subscriptions/${sub.id}/icon`,
      { headers: { Cookie: cookie } },
      env
    );
    expect(iconGet.status).toBe(200);
    const iconGetBody = await iconGet.json();
    expect(iconGetBody.iconState.revision).toBe(1);
    expect(iconGetBody.iconState.icon).toEqual(winnerIcon);
  });

  it('batch-reads 500+ subscriptions cleanly across SQL chunks', async () => {
    const cookie = await loginCookie();
    const bulk = Array.from({ length: 510 }, (_, i) => ({
      id: `bulk-sub-${i}`,
      name: i % 2 === 0 ? `GitHub ${i}` : `Netflix ${i}`,
      expiryDate: '2027-03-01T00:00:00.000Z',
      amount: 10,
      currency: 'CNY',
      isActive: true,
      autoRenew: true,
      paymentHistory: []
    }));
    await subRepo.saveMany(env, bulk);

    const setRes = await putIcon(cookie, 'bulk-sub-509', {
      expectedRevision: 0,
      mutationId: 'm-bulk-509',
      icon: { v: 1, mode: 'symbol', value: 'sparkles', color: 'indigo' }
    });
    expect(setRes.status).toBe(200);

    const listRes = await app.request(
      '/api/subscriptions',
      { headers: { Cookie: cookie } },
      env
    );
    expect(listRes.status).toBe(200);
    const list = await listRes.json();
    expect(list).toHaveLength(510);
    const target = list.find((s) => s.id === 'bulk-sub-509');
    expect(target.iconState.revision).toBe(1);
    expect(target.iconState.icon).toEqual({ v: 1, mode: 'symbol', value: 'sparkles', color: 'indigo' });
    const untouched = list.find((s) => s.id === 'bulk-sub-0');
    expect(untouched.iconState.revision).toBe(0);
    expect(untouched.iconState.resolved).toEqual({ mode: 'symbol', value: 'code', color: 'black' });
  });

  it('batch-reads 5,000 subscriptions across SQL chunks without per-item fanout', async () => {
    const cookie = await loginCookie();
    const total = 5000;
    const bulk = Array.from({ length: total }, (_, i) => ({
      id: `stress-sub-${i}`,
      name: i % 3 === 0 ? `GitHub ${i}` : (i % 3 === 1 ? `Netflix ${i}` : `Cloud ${i}`),
      expiryDate: '2027-04-01T00:00:00.000Z',
      amount: 12,
      currency: 'CNY',
      isActive: true,
      autoRenew: true,
      paymentHistory: []
    }));
    await subRepo.saveMany(env, bulk);

    const targets = [
      { id: 'stress-sub-0', icon: { v: 1, mode: 'symbol', value: 'sparkles', color: 'indigo' } },
      { id: 'stress-sub-2499', icon: { v: 1, mode: 'character', value: '云', color: 'purple' } },
      { id: 'stress-sub-4999', icon: { v: 1, mode: 'symbol', value: 'music', color: 'green' } }
    ];
    for (const t of targets) {
      const r = await putIcon(cookie, t.id, {
        expectedRevision: 0,
        mutationId: `m-stress-${t.id}`,
        icon: t.icon
      });
      expect(r.status).toBe(200);
    }

    const t0 = Date.now();
    const listRes = await app.request('/api/subscriptions', { headers: { Cookie: cookie } }, env);
    const elapsedMs = Date.now() - t0;
    expect(listRes.status).toBe(200);
    const list = await listRes.json();
    expect(list).toHaveLength(total);
    for (const t of targets) {
      const item = list.find((s) => s.id === t.id);
      expect(item?.iconState?.revision).toBe(1);
      expect(item?.iconState?.icon).toEqual(t.icon);
    }
    const sampleAuto = list.find((s) => s.id === 'stress-sub-1');
    expect(sampleAuto?.iconState?.revision).toBe(0);
    expect(sampleAuto?.iconState?.resolved).toEqual({ mode: 'symbol', value: 'play', color: 'red' });
    console.log(`[I14-5000] batch-read 5000 subscriptions completed in ${elapsedMs}ms`);
  }, 60000);

  it('tombstones deleted subscriptions and unburies with higher revision on backup restore', async () => {
    const cookie = await loginCookie();
    const sub = await createSub(cookie, { name: 'Tombstone Sub' });

    const setRes = await putIcon(cookie, sub.id, {
      expectedRevision: 0,
      mutationId: 'm-tomb-1',
      icon: { v: 1, mode: 'symbol', value: 'server', color: 'blue' }
    });
    expect(setRes.status).toBe(200);

    const backupRes = await app.request('/api/backup', { headers: { Cookie: cookie } }, env);
    expect(backupRes.status).toBe(200);
    const backup = await backupRes.json();
    expect(backup.subscriptionIconsV1).toEqual([
      { subscriptionId: sub.id, icon: { v: 1, mode: 'symbol', value: 'server', color: 'blue' } }
    ]);
    // Must strip revision & resolved from backup
    expect(backup.subscriptionIconsV1[0].revision).toBeUndefined();
    expect(backup.subscriptionIconsV1[0].resolved).toBeUndefined();

    const delRes = await app.request(
      `/api/subscriptions/${sub.id}`,
      { method: 'DELETE', headers: { Cookie: cookie } },
      env
    );
    expect(delRes.status).toBe(200);

    // Direct DO write against tombstoned ID must return 409 subscription_deleted
    const stub = env.ICON_COORDINATOR.get(env.ICON_COORDINATOR.idFromName('primary'));
    const staleWrite = await stub.fetch('https://icon-coordinator.internal/put', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: sub.id,
        expectedRevision: 1,
        mutationId: 'm-stale-after-del',
        icon: { v: 1, mode: 'symbol', value: 'heart', color: 'red' }
      })
    });
    expect(staleWrite.status).toBe(409);
    expect((await staleWrite.json()).code).toBe('subscription_deleted');

    // Restore same ID -> lifts tombstone with revision strictly > 2 (prior rev=1, tombstone rev=2, restored rev=3)
    const restoreRes = await app.request(
      '/api/restore',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ backup, mode: 'merge' })
      },
      env
    );
    expect(restoreRes.status).toBe(200);
    const restoreBody = await restoreRes.json();
    expect(restoreBody.stats.icons.applied).toBe(1);

    const afterGet = await app.request(
      `/api/subscriptions/${sub.id}/icon`,
      { headers: { Cookie: cookie } },
      env
    );
    expect(afterGet.status).toBe(200);
    const afterBody = await afterGet.json();
    expect(afterBody.iconState.revision).toBeGreaterThan(2);
    expect(afterBody.iconState.icon).toEqual({ v: 1, mode: 'symbol', value: 'server', color: 'blue' });
  });

  it('pre-validates backup icons with zero business writes and supports replace/merge/legacy semantics', async () => {
    const cookie = await loginCookie();
    const s1 = await createSub(cookie, { name: 'Alpha' });
    const s2 = await createSub(cookie, { name: 'Beta' });

    await putIcon(cookie, s1.id, {
      expectedRevision: 0,
      mutationId: 'm-alpha-1',
      icon: { v: 1, mode: 'symbol', value: 'music', color: 'green' }
    });
    // Explicit reset on s2 -> rev=1, must be exported in subscriptionIconsV1
    await putIcon(cookie, s2.id, {
      expectedRevision: 0,
      mutationId: 'm-beta-1',
      icon: { v: 1, mode: 'symbol', value: 'play', color: 'red' }
    });
    await putIcon(cookie, s2.id, {
      expectedRevision: 1,
      mutationId: 'm-beta-reset',
      icon: { v: 1, mode: 'auto', value: null, color: null }
    });

    const expRes = await app.request('/api/backup', { headers: { Cookie: cookie } }, env);
    const exported = await expRes.json();
    expect(exported.subscriptionIconsV1).toHaveLength(2);

    // Invalid orphan icon -> 422 and zero business writes
    const badBackup = {
      ...exported,
      subscriptions: [
        ...exported.subscriptions,
        {
          id: 'should-not-exist',
          name: 'Ghost',
          expiryDate: '2027-04-01T00:00:00.000Z',
          amount: 5,
          currency: 'CNY'
        }
      ],
      subscriptionIconsV1: [
        { subscriptionId: 'non-existent-orphan', icon: { v: 1, mode: 'auto', value: null, color: null } }
      ]
    };
    const badRestore = await app.request(
      '/api/restore',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ backup: badBackup, mode: 'merge' })
      },
      env
    );
    expect(badRestore.status).toBe(422);
    expect(await subRepo.getById(env, 'should-not-exist')).toBeNull();

    // Legacy backup without subscriptionIconsV1 preserves existing icon states
    const legacyBackup = { ...exported };
    delete legacyBackup.subscriptionIconsV1;
    const legacyRestore = await app.request(
      '/api/restore',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ backup: legacyBackup, mode: 'replace' })
      },
      env
    );
    expect(legacyRestore.status).toBe(200);
    const s1After = await (
      await app.request(`/api/subscriptions/${s1.id}/icon`, { headers: { Cookie: cookie } }, env)
    ).json();
    expect(s1After.iconState.icon).toEqual({ v: 1, mode: 'symbol', value: 'music', color: 'green' });
  });

  it('degrades gracefully when ICON_COORDINATOR binding is missing', async () => {
    const noIconEnv = { ...env, ICON_COORDINATOR: undefined };
    const cookie = await loginCookie(noIconEnv);
    const sub = await createSub(cookie);

    const boot = await (
      await app.request('/api/mobile/bootstrap', { headers: { Cookie: cookie } }, noIconEnv)
    ).json();
    expect(boot.data.capabilities.subscriptionIcons).toEqual({
      version: 1,
      catalog: 1,
      writable: false,
      unavailable: true
    });

    const putRes = await putIcon(
      cookie,
      sub.id,
      {
        expectedRevision: 0,
        mutationId: 'm-unavail',
        icon: { v: 1, mode: 'symbol', value: 'cloud', color: 'blue' }
      },
      noIconEnv
    );
    expect(putRes.status).toBe(503);
  });

  it('degrades gracefully when icon batch-read times out without blocking list or bootstrap', async () => {
    const cookie = await loginCookie();
    const sub = await createSub(cookie, { name: 'SlowIcon Sub' });

    const slowEnv = {
      ...env,
      ICON_COORDINATOR_TIMEOUT_MS: '50',
      ICON_COORDINATOR: {
        idFromName: () => 'primary',
        get: () => ({
          fetch: async (_url, init) => {
            await new Promise((resolve, reject) => {
              const t = setTimeout(resolve, 600);
              if (init?.signal) {
                init.signal.addEventListener('abort', () => {
                  clearTimeout(t);
                  reject(new Error('aborted'));
                }, { once: true });
              }
            });
            return new Response(JSON.stringify({ success: true, states: {} }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            });
          }
        })
      }
    };

    const start = Date.now();
    const bootRes = await app.request('/api/mobile/bootstrap', { headers: { Cookie: cookie } }, slowEnv);
    const elapsedMs = Date.now() - start;
    expect(bootRes.status).toBe(200);
    expect(elapsedMs).toBeLessThan(450);

    const boot = await bootRes.json();
    expect(boot.data.capabilities.subscriptionIcons).toEqual({
      version: 1,
      catalog: 1,
      writable: false,
      unavailable: true
    });
    const found = boot.data.subscriptions.find((s) => s.id === sub.id);
    expect(found).toBeDefined();
    expect(found.name).toBe('SlowIcon Sub');
    expect(found.iconState).toBeUndefined();

    const listRes = await app.request('/api/subscriptions', { headers: { Cookie: cookie } }, slowEnv);
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.data?.some((s) => s.id === sub.id) || listBody.some?.((s) => s.id === sub.id)).toBe(true);

    const getIconRes = await app.request(`/api/subscriptions/${sub.id}/icon`, { headers: { Cookie: cookie } }, slowEnv);
    expect(getIconRes.status).toBe(503);
    expect((await getIconRes.json()).code).toBe('icons_unavailable');
  });

  it('isolates DO storage exceptions and HTTP 500 errors without corrupting subscription reads or CRUD', async () => {
    const cookie = await loginCookie();
    const sub = await createSub(cookie, { name: 'FaultIsolated Sub' });

    const throwingEnv = {
      ...env,
      ICON_COORDINATOR: {
        idFromName: () => 'primary',
        get: () => ({
          fetch: async () => {
            throw new Error('DO storage fault: sqlite busy');
          }
        })
      }
    };

    const http500Env = {
      ...env,
      ICON_COORDINATOR: {
        idFromName: () => 'primary',
        get: () => ({
          fetch: async () => new Response(JSON.stringify({ success: false, message: 'internal error' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' }
          })
        })
      }
    };

    for (const faultEnv of [throwingEnv, http500Env]) {
      const bootRes = await app.request('/api/mobile/bootstrap', { headers: { Cookie: cookie } }, faultEnv);
      expect(bootRes.status).toBe(200);
      const boot = await bootRes.json();
      expect(boot.data.capabilities.subscriptionIcons).toEqual({
        version: 1,
        catalog: 1,
        writable: false,
        unavailable: true
      });
      const found = boot.data.subscriptions.find((s) => s.id === sub.id);
      expect(found?.name).toBe('FaultIsolated Sub');
      expect(found?.iconState).toBeUndefined();

      const getIconRes = await app.request(`/api/subscriptions/${sub.id}/icon`, { headers: { Cookie: cookie } }, faultEnv);
      expect(getIconRes.status).toBe(503);
      expect((await getIconRes.json()).code).toBe('icons_unavailable');

      const putIconRes = await putIcon(
        cookie,
        sub.id,
        {
          expectedRevision: 0,
          mutationId: 'm-fault-write',
          icon: { v: 1, mode: 'symbol', value: 'cloud', color: 'blue' }
        },
        faultEnv
      );
      expect(putIconRes.status).toBe(503);
      expect((await putIconRes.json()).code).toBe('icons_unavailable');
    }

    // Standard KV subscription CRUD remains healthy while DO throws
    const createRes = await app.request(
      '/api/subscriptions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: 'DuringFault CRUD',
          customType: 'dev',
          category: '工具',
          expiryDate: '2027-05-01',
          amount: 15,
          currency: 'CNY'
        })
      },
      throwingEnv
    );
    expect(createRes.status).toBe(201);
    const createdId = (await createRes.json()).subscription.id;
    expect(await subRepo.getById(throwingEnv, createdId)).not.toBeNull();

    const updateRes = await app.request(
      `/api/subscriptions/${createdId}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'DuringFault Updated', expiryDate: '2027-05-01' })
      },
      throwingEnv
    );
    expect(updateRes.status).toBe(200);
    expect((await subRepo.getById(throwingEnv, createdId)).name).toBe('DuringFault Updated');

    const deleteRes = await app.request(
      `/api/subscriptions/${createdId}`,
      { method: 'DELETE', headers: { Cookie: cookie } },
      throwingEnv
    );
    expect(deleteRes.status).toBe(200);
    expect(await subRepo.getById(throwingEnv, createdId)).toBeNull();
  });
});
