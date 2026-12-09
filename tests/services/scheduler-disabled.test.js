import { it, expect } from 'vitest';
import worker from '../../src/index.js';

it('does no storage or notification work while the new scheduler is disabled for verification', async () => {
  let reads = 0, writes = 0;
  const env = { SCHEDULER_ENABLED: 'false', SUBSCRIPTIONS_KV: {
    get: async () => { reads++; return null; },
    put: async () => { writes++; },
    delete: async () => { writes++; },
    list: async () => { reads++; return { keys: [], list_complete: true }; }
  } };
  await worker.scheduled({ cron: '0 * * * *' }, env, {});
  expect(reads).toBe(0);
  expect(writes).toBe(0);
});
