// @ts-check
/**
 * 归档与回收站历史管理接口：
 *   GET  /api/subscription-history?state=archived|trashed&q=&cursor=&limit=30
 *   POST /api/subscriptions/:id/restore
 */
import {
  isModesV1Enabled,
  listLifecycleHistory,
  restoreLifecycleRecord
} from '../../data/lifecycle.repo.js';
import { getConfig } from '../../data/config.js';
import { restoreIconUnbury } from '../../data/subscription-icons.repo.js';
import { DEFAULT_RETENTION_DAYS } from '../../core/subscription-modes.js';

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      Vary: 'X-SubsTracker-Modes, Cookie, Authorization'
    }
  });
}

/**
 * GET /api/subscription-history
 * @param {Request} request
 * @param {any} env
 * @param {any} [preloadedConfig]
 */
export async function handleSubscriptionHistory(request, env, preloadedConfig = null) {
  if (!isModesV1Enabled(env) && !env?.SUBSCRIPTION_LIFECYCLE) {
    return json({ success: false, code: 'MODES_DISABLED', message: '订阅模式功能暂未启用' }, 503);
  }
  const url = new URL(request.url);
  const rawState = (url.searchParams.get('state') || 'trashed').trim();
  if (rawState !== 'archived' && rawState !== 'trashed') {
    return json({ success: false, code: 'INVALID_PAYLOAD', field: 'state', message: 'state 必须为 archived 或 trashed' }, 400);
  }
  const q = url.searchParams.get('q') || '';
  const cursor = url.searchParams.get('cursor') || '';
  const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit')) || 30));
  const config = preloadedConfig || (await getConfig(env));
  const timezone =
    typeof config?.TIMEZONE === 'string' && config.TIMEZONE.trim()
      ? config.TIMEZONE.trim()
      : 'Asia/Shanghai';

  const result = await listLifecycleHistory(env, {
    state: rawState,
    q,
    cursor: cursor || null,
    limit,
    now: new Date().toISOString()
  });

  if (!result.ok) {
    return json(
      {
        success: false,
        code: result.code || 'AUTOMATION_UNAVAILABLE',
        message: result.message || '历史存储暂不可用'
      },
      result.status || 503
    );
  }

  return json({
    success: true,
    state: rawState,
    items: result.items || [],
    nextCursor: result.nextCursor || null,
    serverNow: result.serverNow || new Date().toISOString(),
    retentionDays: DEFAULT_RETENTION_DAYS,
    timezone
  });
}

/**
 * POST /api/subscriptions/:id/restore
 * @param {Request} request
 * @param {any} env
 * @param {string} id
 * @param {string} [actor]
 */
export async function handleRestoreSubscription(request, env, id, actor = 'admin') {
  if (!isModesV1Enabled(env) && !env?.SUBSCRIPTION_LIFECYCLE) {
    return json({ success: false, code: 'MODES_DISABLED', message: '订阅模式功能暂未启用' }, 503);
  }
  let body = {};
  try {
    const parsed = await request.json();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      body = parsed;
    }
  } catch {
    body = {};
  }

  const res = await restoreLifecycleRecord(env, {
    id,
    actor,
    expectedRevision: body.expectedRevision,
    mutationId: typeof body.mutationId === 'string' ? body.mutationId : null,
    now: new Date().toISOString()
  });

  if (!res.ok) {
    return json(
      {
        success: false,
        code: res.code || 'RESTORE_FAILED',
        ...(res.currentRevision !== undefined ? { currentRevision: res.currentRevision } : {}),
        message: res.message || '恢复失败'
      },
      res.status || 500
    );
  }

  // 若图标曾被标记墓碑，仅解除墓碑而不覆盖原有图标偏好
  try {
    await restoreIconUnbury(env, id, { mode: 'keep' });
  } catch (err) {
    console.warn('[restore] 图标解墓碑失败（记录已恢复）:', err);
  }

  return json({
    success: true,
    replayed: !!res.replayed,
    subscription: res.record?.document || null
  });
}
