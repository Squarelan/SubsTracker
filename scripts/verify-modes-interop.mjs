#!/usr/bin/env node
// @ts-check
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const PORT = 18788;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const WEB_DIR = path.resolve(import.meta.dirname, '..');
const OUT_LOG = process.argv[2] || path.resolve(WEB_DIR, 'docs', 'subscription-modes', 'interop-log.txt');
const TEMP_PERSIST = fs.mkdtempSync(path.join(os.tmpdir(), 'substracker-modes-interop-'));
const V1 = { 'X-SubsTracker-Modes': '1' };

const lines = [];
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  lines.push(line);
}

async function waitForServer(timeoutMs = 35000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${BASE_URL}/api/health`);
      if (r.ok || r.status === 404 || r.status === 401) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error('Local isolated Worker did not become ready in time');
}

function startWorker(vars) {
  const wranglerCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const args = [
    'wrangler',
    'dev',
    '--local',
    '--ip',
    '127.0.0.1',
    '--port',
    String(PORT),
    '--persist-to',
    TEMP_PERSIST,
    '--var',
    'REQUIRE_COORDINATORS:true',
    '--var',
    'SCHEDULER_ENABLED:false',
    ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}:${v}`]),
    '--show-interactive-dev-session=false'
  ];
  const child = spawn(wranglerCmd, args, {
    cwd: WEB_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: process.platform === 'win32',
    env: { ...process.env, CI: '1' }
  });
  let tail = '';
  child.stderr.on('data', (c) => { tail = (tail + c.toString()).slice(-1500); });
  child.stdout.on('data', (c) => { tail = (tail + c.toString()).slice(-1500); });
  return { child, getTail: () => tail };
}

async function stopWorker(proc) {
  if (!proc?.child) return;
  try {
    if (process.platform === 'win32' && proc.child.pid) {
      spawn('taskkill', ['/PID', String(proc.child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      proc.child.kill('SIGTERM');
    }
  } catch {}
  await new Promise((r) => setTimeout(r, 1800));
}

async function req(urlPath, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(`${BASE_URL}${urlPath}`, {
    method,
    headers: {
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, json, text };
}

async function loginAll() {
  const webLogin = await req('/api/login', {
    method: 'POST',
    body: { username: 'admin', password: 'password' }
  });
  assert.equal(webLogin.status, 200, `web login failed: ${webLogin.text}`);
  const webCookie = (webLogin.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(webCookie, `expected session cookie: ${webLogin.text}`);

  const androidLogin = await req('/api/login', {
    method: 'POST',
    body: { username: 'admin', password: 'password', returnToken: true }
  });
  assert.ok(androidLogin.json?.token, `expected android token: ${androidLogin.text}`);

  const iosLogin = await req('/api/login', {
    method: 'POST',
    body: { username: 'admin', password: 'password', returnToken: true }
  });
  assert.ok(iosLogin.json?.token, `expected ios token: ${iosLogin.text}`);

  return {
    webAuth: { Cookie: webCookie },
    androidAuth: { Authorization: `Bearer ${androidLogin.json.token}` },
    iosAuth: { Authorization: `Bearer ${iosLogin.json.token}` }
  };
}

async function main() {
  fs.mkdirSync(path.dirname(OUT_LOG), { recursive: true });
  log(`Starting Phase 1 (MODES_V1=true, AUTOMATION=true, PURGE=true) persist=${TEMP_PERSIST}`);
  let worker = startWorker({
    MODES_V1_ENABLED: 'true',
    MODES_AUTOMATION_ENABLED: 'true',
    MODES_PURGE_ENABLED: 'true'
  });

  try {
    await waitForServer();
    const { webAuth, androidAuth, iosAuth } = await loginAll();
    log('Authenticated Web (Cookie), Android (Bearer), iOS (Bearer)');

    const boot = await req('/api/mobile/bootstrap', { headers: { ...androidAuth, ...V1 } });
    assert.equal(boot.status, 200);
    const cap = boot.json?.data?.capabilities?.subscriptionModes;
    assert.ok(cap && cap.version >= 1, `missing subscriptionModes capability: ${boot.text}`);
    log(`Capability verified: ${JSON.stringify(cap)}`);

    const today = new Date().toISOString().slice(0, 10);
    const onceExpiry = new Date(Date.now() + 5 * 86400_000).toISOString().slice(0, 10);
    const cycleExpiry = new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10);

    // 1) Web creates once(¥12, deleteConfirmed:true) + lifetime(¥299) + cycle(¥10)
    const webOnce = await req('/api/subscriptions', {
      method: 'POST',
      headers: { ...webAuth, ...V1 },
      body: {
        name: 'Web流量券',
        subscriptionMode: 'once',
        startDate: today,
        expiryDate: onceExpiry,
        expiryAction: 'delete',
        retentionDays: 7,
        deleteConfirmed: true,
        amount: 12,
        currency: 'CNY',
        mutationId: `web-once-${Date.now()}`
      }
    });
    assert.equal(webOnce.status, 201, `webOnce failed: ${webOnce.text}`);
    const onceId = webOnce.json.subscription.id;

    const webLife = await req('/api/subscriptions', {
      method: 'POST',
      headers: { ...webAuth, ...V1 },
      body: {
        name: 'Web买断工具',
        subscriptionMode: 'lifetime',
        startDate: today,
        expiryDate: null,
        amount: 299,
        currency: 'CNY',
        reminderRules: [],
        mutationId: `web-life-${Date.now()}`
      }
    });
    assert.equal(webLife.status, 201, `webLife failed: ${webLife.text}`);
    const lifeId = webLife.json.subscription.id;

    const webCycle = await req('/api/subscriptions', {
      method: 'POST',
      headers: { ...webAuth, ...V1 },
      body: {
        name: 'Web月付',
        subscriptionMode: 'cycle',
        startDate: today,
        expiryDate: cycleExpiry,
        periodValue: 1,
        periodUnit: 'month',
        autoRenew: true,
        amount: 10,
        currency: 'CNY',
        mutationId: `web-cyc-${Date.now()}`
      }
    });
    assert.equal(webCycle.status, 201, `webCycle failed: ${webCycle.text}`);
    log(`Created once=${onceId} (¥12), lifetime=${lifeId} (¥299), cycle=${webCycle.json.subscription.id} (¥10)`);

    // 2) Verify Android & iOS read identical fields + dashboard spend
    const androidStats = await req('/api/dashboard/stats', { headers: { ...androidAuth, ...V1 } });
    assert.equal(androidStats.status, 200);
    const d = androidStats.json.data;
    assert.equal(Math.round(d.monthlyExpense.amount), 321, `expected actual=321, got ${d.monthlyExpense.amount}`);
    assert.equal(Math.round(d.recurringExpense.monthly), 10, `expected recurring=10, got ${d.recurringExpense.monthly}`);
    assert.equal(d.upcomingRenewals.some((u) => u.subscriptionId === lifeId), false, 'lifetime excluded from upcoming');
    assert.equal(d.upcomingRenewals.some((u) => u.subscriptionId === onceId), true, 'once included in upcoming');
    log(`Dashboard verified: monthlyPaid=${d.monthlyExpense.amount}, recurringMonthly=${d.recurringExpense.monthly}, upcomingCount=${d.upcomingRenewals.length}`);

    // 3) Legacy client without X-SubsTracker-Modes gets 409 CLIENT_UPGRADE_REQUIRED
    const legacy = await req(`/api/subscriptions/${onceId}`, {
      method: 'PUT',
      headers: webAuth,
      body: { name: 'LegacyOverwrite' }
    });
    assert.equal(legacy.status, 409, `legacy expected 409, got ${legacy.status} ${legacy.text}`);
    assert.equal(legacy.json?.code, 'CLIENT_UPGRADE_REQUIRED');
    log('Legacy client guard PASS: 409 CLIENT_UPGRADE_REQUIRED');

    // 4) Android updates once to archive (and verifies stale revision conflict)
    const stale = await req(`/api/subscriptions/${onceId}`, {
      method: 'PUT',
      headers: { ...androidAuth, ...V1 },
      body: { expiryAction: 'archive', expectedRevision: 999 }
    });
    assert.equal(stale.status, 409, `stale rev expected 409, got ${stale.status}`);
    const androidArch = await req(`/api/subscriptions/${onceId}`, {
      method: 'PUT',
      headers: { ...androidAuth, ...V1 },
      body: { expiryAction: 'archive', expectedRevision: webOnce.json.subscription.revision }
    });
    assert.equal(androidArch.status, 200, `android update failed: ${androidArch.text}`);
    assert.equal(androidArch.json.subscription.expiryAction, 'archive');
    log('Android once -> archive update & stale rev 409 PASS');

    // 5) iOS verifies updated field, cannot renew once/lifetime
    const iosRead = await req(`/api/subscriptions/${onceId}`, { headers: { ...iosAuth, ...V1 } });
    assert.equal(iosRead.status, 200);
    assert.equal(iosRead.json.expiryAction, 'archive');
    assert.equal(iosRead.json.canRenew, false);
    const denyRenewOnce = await req(`/api/subscriptions/${onceId}/renew`, {
      method: 'POST',
      headers: { ...iosAuth, ...V1 },
      body: { periodMultiplier: 1 }
    });
    assert.equal(denyRenewOnce.status, 409, `once renew expected 409, got ${denyRenewOnce.status}`);
    assert.equal(denyRenewOnce.json?.code, 'MODE_NOT_RENEWABLE');
    const denyRenewLife = await req(`/api/subscriptions/${lifeId}/renew`, {
      method: 'POST',
      headers: { ...iosAuth, ...V1 },
      body: { periodMultiplier: 1 }
    });
    assert.equal(denyRenewLife.status, 409, `lifetime renew expected 409, got ${denyRenewLife.status}`);
    assert.equal(denyRenewLife.json?.code, 'MODE_NOT_RENEWABLE');
    log('iOS read & renew denial (409 MODE_NOT_RENEWABLE for once/lifetime) PASS');

    // 6) Verify backup export contains subscriptionLifecycleV1
    const backup = await req('/api/backup', { headers: { ...webAuth, ...V1 } });
    assert.equal(backup.status, 200);
    assert.ok(backup.json?.subscriptionLifecycleV1, 'backup must include subscriptionLifecycleV1');
    log('Backup subscriptionLifecycleV1 export PASS');

    // 7) Verify history endpoint accessible
    const hist = await req('/api/subscription-history?state=archived', { headers: { ...iosAuth, ...V1 } });
    assert.equal(hist.status, 200);
    log('History endpoint GET PASS');
  } finally {
    await stopWorker(worker);
  }

  // Phase 2: Rollback switch drill on SAME TEMP_PERSIST
  log('Starting Phase 2 (Rollback: MODES_V1=false, AUTOMATION=false, PURGE=false)');
  worker = startWorker({
    MODES_V1_ENABLED: 'false',
    MODES_AUTOMATION_ENABLED: 'false',
    MODES_PURGE_ENABLED: 'false'
  });
  try {
    await waitForServer();
    const { webAuth } = await loginAll();
    const list = await req('/api/subscriptions', { headers: { ...webAuth, ...V1 } });
    assert.equal(list.status, 200);
    const subs = Array.isArray(list.json) ? list.json : [];
    const life = subs.find((s) => s.subscriptionMode === 'lifetime');
    assert.ok(life && life.expiryDate === null, 'rollback: lifetime must remain readable with null expiryDate');
    const hist = await req('/api/subscription-history?state=archived', { headers: { ...webAuth, ...V1 } });
    assert.equal(hist.status, 200, 'rollback: history endpoint must remain readable');
    const frozen = await req('/api/subscriptions', {
      method: 'POST',
      headers: { ...webAuth, ...V1 },
      body: { name: 'FrozenCreate', subscriptionMode: 'once', expiryDate: '2027-02-01' }
    });
    assert.equal(frozen.status, 503, `rollback: expected 503 when V1 disabled, got ${frozen.status} ${frozen.text}`);
    log('Rollback drill PASS: compat read ok, history ok, new mode write frozen (503)');
  } finally {
    await stopWorker(worker);
    fs.rmSync(TEMP_PERSIST, { recursive: true, force: true });
    fs.writeFileSync(OUT_LOG, lines.join('\n') + '\n', 'utf8');
  }
}

main().catch((err) => {
  log(`FAIL: ${err?.stack || err}`);
  try {
    fs.mkdirSync(path.dirname(OUT_LOG), { recursive: true });
    fs.writeFileSync(OUT_LOG, lines.join('\n') + '\n', 'utf8');
  } catch {}
  try { fs.rmSync(TEMP_PERSIST, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
