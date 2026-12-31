// @ts-check
/**
 * SubscriptionLifecycle DO 仓储封装。
 * 绝不吞掉协调器读故障：一旦绑定存在且 RPC 失败，返回 ok:false 由调用方 fail-closed。
 */

const DEFAULT_INSTANCE = 'default';

function getStub(env) {
  const ns = env?.SUBSCRIPTION_LIFECYCLE;
  if (!ns || typeof ns.idFromName !== 'function') return null;
  const instanceName = (typeof env?.LIFECYCLE_INSTANCE === 'string' && env.LIFECYCLE_INSTANCE.trim()) || DEFAULT_INSTANCE;
  return { stub: ns.get(ns.idFromName(instanceName)), instance: instanceName };
}

async function callLifecycle(env, path, payload = {}) {
  const handle = getStub(env);
  if (!handle) {
    return { bound: false, ok: false, status: 503, code: 'AUTOMATION_UNAVAILABLE', message: '生命周期协调器未绑定' };
  }
  try {
    const res = await handle.stub.fetch(`https://lifecycle.internal${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instance: handle.instance, ...payload })
    });
    const data = await res.json().catch(() => ({}));
    return {
      bound: true,
      ok: res.ok && data?.success !== false,
      status: res.status,
      ...data
    };
  } catch (err) {
    console.error('[lifecycle-repo] RPC 失败:', path, err);
    return {
      bound: true,
      ok: false,
      status: 503,
      code: 'AUTOMATION_UNAVAILABLE',
      message: '生命周期存储暂不可用'
    };
  }
}

export function isModesV1Enabled(env) {
  return env?.MODES_V1_ENABLED !== 'false';
}

export function isModesAutomationEnabled(env) {
  return env?.MODES_AUTOMATION_ENABLED === 'true';
}

export function isModesPurgeEnabled(env) {
  return env?.MODES_PURGE_ENABLED === 'true';
}

export async function getLifecycleStatus(env) {
  return callLifecycle(env, '/status');
}

export async function getLifecycleRecord(env, id) {
  return callLifecycle(env, '/get', { id });
}

export async function listAllLifecycleRecords(env) {
  return callLifecycle(env, '/list-all');
}

export async function listLifecycleHistory(env, params) {
  return callLifecycle(env, '/list-history', params);
}

export async function upsertLifecycleRecord(env, params) {
  return callLifecycle(env, '/upsert', params);
}

export async function transitionLifecycleRecord(env, params) {
  return callLifecycle(env, '/transition', params);
}

export async function restoreLifecycleRecord(env, params) {
  return callLifecycle(env, '/restore', params);
}

export async function getDueLifecycleCandidates(env, params) {
  return callLifecycle(env, '/due-candidates', params);
}

export async function listLifecycleLedger(env) {
  return callLifecycle(env, '/list-ledger');
}

export async function listPendingLifecycleOutbox(env) {
  return callLifecycle(env, '/outbox-pending');
}

export async function ackLifecycleOutbox(env, params) {
  return callLifecycle(env, '/outbox-ack', params);
}

export async function exportLifecycleData(env) {
  return callLifecycle(env, '/export-all');
}

export async function importLifecycleData(env, params) {
  return callLifecycle(env, '/import-staged', params);
}

export async function hardDeleteLifecycleRecord(env, id) {
  return callLifecycle(env, '/delete-hard', { id });
}
