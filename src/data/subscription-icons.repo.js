import {
  DEFAULT_SUBSCRIPTION_ICON,
  resolveSubscriptionIcon,
} from '../core/subscription-icon.js';

const BATCH_FETCH_LIMIT = 400;
const DO_INSTANCE_NAME = 'primary';
const DEFAULT_COORDINATOR_TIMEOUT_MS = 8000;

function resolveCoordinatorTimeoutMs(env) {
  const raw = env?.ICON_COORDINATOR_TIMEOUT_MS;
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_COORDINATOR_TIMEOUT_MS;
  }
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_COORDINATOR_TIMEOUT_MS;
  }
  return Math.min(30000, Math.max(50, parsed));
}

function getIconCoordinatorStub(env) {
  if (!env?.ICON_COORDINATOR || env?.SUBSCRIPTION_ICONS_ENABLED === 'false') {
    return null;
  }
  const id = env.ICON_COORDINATOR.idFromName(DO_INSTANCE_NAME);
  return env.ICON_COORDINATOR.get(id);
}

/**
 * 获取当前实例的图标能力声明。
 * @param {any} env
 */
export function getIconCapability(env) {
  if (!getIconCoordinatorStub(env)) {
    return {
      version: 1,
      catalog: 1,
      writable: false,
      unavailable: true,
    };
  }
  return {
    version: 1,
    catalog: 1,
    writable: true,
  };
}

async function callCoordinator(stub, path, body, timeoutMs = DEFAULT_COORDINATOR_TIMEOUT_MS) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const fetchPromise = (async () => {
    const response = await stub.fetch(`https://icon-coordinator.internal${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      ...(controller ? { signal: controller.signal } : {}),
    });
    const data = await response.json();
    return { status: response.status, data };
  })();
  // Prevent unhandled rejections if timeout wins the race and fetch rejects later.
  fetchPromise.catch(() => {});

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (controller) {
        try {
          controller.abort();
        } catch {
          // ignore abort errors from mock stubs
        }
      }
      reject(new Error(`icon_coordinator_timeout:${path}:${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([fetchPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * @param {any} rawState
 * @param {any} subscription
 */
export function buildIconStatePayload(rawState, subscription) {
  const icon = rawState?.icon ?? DEFAULT_SUBSCRIPTION_ICON;
  const revision = Number.isInteger(rawState?.revision) ? rawState.revision : 0;
  const updatedAt = rawState?.updatedAt ?? null;
  const resolved = resolveSubscriptionIcon(icon, [
    subscription?.name,
    subscription?.customType,
    subscription?.category,
  ]);
  return {
    revision,
    updatedAt,
    icon,
    resolved,
  };
}

/**
 * 批量为订阅列表挂载 iconState（有界批读，避免逐行请求）。
 * @param {any} env
 * @param {any[]} subscriptions
 */
export async function attachIconStatesToSubscriptions(env, subscriptions) {
  const stub = getIconCoordinatorStub(env);
  if (!stub) {
    return {
      subscriptions,
      capability: {
        version: 1,
        catalog: 1,
        writable: false,
        unavailable: true,
      },
    };
  }

  const timeoutMs = resolveCoordinatorTimeoutMs(env);
  try {
    const ids = subscriptions.map((s) => s?.id).filter((id) => typeof id === 'string' && id);
    /** @type {Record<string, any>} */
    const stateMap = Object.create(null);

    for (let i = 0; i < ids.length; i += BATCH_FETCH_LIMIT) {
      const chunk = ids.slice(i, i + BATCH_FETCH_LIMIT);
      const { status, data } = await callCoordinator(stub, '/batch-read', { ids: chunk }, timeoutMs);
      if (status !== 200 || !data?.success) {
        throw new Error(`batch-read failed with status ${status}`);
      }
      if (data.states && typeof data.states === 'object') {
        Object.assign(stateMap, data.states);
      }
    }

    const enriched = subscriptions.map((sub) => {
      if (!sub || !sub.id) return sub;
      return {
        ...sub,
        iconState: buildIconStatePayload(stateMap[sub.id] || null, sub),
      };
    });

    return {
      subscriptions: enriched,
      capability: {
        version: 1,
        catalog: 1,
        writable: true,
      },
    };
  } catch (err) {
    console.error('[icons] 批量读取图标状态失败，降级为不可用:', err);
    return {
      subscriptions,
      capability: {
        version: 1,
        catalog: 1,
        writable: false,
        unavailable: true,
      },
    };
  }
}

export async function getSubscriptionIconState(env, subscription) {
  const stub = getIconCoordinatorStub(env);
  if (!stub) return { ok: false, status: 503, code: 'icons_unavailable', message: '图标同步服务暂不可用' };
  try {
    const { status, data } = await callCoordinator(
      stub,
      '/get',
      { id: subscription.id },
      resolveCoordinatorTimeoutMs(env),
    );
    if (status !== 200 || !data?.success) {
      return { ok: false, status: 503, code: 'icons_unavailable', message: '图标同步服务暂不可用' };
    }
    const rawState = data.state?.status === 'deleted' ? null : data.state;
    return {
      ok: true,
      status: 200,
      iconState: buildIconStatePayload(rawState, subscription),
    };
  } catch (err) {
    console.error('[icons] 读取单条图标失败:', err);
    return { ok: false, status: 503, code: 'icons_unavailable', message: '图标同步服务暂不可用' };
  }
}

export async function putSubscriptionIconState(env, subscription, payload) {
  const stub = getIconCoordinatorStub(env);
  if (!stub) return { ok: false, status: 503, code: 'icons_unavailable', message: '图标同步服务暂不可用' };
  try {
    const { status, data } = await callCoordinator(
      stub,
      '/put',
      {
        id: subscription.id,
        expectedRevision: payload.expectedRevision,
        mutationId: payload.mutationId,
        icon: payload.icon,
        now: new Date().toISOString(),
      },
      resolveCoordinatorTimeoutMs(env),
    );
    if (status === 200 && data?.success) {
      return {
        ok: true,
        status: 200,
        iconState: buildIconStatePayload(data.state, subscription),
      };
    }
    if (status >= 500) {
      return {
        ok: false,
        status: 503,
        code: 'icons_unavailable',
        message: '图标同步服务暂不可用',
      };
    }
    return {
      ok: false,
      status,
      code: data?.code || 'icon_write_failed',
      message: data?.message || '图标保存失败',
      ...(data?.current ? { current: data.current } : {}),
    };
  } catch (err) {
    console.error('[icons] 写入图标失败:', err);
    return { ok: false, status: 503, code: 'icons_unavailable', message: '图标同步服务暂不可用' };
  }
}

export async function beginDeleteIcon(env, id, opId) {
  const stub = getIconCoordinatorStub(env);
  if (!stub) return { ok: false, skipped: true };
  try {
    await callCoordinator(
      stub,
      '/delete-begin',
      { id, opId, now: new Date().toISOString() },
      resolveCoordinatorTimeoutMs(env),
    );
    return { ok: true };
  } catch (err) {
    console.error('[icons] delete-begin 失败:', err);
    return { ok: false, error: err };
  }
}

export async function commitDeleteIcon(env, id, opId) {
  const stub = getIconCoordinatorStub(env);
  if (!stub) return { ok: false, skipped: true };
  try {
    await callCoordinator(
      stub,
      '/delete-commit',
      { id, opId, now: new Date().toISOString() },
      resolveCoordinatorTimeoutMs(env),
    );
    return { ok: true };
  } catch (err) {
    console.error('[icons] delete-commit 失败:', err);
    return { ok: false, error: err };
  }
}

export async function abortDeleteIcon(env, id, opId) {
  const stub = getIconCoordinatorStub(env);
  if (!stub) return { ok: false, skipped: true };
  try {
    await callCoordinator(
      stub,
      '/delete-abort',
      { id, opId },
      resolveCoordinatorTimeoutMs(env),
    );
    return { ok: true };
  } catch (err) {
    console.error('[icons] delete-abort 失败:', err);
    return { ok: false, error: err };
  }
}

export async function exportAllSubscriptionIcons(env) {
  const stub = getIconCoordinatorStub(env);
  if (!stub) return { ok: false, bound: false, items: null };
  try {
    const { status, data } = await callCoordinator(
      stub,
      '/export-all',
      {},
      resolveCoordinatorTimeoutMs(env),
    );
    if (status !== 200 || !data?.success || !Array.isArray(data.items)) {
      return { ok: false, bound: true, items: null };
    }
    return {
      ok: true,
      bound: true,
      items: data.items.map((item) => ({
        subscriptionId: item.subscriptionId,
        icon: item.icon,
      })),
    };
  } catch (err) {
    console.error('[icons] export-all 失败:', err);
    return { ok: false, bound: true, items: null };
  }
}

/**
 * @param {any} env
 * @param {string} id
 * @param {{ icon?: any, mode: string }} opts
 */
export async function restoreIconUnbury(env, id, { icon, mode }) {
  const stub = getIconCoordinatorStub(env);
  if (!stub) return { ok: false, skipped: true };
  try {
    const body = { id, mode, now: new Date().toISOString() };
    if (icon !== undefined) body.icon = icon;
    const { status, data } = await callCoordinator(
      stub,
      '/restore-unbury',
      body,
      resolveCoordinatorTimeoutMs(env),
    );
    return { ok: status === 200 && data?.success === true, status, data };
  } catch (err) {
    console.error('[icons] restore-unbury 失败:', err);
    return { ok: false, error: err };
  }
}

export async function readAllIconStatesIncludingDeleted(env, ids) {
  const stub = getIconCoordinatorStub(env);
  if (!stub) return null;
  const timeoutMs = resolveCoordinatorTimeoutMs(env);
  /** @type {Record<string, any>} */
  const map = Object.create(null);
  for (let i = 0; i < ids.length; i += BATCH_FETCH_LIMIT) {
    const chunk = ids.slice(i, i + BATCH_FETCH_LIMIT);
    const { status, data } = await callCoordinator(
      stub,
      '/batch-read',
      {
        ids: chunk,
        includeDeleted: true,
      },
      timeoutMs,
    );
    if (status !== 200 || !data?.success) {
      throw new Error(`batch-read failed with status ${status}`);
    }
    if (data.states && typeof data.states === 'object') {
      Object.assign(map, data.states);
    }
  }
  return map;
}
