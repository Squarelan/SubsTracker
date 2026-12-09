// @ts-check
/**
 * 通知历史的独立派生索引。主日志 notify_log:* 的 key、内容和 TTL 均不变。
 * KV.list 升序读取反向毫秒时间戳，metadata 仅存过滤字段和主 key。
 * 旧日志的回填 checkpoint 独立于已经完成的 v3 schema migration。
 */
export const NOTIFICATION_LOG_PREFIX = 'notify_log:';
export const NOTIFICATION_LOG_INDEX_PREFIX = 'notify_log_idx:v1:';
const SUBSCRIPTION_INDEX_PREFIX = 'notify_log_sub_idx:v1:';
export const NOTIFICATION_LOG_INDEX_CHECKPOINT = 'notify_log_index:backfill:v1';

/** @typedef {{ done: boolean, cursor: string|null, scanned: number, indexed: number, skipped: number }} BackfillProgress */

/** @param {string} value */
async function digest(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/** @param {string} [subId] */
export async function notificationLogIndexPrefix(subId) {
  return subId ? `${SUBSCRIPTION_INDEX_PREFIX}${await digest(subId)}:` : NOTIFICATION_LOG_INDEX_PREFIX;
}

/**
 * 确定性 key 使重复回填不会产生重复行；hash 避免主 key / subId 扩大索引 key。
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {string} key
 * @param {any} entry
 * @param {{ expiration?: number, expirationTtl?: number }} [expiration]
 * @returns {Promise<boolean>} false 表示损坏 / 不可查询的旧日志
 */
export async function writeNotificationLogIndex(env, key, entry, expiration = {}) {
  if (!key.startsWith(NOTIFICATION_LOG_PREFIX) || !entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  if (typeof entry.subId !== 'string' || !entry.subId || typeof entry.channel !== 'string' || !entry.channel) return false;
  if (entry.status !== 'success' && entry.status !== 'failed') return false;
  const timestamp = new Date(entry.timestamp).getTime();
  if (!Number.isFinite(timestamp)) return false;
  const metadata = {
    key, timestamp: new Date(timestamp).toISOString(),
    subId: entry.subId, channel: entry.channel, status: entry.status
  };
  if (new TextEncoder().encode(JSON.stringify(metadata)).byteLength > 1024) {
    throw new Error('Notification log index metadata exceeds the KV 1024-byte limit');
  }
  // Date 的整个有效范围（包括 epoch 之前）都能固定宽度排序。
  const reverse = (8640000000000000n - BigInt(timestamp)).toString().padStart(17, '0');
  const [identity, subPrefix] = await Promise.all([digest(key), notificationLogIndexPrefix(entry.subId)]);
  const suffix = `${reverse}:${identity}`;
  const options = { ...expiration, metadata };
  await env.SUBSCRIPTIONS_KV.put(NOTIFICATION_LOG_INDEX_PREFIX + suffix, '', options);
  await env.SUBSCRIPTIONS_KV.put(subPrefix + suffix, '', options);
  return true;
}

/** @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env */
export async function isNotificationLogIndexComplete(env) {
  const raw = await env.SUBSCRIPTIONS_KV.get(NOTIFICATION_LOG_INDEX_CHECKPOINT);
  if (!raw) return false;
  try {
    const state = JSON.parse(raw);
    return state.version === 1 && state.done === true;
  } catch {
    return false;
  }
}

/**
 * 每次只回填一页；调用方在独立请求 / invocation 中重复调用直至 done。
 * 默认 100、最大 200 条：最多 603 次 KV 操作，不能在同一 invocation 内循环跑全量。
 * checkpoint 仅在整页成功后更新；失败重试覆盖同一派生 key，不改写主日志。
 * 请在旧日志复制完毕之后、开放新域名之前调用，而非追加到不变的 v3 migration。
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {{ batchSize?: number }} [options]
 * @returns {Promise<BackfillProgress>}
 */
export async function backfillNotificationLogIndex(env, options = {}) {
  const raw = await env.SUBSCRIPTIONS_KV.get(NOTIFICATION_LOG_INDEX_CHECKPOINT);
  /** @type {BackfillProgress} */
  let state = { done: false, cursor: null, scanned: 0, indexed: 0, skipped: 0 };
  if (raw) {
    const saved = JSON.parse(raw);
    if (saved.version !== 1 || typeof saved.done !== 'boolean'
      || (saved.cursor !== null && typeof saved.cursor !== 'string')
      || ![saved.scanned, saved.indexed, saved.skipped].every(value => Number.isSafeInteger(value) && value >= 0)
      || (!saved.done && !saved.cursor) || (saved.done && saved.cursor !== null)) {
      throw new Error('Invalid notification log index backfill checkpoint');
    }
    state = { done: saved.done, cursor: saved.cursor, scanned: saved.scanned, indexed: saved.indexed, skipped: saved.skipped };
  }
  if (state.done) return state;
  const requested = Number(options.batchSize);
  const batchSize = Math.min(200, Math.max(1, Number.isFinite(requested) ? Math.floor(requested) : 100));
  const listed = await env.SUBSCRIPTIONS_KV.list({
    prefix: NOTIFICATION_LOG_PREFIX, limit: batchSize, cursor: state.cursor || undefined
  });
  const nextCursor = listed.list_complete === false ? listed.cursor : null;
  if (listed.list_complete === false && (!nextCursor || nextCursor === state.cursor)) {
    throw new Error('Notification log backfill listing did not advance its cursor');
  }
  let indexed = 0;
  let skipped = 0;
  for (const item of listed.keys) {
    const value = await env.SUBSCRIPTIONS_KV.get(item.name);
    let entry;
    try { entry = value ? JSON.parse(value) : null; } catch { entry = null; }
    // 原到期时间仍足够远时精确沿用；最后 60 秒内的索引可略晚过期，
    // 主日志保持原 TTL，查询逐条 get 主日志，绝不会重新显示已过期内容。
    const expiration = item.expiration === undefined ? {} : {
      expiration: Math.max(item.expiration, Math.floor(Date.now() / 1000) + 60)
    };
    if (entry && await writeNotificationLogIndex(env, item.name, entry, expiration)) indexed++;
    else skipped++;
  }
  const next = {
    done: listed.list_complete, cursor: nextCursor,
    scanned: state.scanned + listed.keys.length,
    indexed: state.indexed + indexed, skipped: state.skipped + skipped
  };
  await env.SUBSCRIPTIONS_KV.put(NOTIFICATION_LOG_INDEX_CHECKPOINT, JSON.stringify({ version: 1, ...next }));
  return next;
}
