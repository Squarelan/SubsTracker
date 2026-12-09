import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { handleExtraRoutes } from '../../src/api/handlers/extras.js';
import * as logsRepo from '../../src/data/notification-logs.repo.js';

beforeEach(async () => {
  const list = await env.SUBSCRIPTIONS_KV.list();
  for (const key of list.keys) await env.SUBSCRIPTIONS_KV.delete(key.name);
});

async function request(params = {}) {
  const url = new URL('https://unit.test/api/notification-logs');
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  return handleExtraRoutes(new Request(url), env, '/notification-logs');
}

describe('notification log cursor API', () => {
  it('retains logs array and returns newest-first continuation through the final page', async () => {
    for (let i = 0; i < 3; i++) {
      await logsRepo.writeLog(env, {
        subId: 's1', channel: 'telegram', status: 'success',
        timestamp: `2026-12-09T05:00:0${i}.000Z`, title: 'api-' + i
      });
    }
    const first = await (await request({ subId: 's1', limit: 2 })).json();
    expect(first.success).toBe(true);
    expect(first.logs.map(log => log.title)).toEqual(['api-2', 'api-1']);
    expect(first.hasMore).toBe(true);
    expect(first.cursor).toBeTypeOf('string');
    const final = await (await request({ subId: 's1', limit: 2, cursor: first.cursor })).json();
    expect(final.logs.map(log => log.title)).toEqual(['api-0']);
    expect(final.hasMore).toBe(false);
    expect(final.cursor).toBeNull();
  });

  it('returns a complete empty page only after the independent backfill is done', async () => {
    expect(logsRepo.backfillNotificationLogIndex).toBeTypeOf('function');
    await logsRepo.backfillNotificationLogIndex(env);
    const response = await request();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      success: true, logs: [], hasMore: false, cursor: null,
      truncated: false, indexComplete: true
    });
  });

  it('reports incomplete legacy indexing rather than silently returning complete empty history', async () => {
    await env.SUBSCRIPTIONS_KV.put('notify_log:2026120905:legacy:r:telegram:old', JSON.stringify({
      timestamp: '2026-12-09T05:00:00.000Z', subId: 'legacy', channel: 'telegram', status: 'success'
    }));
    const body = await (await request()).json();
    expect(body.logs).toBeInstanceOf(Array);
    expect(body.indexComplete).toBe(false);
    expect(body.truncated).toBe(true);
  });

  it('returns 400 for malformed or filter-mismatched cursors', async () => {
    await logsRepo.writeLog(env, { subId: 's1', channel: 'telegram', status: 'success' });
    await logsRepo.writeLog(env, { subId: 's1', channel: 'telegram', status: 'failed' });
    const first = await (await request({ limit: 1 })).json();
    expect(first.cursor).toBeTypeOf('string');
    const malformed = await request({ cursor: 'bad-cursor' });
    expect(malformed.status).toBe(400);
    expect((await malformed.json()).success).toBe(false);
    const mismatched = await request({ status: 'failed', limit: 1, cursor: first.cursor });
    expect(mismatched.status).toBe(400);
  });
});
