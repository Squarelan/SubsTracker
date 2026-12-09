// @ts-check
/**
 * 通知日志仓库单元测试
 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';

import { writeLog, query, recentForSubscription, ymdhUtc } from '../../src/data/notification-logs.repo.js';
import * as logsRepo from '../../src/data/notification-logs.repo.js';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
}

beforeEach(clearKv);

describe('notification-logs.repo', () => {
  it('ymdhUtc 输出 10 位 UTC 时间字符串', () => {
    expect(ymdhUtc(new Date('2026-05-24T03:30:00Z'))).toBe('2026052403');
    expect(ymdhUtc(new Date('2026-12-01T23:59:59Z'))).toBe('2026120123');
  });

  it('writeLog 后 query 能读到', async () => {
    await writeLog(env, {
      subId: 's1',
      ruleId: 'r1',
      channel: 'telegram',
      status: 'success',
      title: '到期提醒',
      content: '到期前 7 天'
    });
    const logs = await query(env, {});
    expect(logs).toHaveLength(1);
    expect(logs[0].subId).toBe('s1');
    expect(logs[0].channel).toBe('telegram');
    expect(logs[0].status).toBe('success');
  });

  it('query 按 subId 过滤', async () => {
    await writeLog(env, { subId: 's1', channel: 'tg', status: 'success' });
    await writeLog(env, { subId: 's2', channel: 'tg', status: 'success' });
    expect((await query(env, { subId: 's1' }))).toHaveLength(1);
    expect((await query(env, { subId: 's2' }))).toHaveLength(1);
  });

  it('query 按 status 过滤', async () => {
    await writeLog(env, { subId: 's1', channel: 'tg', status: 'success' });
    await writeLog(env, { subId: 's1', channel: 'bark', status: 'failed', error: 'http 400' });
    expect((await query(env, { status: 'failed' }))).toHaveLength(1);
    expect((await query(env, { status: 'success' }))).toHaveLength(1);
  });

  it('query 按 channel 过滤', async () => {
    await writeLog(env, { subId: 's1', channel: 'telegram', status: 'success' });
    await writeLog(env, { subId: 's1', channel: 'bark', status: 'success' });
    expect((await query(env, { channel: 'bark' }))).toHaveLength(1);
  });

  it('query 按 since/until 时间区间过滤', async () => {
    await writeLog(env, { subId: 's1', channel: 'tg', status: 'success', timestamp: '2026-05-20T00:00:00Z' });
    await writeLog(env, { subId: 's1', channel: 'tg', status: 'success', timestamp: '2026-05-22T00:00:00Z' });
    await writeLog(env, { subId: 's1', channel: 'tg', status: 'success', timestamp: '2026-05-24T00:00:00Z' });
    const r = await query(env, { since: '2026-05-21T00:00:00Z', until: '2026-05-23T00:00:00Z' });
    expect(r).toHaveLength(1);
  });

  it('query 按时间倒序返回', async () => {
    await writeLog(env, { subId: 's1', channel: 'tg', status: 'success', timestamp: '2026-05-20T00:00:00Z' });
    await writeLog(env, { subId: 's1', channel: 'tg', status: 'success', timestamp: '2026-05-22T00:00:00Z' });
    await writeLog(env, { subId: 's1', channel: 'tg', status: 'success', timestamp: '2026-05-24T00:00:00Z' });
    const r = await query(env, {});
    expect(r[0].timestamp).toContain('2026-05-24');
    expect(r[2].timestamp).toContain('2026-05-20');
  });

  it('query.limit 限制返回数', async () => {
    for (let i = 0; i < 5; i++) {
      await writeLog(env, { subId: 's1', channel: 'tg', status: 'success', timestamp: `2026-05-${20 + i}T00:00:00Z` });
    }
    const r = await query(env, { limit: 3 });
    expect(r).toHaveLength(3);
  });

  it('recentForSubscription 等价于 query+limit', async () => {
    for (let i = 0; i < 3; i++) {
      await writeLog(env, { subId: 's1', channel: 'tg', status: 'success' });
    }
    await writeLog(env, { subId: 's2', channel: 'tg', status: 'success' });
    expect((await recentForSubscription(env, 's1', 10))).toHaveLength(3);
  });
});

// Large fixtures use an ordered KV boundary double, not thousands of fixture
// operations in one workerd invocation. It deliberately has no bulk-get API.
class OrderedKv {
  records = new Map();
  calls = [];
  operationLimit = Infinity;
  emptyPagePrefixes = new Set();

  begin(operationLimit = 1000) {
    this.calls = [];
    this.operationLimit = operationLimit;
  }

  consume(operation, argument) {
    this.calls.push({ operation, argument });
    if (this.calls.length > this.operationLimit) throw new Error('KV operation budget exceeded');
  }

  async put(key, value, options = {}) {
    this.consume('put', key);
    const expiration = options.expiration ?? (options.expirationTtl
      ? Math.floor(Date.now() / 1000) + options.expirationTtl : undefined);
    this.records.set(key, { value, expiration, metadata: options.metadata });
  }

  async get(key) {
    if (typeof key !== 'string') throw new Error('Only individual KV.get is supported');
    this.consume('get', key);
    const record = this.records.get(key);
    return record && (!record.expiration || record.expiration > Date.now() / 1000) ? record.value : null;
  }

  async list(options = {}) {
    this.consume('list', options);
    const { prefix = '', limit = 1000, cursor } = options;
    if (limit < 1 || limit > 1000) throw new Error('Invalid KV.list limit');
    if (!cursor && this.emptyPagePrefixes.has(prefix)) {
      this.emptyPagePrefixes.delete(prefix);
      return { keys: [], list_complete: false, cursor: 'empty-page' };
    }
    const after = cursor && cursor !== 'empty-page' ? decodeURIComponent(cursor.slice(6)) : '';
    const names = [...this.records.keys()].filter(key => key.startsWith(prefix) && key > after)
      .filter(key => !this.records.get(key).expiration || this.records.get(key).expiration > Date.now() / 1000)
      .sort();
    const selected = names.slice(0, limit);
    return {
      keys: selected.map(name => ({ name, expiration: this.records.get(name).expiration, metadata: this.records.get(name).metadata })),
      list_complete: names.length <= limit,
      cursor: names.length > limit ? 'after:' + encodeURIComponent(selected.at(-1)) : ''
    };
  }
}

async function seedWrittenLogs(kv, count, options = {}) {
  const base = Date.parse('2026-12-09T05:00:00.000Z');
  for (let i = 0; i < count; i++) {
    await writeLog({ SUBSCRIPTIONS_KV: kv }, {
      subId: options.subId || 's' + String(i).padStart(5, '0'),
      channel: 'telegram', status: options.status || 'success',
      timestamp: base + i * 10, title: 'log-' + i
    });
  }
}

async function seedLegacyLogs(kv, count) {
  const base = Date.parse('2026-12-09T05:00:00.000Z');
  for (let i = 0; i < count; i++) {
    await kv.put('notify_log:2026120905:legacy:' + String(i).padStart(5, '0'), JSON.stringify({
      timestamp: new Date(base + i * 10).toISOString(), subId: 'legacy:group',
      ruleId: 'legacy:rule', channel: 'telegram', status: 'success', content: 'unchanged-' + i
    }), { expirationTtl: 3600 });
  }
}

async function page(kv, filter = {}) {
  expect(logsRepo.queryPage).toBeTypeOf('function');
  return logsRepo.queryPage({ SUBSCRIPTIONS_KV: kv }, filter);
}

async function backfill(kv, options = {}) {
  expect(logsRepo.backfillNotificationLogIndex).toBeTypeOf('function');
  return logsRepo.backfillNotificationLogIndex({ SUBSCRIPTIONS_KV: kv }, options);
}

function logReads(kv) {
  return kv.calls.filter(call => call.operation === 'get' && call.argument.startsWith('notify_log:'));
}

function indexes(kv) {
  return [...kv.records.entries()].filter(([key]) => key.startsWith('notify_log_idx:') || key.startsWith('notify_log_sub_idx:'));
}

describe('notification history scale and continuation', () => {
  it('returns newest logs from >1000 entries without exhausting the KV operation budget', async () => {
    const kv = new OrderedKv();
    await seedWrittenLogs(kv, 1005);
    kv.begin();
    const result = await query({ SUBSCRIPTIONS_KV: kv }, { limit: 3 });
    expect(result.map(log => log.title)).toEqual(['log-1004', 'log-1003', 'log-1002']);
    expect(logReads(kv).length).toBeLessThanOrEqual(3);
    expect(kv.calls.length).toBeLessThan(1000);
  });

  it('does not cut off newest history after the oldest 5000 primary keys', async () => {
    const kv = new OrderedKv();
    await seedWrittenLogs(kv, 6001);
    kv.begin(Infinity);
    const result = await query({ SUBSCRIPTIONS_KV: kv }, { limit: 3 });
    expect(result.map(log => log.title)).toEqual(['log-6000', 'log-5999', 'log-5998']);
    expect(kv.calls.length).toBeLessThan(1000);
  });

  it('pages by actual milliseconds within the same hour, not subscription/random key order', async () => {
    const kv = new OrderedKv();
    await writeLog({ SUBSCRIPTIONS_KV: kv }, { subId: 'zz-older', channel: 'telegram', status: 'success', timestamp: '2026-12-09T05:59:00.000Z' });
    await writeLog({ SUBSCRIPTIONS_KV: kv }, { subId: 'aa-newer', channel: 'telegram', status: 'success', timestamp: '2026-12-09T05:59:59.999Z' });
    const first = await page(kv, { limit: 1 });
    expect(first.logs.map(log => log.subId)).toEqual(['aa-newer']);
    expect(first.hasMore).toBe(true);
    expect(first.cursor).toBeTypeOf('string');
    const last = await page(kv, { limit: 1, cursor: first.cursor });
    expect(last.logs.map(log => log.subId)).toEqual(['zz-older']);
    expect(last.hasMore).toBe(false);
    expect(last.cursor).toBeNull();
  });

  it('paginates timestamp ties without missing or duplicating entries', async () => {
    const kv = new OrderedKv();
    for (let i = 0; i < 9; i++) {
      await writeLog({ SUBSCRIPTIONS_KV: kv }, { subId: 'tie-' + i, channel: 'telegram', status: 'success', timestamp: '2026-12-09T05:01:02.003Z' });
    }
    const result = [];
    let cursor;
    do {
      const next = await page(kv, { limit: 2, cursor });
      result.push(...next.logs);
      expect(next.logs.length).toBeLessThanOrEqual(2);
      cursor = next.cursor;
    } while (cursor);
    expect(result).toHaveLength(9);
    expect(new Set(result.map(log => log.key)).size).toBe(9);
  });

  it('uses a subscription prefix for sparse subscriptions including colons and Unicode', async () => {
    const kv = new OrderedKv();
    await writeLog({ SUBSCRIPTIONS_KV: kv }, { subId: 'group:目标', channel: 'telegram', status: 'failed', timestamp: '2026-12-09T04:00:00Z' });
    await seedWrittenLogs(kv, 1200);
    kv.begin();
    const result = await page(kv, { subId: 'group:目标', limit: 1 });
    expect(result.logs.map(log => log.subId)).toEqual(['group:目标']);
    expect(result.hasMore).toBe(false);
    expect(logReads(kv)).toHaveLength(1);
    expect(kv.calls.length).toBeLessThan(10);
  });

  it('returns honest empty-page continuation when a sparse status filter reaches the scan budget', async () => {
    const kv = new OrderedKv();
    await writeLog({ SUBSCRIPTIONS_KV: kv }, { subId: 'old-failure', channel: 'telegram', status: 'failed', timestamp: '2026-12-09T04:00:00Z' });
    await seedWrittenLogs(kv, 1200);
    kv.begin();
    const first = await page(kv, { status: 'failed', limit: 3 });
    expect(first.logs).toEqual([]);
    expect(first.hasMore).toBe(true);
    expect(first.truncated).toBe(true);
    expect(first.cursor).toBeTypeOf('string');
    expect(logReads(kv)).toHaveLength(0);
    let next = first;
    for (let i = 0; next.hasMore && i < 100; i++) {
      kv.begin();
      next = await page(kv, { status: 'failed', limit: 3, cursor: next.cursor });
    }
    expect(next.logs.map(log => log.subId)).toEqual(['old-failure']);
    expect(next.hasMore).toBe(false);
  });

  it('follows empty KV list pages and skips stale/corrupt primary values', async () => {
    const kv = new OrderedKv();
    await seedWrittenLogs(kv, 3);
    const entries = [...kv.records.entries()].filter(([key]) => key.startsWith('notify_log:'));
    kv.records.delete(entries[2][0]);
    kv.records.get(entries[1][0]).value = '{broken';
    kv.emptyPagePrefixes.add('notify_log_idx:v1:');
    const result = await page(kv, { limit: 1 });
    expect(result.logs.map(log => log.title)).toEqual(['log-0']);
    expect(result.hasMore).toBe(false);
  });

  it('binds cursors to their filters and rejects malformed continuation tokens', async () => {
    const kv = new OrderedKv();
    await seedWrittenLogs(kv, 3);
    const first = await page(kv, { channel: 'telegram', limit: 1 });
    await expect(page(kv, { channel: 'bark', limit: 1, cursor: first.cursor })).rejects.toThrow(/cursor|游标/i);
    await expect(page(kv, { cursor: 'not-a-valid-cursor' })).rejects.toThrow(/cursor|游标/i);
  });

  it('does not claim legacy history is complete before index backfill', async () => {
    const kv = new OrderedKv();
    await seedLegacyLogs(kv, 2);
    const result = await page(kv);
    expect(result.indexComplete).toBe(false);
    expect(result.truncated).toBe(true);
    await backfill(kv);
    const ready = await page(kv);
    expect(ready.indexComplete).toBe(true);
    expect(ready.truncated).toBe(false);
    expect(ready.logs).toHaveLength(2);
  });
});

describe('notification log legacy index backfill', () => {
  it('checkpoints bounded batches through >5000 legacy records without changing primary content or TTL', async () => {
    const kv = new OrderedKv();
    await seedLegacyLogs(kv, 6001);
    const originals = [...kv.records.entries()].map(([key, record]) => [key, { ...record }]);
    let result;
    for (let i = 0; i < 100; i++) {
      kv.begin();
      result = await backfill(kv, { batchSize: 10000 });
      expect(kv.calls.length).toBeLessThan(1000);
      expect(logReads(kv).length).toBeLessThanOrEqual(200);
      expect(kv.calls.some(call => call.operation === 'put' && call.argument.startsWith('notify_log:'))).toBe(false);
      if (result.done) break;
      expect(result.cursor).toBeTypeOf('string');
    }
    expect(result).toMatchObject({ done: true, cursor: null, scanned: 6001, indexed: 6001, skipped: 0 });
    for (const [key, original] of originals) expect(kv.records.get(key)).toEqual(original);
    expect(indexes(kv)).toHaveLength(12002);
    const newest = await page(kv, { subId: 'legacy:group', limit: 1 });
    expect(newest.logs[0].content).toBe('unchanged-6000');
    expect(newest.logs[0].timestamp).toBe('2026-12-09T05:01:00.000Z');
    kv.begin();
    expect(await backfill(kv)).toEqual(result);
    expect(kv.calls.some(call => call.operation === 'put')).toBe(false);
  });

  it('retries a failed batch idempotently and stores only small index metadata', async () => {
    const kv = new OrderedKv();
    await seedLegacyLogs(kv, 3);
    const put = kv.put.bind(kv);
    let failed = false;
    kv.put = async (key, value, options) => {
      if (!failed && key.startsWith('notify_log_sub_idx:')) {
        failed = true;
        throw new Error('interrupted index write');
      }
      return put(key, value, options);
    };
    await expect(backfill(kv, { batchSize: 2 })).rejects.toThrow('interrupted index write');
    const first = await backfill(kv, { batchSize: 2 });
    expect(first).toMatchObject({ done: false, scanned: 2, indexed: 2 });
    const last = await backfill(kv, { batchSize: 2 });
    expect(last).toMatchObject({ done: true, scanned: 3, indexed: 3 });
    expect(indexes(kv)).toHaveLength(6);
    for (const [, record] of indexes(kv)) {
      expect(Object.keys(record.metadata).sort()).toEqual(['channel', 'key', 'status', 'subId', 'timestamp']);
      expect(new TextEncoder().encode(JSON.stringify(record.metadata)).length).toBeLessThanOrEqual(1024);
      expect(record.metadata.content).toBeUndefined();
    }
  });

  it('checkpoints empty non-final KV pages instead of prematurely marking the index done', async () => {
    const kv = new OrderedKv();
    await seedLegacyLogs(kv, 2);
    kv.emptyPagePrefixes.add('notify_log:');
    const first = await backfill(kv);
    expect(first).toMatchObject({ done: false, cursor: 'empty-page', scanned: 0, indexed: 0 });
    expect((await backfill(kv)).done).toBe(true);
    expect((await page(kv)).logs).toHaveLength(2);
  });

  it('preserves near-expiring primary records and skips corrupt legacy JSON with explicit counts', async () => {
    const kv = new OrderedKv();
    await seedLegacyLogs(kv, 1);
    const [key, original] = [...kv.records.entries()][0];
    original.expiration = Math.floor(Date.now() / 1000) + 30;
    await kv.put('notify_log:2026120905:broken', '{invalid');
    const result = await backfill(kv);
    expect(result).toMatchObject({ done: true, scanned: 2, indexed: 1, skipped: 1 });
    expect(kv.records.get(key)).toEqual(original);
    expect((await page(kv)).logs).toHaveLength(1);
    original.expiration = Math.floor(Date.now() / 1000) - 1;
    expect((await page(kv)).logs).toHaveLength(0);
  });
});
