import { afterEach, describe, expect, it, vi } from 'vitest';
import { serverChanChannel } from '../../../src/services/notify/serverchan.js';

const config = { SERVERCHAN_SENDKEY: 'scx-12345-local-secret' };
const endpoint = 'https://12345.max.ft07.com/scx-12345-local-secret.send';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Server酱 whole-request deadline', () => {
  it('passes an abort signal and bounds a hanging request without exposing the SendKey', async () => {
    vi.useFakeTimers();
    let signal;
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      signal = init.signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error(`aborted ${endpoint}`)), { once: true });
      });
    });

    const pending = serverChanChannel.send({ title: 'T', content: 'C' }, config);
    expect(signal).toBeDefined();
    await vi.advanceTimersByTimeAsync(10_001);
    const result = await pending;

    expect(signal.aborted).toBe(true);
    expect(result.success).toBe(false);
    expect(result.error).not.toContain(config.SERVERCHAN_SENDKEY);
    expect(result.error).not.toContain(endpoint);
  });

  it('keeps the deadline active while a successful HTTP response body hangs', async () => {
    vi.useFakeTimers();
    let signal;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      signal = init.signal;
      return { ok: true, status: 200, json: () => new Promise(() => {}) };
    });
    let settled = false;
    const pending = serverChanChannel.send({ title: 'T', content: 'C' }, config)
      .then((result) => { settled = true; return result; });

    await vi.advanceTimersByTimeAsync(10_001);
    expect(settled).toBe(true);
    const result = await pending;
    expect(signal.aborted).toBe(true);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/超时|timeout|abort/i);
  });
});
