#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const PORT = 18787;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const WEB_DIR = path.resolve(import.meta.dirname, '..');
const OUT_LOG = process.argv[2] || path.resolve(WEB_DIR, '..', 'SubsTracker-Android-R2', 'docs', 'android-r2', 'three-client-interop-log.txt');
const TEMP_PERSIST = fs.mkdtempSync(path.join(os.tmpdir(), 'substracker-r2-interop-'));

const lines = [];
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  lines.push(line);
}

async function waitForServer(timeoutMs = 30000) {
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
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, json, text };
}

async function main() {
  log(`Starting isolated local Worker on ${BASE_URL} (persist=${TEMP_PERSIST})`);
  const wranglerCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const child = spawn(
    wranglerCmd,
    [
      'wrangler',
      'dev',
      '--local',
      '--port',
      String(PORT),
      '--persist-to',
      TEMP_PERSIST,
      '--var',
      'REQUIRE_COORDINATORS:true',
      '--var',
      'SCHEDULER_ENABLED:false',
      '--show-interactive-dev-session=false'
    ],
    {
      cwd: WEB_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
      env: { ...process.env, CI: '1' }
    }
  );

  let stderrTail = '';
  child.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-2000);
  });

  try {
    await waitForServer(45000);
    log('Local isolated Worker is READY');

    // Login Web (Cookie), Android (Bearer), iOS (Bearer)
    const webLogin = await req('/api/login', {
      method: 'POST',
      body: { username: 'admin', password: 'password' }
    });
    assert.equal(webLogin.status, 200, `web login failed: ${webLogin.text}`);
    const webCookie = (webLogin.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(webCookie, 'expected session cookie');
    const webAuth = { Cookie: webCookie };

    const androidLogin = await req('/api/login', {
      method: 'POST',
      body: { username: 'admin', password: 'password', returnToken: true }
    });
    assert.equal(androidLogin.status, 200, `android login failed: ${androidLogin.text}`);
    assert.ok(androidLogin.json?.token, `expected android bearer token: ${androidLogin.text}`);
    const androidAuth = { Authorization: `Bearer ${androidLogin.json.token}` };

    const iosLogin = await req('/api/login', {
      method: 'POST',
      body: { username: 'admin', password: 'password', returnToken: true }
    });
    assert.equal(iosLogin.status, 200, `ios login failed: ${iosLogin.text}`);
    assert.ok(iosLogin.json?.token, `expected ios bearer token: ${iosLogin.text}`);
    const iosAuth = { Authorization: `Bearer ${iosLogin.json.token}` };
    log('Authenticated Web (Cookie), Android (Bearer), iOS (Bearer)');

    // Create test subscription
    const created = await req('/api/subscriptions', {
      method: 'POST',
      headers: webAuth,
      body: {
        name: 'Interop Service',
        customType: 'cloud',
        category: '工具',
        expiryDate: '2027-06-01',
        amount: 25,
        currency: 'CNY',
        isActive: true
      }
    });
    assert.equal(created.status, 201, `create failed: ${created.text}`);
    const subId = created.json.subscription.id;
    log(`Created synthetic subscription id=${subId}`);

    const getIcon = async (auth) => {
      const r = await req(`/api/subscriptions/${encodeURIComponent(subId)}/icon`, { headers: auth });
      assert.equal(r.status, 200, `getIcon failed: ${r.text}`);
      return r.json.iconState;
    };
    const putIcon = async (auth, expectedRevision, mutationId, icon) =>
      req(`/api/subscriptions/${encodeURIComponent(subId)}/icon`, {
        method: 'PUT',
        headers: auth,
        body: { expectedRevision, mutationId, icon }
      });

    // Direction 1 & 2: Web -> Android, Web -> iOS
    const wIcon = { v: 1, mode: 'symbol', value: 'cloud', color: 'blue' };
    const rWeb = await putIcon(webAuth, 0, 'm-web-1', wIcon);
    assert.equal(rWeb.status, 200, `web putIcon failed: ${rWeb.text}`);
    assert.equal(rWeb.json.iconState.revision, 1);
    const aRead1 = await getIcon(androidAuth);
    const iRead1 = await getIcon(iosAuth);
    assert.deepEqual(aRead1.icon, wIcon);
    assert.deepEqual(iRead1.icon, wIcon);
    assert.equal(aRead1.revision, 1);
    assert.equal(iRead1.revision, 1);
    log('PASS Direction 1 & 2: Web -> Android (rev=1 cloud/blue), Web -> iOS (rev=1 cloud/blue)');

    // Concurrent conflict: Android vs iOS both write expectedRevision=1
    const aIcon = { v: 1, mode: 'character', value: '云', color: 'purple' };
    const iIcon = { v: 1, mode: 'symbol', value: 'music', color: 'green' };
    const [raceA, raceI] = await Promise.all([
      putIcon(androidAuth, 1, 'm-android-race', aIcon),
      putIcon(iosAuth, 1, 'm-ios-race', iIcon)
    ]);
    assert.deepEqual([raceA.status, raceI.status].sort(), [200, 409]);
    const winner = raceA.status === 200 ? { name: 'Android', res: raceA, icon: aIcon, mut: 'm-android-race' } : { name: 'iOS', res: raceI, icon: iIcon, mut: 'm-ios-race' };
    const loser = raceA.status === 409 ? { name: 'Android', res: raceA, icon: aIcon, auth: androidAuth } : { name: 'iOS', res: raceI, icon: iIcon, auth: iosAuth };
    assert.equal(winner.res.json.iconState.revision, 2);
    assert.equal(loser.res.json.code, 'revision_conflict');
    assert.equal(loser.res.json.current.revision, 2);
    log(`PASS Concurrent 409: ${winner.name} won rev=2, ${loser.name} received 409 revision_conflict`);

    // Direction 3 & 4: Verify loser can explicitly overwrite with rev=2 -> rev=3 and third party reads rev=3
    const ov = await putIcon(loser.auth, 2, 'm-overwrite-3', loser.icon);
    assert.equal(ov.status, 200);
    assert.equal(ov.json.iconState.revision, 3);
    assert.deepEqual((await getIcon(webAuth)).icon, loser.icon);
    assert.deepEqual((await getIcon(androidAuth)).icon, loser.icon);
    assert.deepEqual((await getIcon(iosAuth)).icon, loser.icon);
    log(`PASS Direction 3 & 4: ${loser.name} explicit overwrite -> rev=3, all 3 clients converged`);

    // Idempotent replay + mutation_id_reused 409
    const replay = await putIcon(loser.auth, 2, 'm-overwrite-3', loser.icon);
    assert.equal(replay.status, 200);
    assert.equal(replay.json.iconState.revision, 3);
    const reused = await putIcon(loser.auth, 2, 'm-overwrite-3', { v: 1, mode: 'symbol', value: 'heart', color: 'red' });
    assert.equal(reused.status, 409);
    assert.equal(reused.json.code, 'mutation_id_reused');
    log('PASS Idempotent replay (rev stays 3) + mutation_id_reused 409');

    // Direction 5 & 6: iOS resets to auto -> rev=4 > 0, Web & Android see auto
    const reset = await putIcon(iosAuth, 3, 'm-ios-reset-4', { v: 1, mode: 'auto', value: null, color: null });
    assert.equal(reset.status, 200);
    assert.equal(reset.json.iconState.revision, 4);
    assert.equal(reset.json.iconState.icon.mode, 'auto');
    const wAfterReset = await getIcon(webAuth);
    const aAfterReset = await getIcon(androidAuth);
    assert.equal(wAfterReset.revision, 4);
    assert.equal(aAfterReset.revision, 4);
    assert.equal(wAfterReset.icon.mode, 'auto');
    assert.equal(aAfterReset.icon.mode, 'auto');
    log('PASS Direction 5 & 6: iOS reset -> Web & Android (rev=4 auto)');

    // Interleaved business edit, renew, toggle-status must NOT bump/lose icon revision
    const edit = await req(`/api/subscriptions/${subId}`, {
      method: 'PUT',
      headers: androidAuth,
      body: { name: 'Interop Renamed', expiryDate: '2027-06-01', iconState: { revision: 999 } }
    });
    assert.equal(edit.status, 200);
    const renew = await req(`/api/subscriptions/${subId}/renew`, { method: 'POST', headers: webAuth, body: {} });
    assert.equal(renew.status, 200);
    const toggle = await req(`/api/subscriptions/${subId}/toggle-status`, { method: 'POST', headers: iosAuth, body: { isActive: false } });
    assert.equal(toggle.status, 200);
    assert.equal((await getIcon(webAuth)).revision, 4);
    log('PASS Interleaved edit/renew/toggle preserved icon revision=4');

    // Delete & tombstone rejects stale write
    const del = await req(`/api/subscriptions/${subId}`, { method: 'DELETE', headers: webAuth });
    assert.equal(del.status, 200);
    const afterDel = await putIcon(androidAuth, 4, 'm-stale-del', { v: 1, mode: 'symbol', value: 'play', color: 'red' });
    assert.ok([404, 409].includes(afterDel.status), `expected 404/409 after delete, got ${afterDel.status}`);
    log(`PASS Delete tombstone rejected stale write (${afterDel.status} ${afterDel.json?.code || afterDel.json?.message || 'deleted'})`);

    log('ALL THREE-CLIENT SIX-DIRECTION CHECKS PASSED!');
  } catch (err) {
    log(`FAILED: ${err.stack || err}`);
    if (stderrTail) log(`Worker stderr tail:\n${stderrTail}`);
    process.exitCode = 1;
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 800));
    try {
      fs.rmSync(TEMP_PERSIST, { recursive: true, force: true });
    } catch {}
    fs.mkdirSync(path.dirname(OUT_LOG), { recursive: true });
    fs.writeFileSync(OUT_LOG, lines.join('\n') + '\n', 'utf-8');
  }
}

main();
