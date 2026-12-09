// @ts-check
/**
 * 通知日志仓库。主 key / 内容 / TTL 保持兼容：
 * notify_log:{YYYYMMDDHH UTC}:{subId}:{ruleId}:{channel}:{rand}
 * 查询使用独立反向毫秒时间戳索引，不全量读取日志，也不截断最旧 5000 个 key。
 */
import {
  NOTIFICATION_LOG_PREFIX,
  notificationLogIndexPrefix,
  writeNotificationLogIndex,
  isNotificationLogIndexComplete
} from './notification-log-index.js';
export { backfillNotificationLogIndex } from './notification-log-index.js';

const DEFAULT_TTL_SEC = 30 * 24 * 3600;
const MAX_LIST_CALLS = 20;
const MAX_INDEX_KEYS = 2000;
const MAX_PRIMARY_READS = 500;

/**
 * @typedef {Object} NotifyLogEntry
 * @property {string} key
 * @property {string} timestamp
 * @property {string} subId
 * @property {string|null} ruleId
 * @property {string} channel
 * @property {'success'|'failed'} status
 * @property {string} [title]
 * @property {string} [content]
 * @property {string} [error]
 * @property {any} [raw]
 */

/**
 * @typedef {Object} NotifyLogFilter
 * @property {string} [subId]
 * @property {string} [channel]
 * @property {'success'|'failed'} [status]
 * @property {string|Date|number} [since]
 * @property {string|Date|number} [until]
 * @property {number} [limit]
 * @property {string} [cursor]
 */

/** @param {Date|string|number} date */
export function ymdhUtc(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return ymdhUtc(new Date());
  const yyyy = String(d.getUTCFullYear()).padStart(4, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  return `${yyyy}${mm}${dd}${hh}`;
}

/**
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {{ subId: string, ruleId?: string|null, channel: string,
 *   status: 'success'|'failed', title?: string, content?: string, error?: string,
 *   raw?: any, timestamp?: string|Date|number, ttlSec?: number }} entry
 * @returns {Promise<NotifyLogEntry>}
 */
export async function writeLog(env, entry) {
  const ts = entry.timestamp ? new Date(entry.timestamp) : new Date();
  const rand = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
  const ruleId = entry.ruleId || 'none';
  const key = `${NOTIFICATION_LOG_PREFIX}${ymdhUtc(ts)}:${entry.subId}:${ruleId}:${entry.channel}:${rand}`;
  const stored = {
    timestamp: ts.toISOString(), subId: entry.subId, ruleId,
    channel: entry.channel, status: entry.status,
    title: entry.title, content: entry.content, error: entry.error, raw: entry.raw
  };
  const expiration = { expirationTtl: Math.max(60, entry.ttlSec || DEFAULT_TTL_SEC) };
  await env.SUBSCRIPTIONS_KV.put(key, JSON.stringify(stored), expiration);
  await writeNotificationLogIndex(env, key, stored, expiration);
  return { key, ...stored };
}

export class InvalidNotificationLogCursorError extends Error {
  constructor() {
    super('Invalid notification log cursor (游标无效或筛选条件已改变)');
    this.name = 'InvalidNotificationLogCursorError';
  }
}

/** @param {string|Date|number|undefined} value @param {number} fallback */
function boundary(value, fallback) {
  if (value === undefined || value === '') return fallback;
  const timestamp = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(timestamp) ? timestamp : fallback;
}

/** @param {string} cursor @param {string} scope */
function packCursor(cursor, scope) {
  const bytes = new TextEncoder().encode(JSON.stringify({ v: 1, c: cursor, s: scope }));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** @param {string|undefined} cursor @param {string} scope */
function unpackCursor(cursor, scope) {
  if (!cursor) return undefined;
  try {
    if (typeof cursor !== 'string' || cursor.length > 8192 || !/^[\w-]+$/.test(cursor)) throw new Error();
    const encoded = cursor.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(encoded + '='.repeat((4 - encoded.length % 4) % 4));
    const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(binary, char => char.charCodeAt(0)));
    const value = JSON.parse(decoded);
    if (value.v !== 1 || value.s !== scope || typeof value.c !== 'string' || !value.c) throw new Error();
    return value.c;
  } catch {
    throw new InvalidNotificationLogCursorError();
  }
}

/**
 * 返回一页实际时间倒序日志；hasMore 表示还有索引可继续扫描，不保证下一页一定有匹配项。
 * 每页最多 20 次 list + 500 次单条 get + 1 次 checkpoint get；不依赖新版 bulk-get。
 * 一次 list 只取剩余结果槽位，消费整页后再返回 KV cursor，避免丢弃页内未读 key。
 * 稀疏筛选 / tombstone 空页达到预算时返回游标，而非伪装成查询完成。
 * indexComplete=false 表示迁移回填尚未完成，当前结果不能声称覆盖全部旧历史。
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {NotifyLogFilter} [filter]
 * @returns {Promise<{ logs: NotifyLogEntry[], cursor: string|null, hasMore: boolean, truncated: boolean, indexComplete: boolean }>}
 */
export async function queryPage(env, filter = {}) {
  const requested = Number(filter.limit);
  const limit = Math.min(500, Math.max(1, Number.isFinite(requested) ? Math.floor(requested) : 100));
  const since = boundary(filter.since, Number.NEGATIVE_INFINITY);
  const until = boundary(filter.until, Number.POSITIVE_INFINITY);
  const prefix = await notificationLogIndexPrefix(filter.subId);
  const scope = JSON.stringify([prefix, filter.channel || null, filter.status || null,
    Number.isFinite(since) ? since : null, Number.isFinite(until) ? until : null]);
  let cursor = unpackCursor(filter.cursor, scope);
  const indexComplete = await isNotificationLogIndexComplete(env);
  /** @type {NotifyLogEntry[]} */
  const logs = [];
  let hasMore = false;
  let scanned = 0;
  let reads = 0;
  let lists = 0;
  let pastSince = since > until;
  while (!pastSince && lists < MAX_LIST_CALLS && scanned < MAX_INDEX_KEYS
    && reads < MAX_PRIMARY_READS && logs.length < limit) {
    const result = await env.SUBSCRIPTIONS_KV.list({
      prefix, cursor,
      limit: Math.min(limit - logs.length, MAX_INDEX_KEYS - scanned, MAX_PRIMARY_READS - reads)
    });
    lists++;
    scanned += result.keys.length;
    const nextCursor = result.list_complete === false ? result.cursor : undefined;
    if (result.list_complete === false && (!nextCursor || nextCursor === cursor)) {
      throw new Error('Notification log index listing did not advance its cursor');
    }
    cursor = nextCursor;
    hasMore = !result.list_complete;
    /** @type {any[]} */
    const candidates = [];
    for (const item of result.keys) {
      const meta = /** @type {any} */ (item.metadata);
      if (!meta || typeof meta.key !== 'string' || !meta.key.startsWith(NOTIFICATION_LOG_PREFIX)) continue;
      const timestamp = new Date(meta.timestamp).getTime();
      if (!Number.isFinite(timestamp)) continue;
      if (timestamp < since) { pastSince = true; break; }
      if (timestamp > until) continue;
      if (filter.subId && meta.subId !== filter.subId) continue;
      if (filter.channel && meta.channel !== filter.channel) continue;
      if (filter.status && meta.status !== filter.status) continue;
      candidates.push(meta);
    }
    reads += candidates.length;
    for (let i = 0; i < candidates.length; i += 20) {
      const batch = candidates.slice(i, i + 20);
      const values = await Promise.all(batch.map(meta => env.SUBSCRIPTIONS_KV.get(meta.key)));
      for (let j = 0; j < batch.length; j++) {
        if (!values[j]) continue;
        try {
          const entry = JSON.parse(values[j]);
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
          const timestamp = new Date(entry.timestamp).getTime();
          if (!Number.isFinite(timestamp) || timestamp !== new Date(batch[j].timestamp).getTime()) continue;
          if (timestamp < since || timestamp > until) continue;
          if (filter.subId && entry.subId !== filter.subId) continue;
          if (filter.channel && entry.channel !== filter.channel) continue;
          if (filter.status && entry.status !== filter.status) continue;
          logs.push({ ...entry, key: batch[j].key });
        } catch { /* 损坏或已过期的主日志不可显示 */ }
      }
    }
    if (!hasMore) break;
  }
  if (pastSince) hasMore = false;
  return {
    logs, cursor: hasMore ? packCursor(cursor || '', scope) : null, hasMore,
    truncated: !indexComplete || (hasMore && logs.length < limit), indexComplete
  };
}

/**
 * 兼容既有数组调用方，返回第一有界页。需要完整历史的调用方必须使用 queryPage 的游标。
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {NotifyLogFilter} [filter]
 * @returns {Promise<NotifyLogEntry[]>}
 */
export async function query(env, filter = {}) {
  return (await queryPage(env, filter)).logs;
}

/** @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env @param {string} subId @param {number} [limit] */
export async function recentForSubscription(env, subId, limit = 20) {
  return query(env, { subId, limit });
}
