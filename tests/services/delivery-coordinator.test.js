import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { DeliveryCoordinator } from '../../src/services/delivery-coordinator.js';

const START = Date.parse('2026-05-24T08:00:00.000Z');
const HOUR = 3_600_000;

function coordinator() {
  return env.DELIVERY_COORDINATOR.get(env.DELIVERY_COORDINATOR.idFromName(`delivery-test-${crypto.randomUUID()}`));
}

function aggregate(id = 'aggregate-1', occurrenceIds = ['occ-A', 'occ-B']) {
  return {
    id,
    payload: { title: 'Aggregate', content: 'Original A + B payload' },
    metadata: { tags: ['A', 'B'] },
    channels: ['webhook', 'serverchan'],
    occurrences: occurrenceIds.map((occurrenceId, i) => ({
      id: occurrenceId, subId: `sub-${i}`, ruleId: `rule-${i}`,
      expiryCycle: '2026-05-25T12:00:00.000Z', trigger: 'before_expiry:days:1',
      ruleFingerprint: '["before_expiry",1,"days",null,"renewed"]'
    }))
  };
}

async function post(stub, route, body = {}) {
  const response = await stub.fetch(new Request(`https://delivery.internal${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ now: START, ...body })
  }));
  const result = await response.json();
  expect(response.status).toBe(200);
  return result;
}

async function enqueue(stub, job = aggregate()) {
  const result = await post(stub, '/enqueue', { job });
  expect(result.created).toBe(true);
  return result.job;
}

async function receipt(stub, job, channel, success, now = START) {
  return post(stub, '/receipt', {
    jobId: job.id, leaseToken: job.leaseToken,
    result: { channel, success, ...(success ? {} : { error: 'local unavailable' }) }, now
  });
}

describe('SQLite DeliveryCoordinator atomic delivery state', () => {
  it('atomically reserves occurrence membership across competing aggregates', async () => {
    const stub = coordinator();
    const outcomes = await Promise.all([
      post(stub, '/enqueue', { job: aggregate('first') }),
      post(stub, '/enqueue', { job: aggregate('second') })
    ]);
    expect(outcomes.filter((result) => result.created)).toHaveLength(1);
    const rejected = outcomes.find((result) => !result.created);
    expect(rejected.conflicts.sort()).toEqual(['occ-A', 'occ-B']);
    const { jobs } = await post(stub, '/pending');
    expect(jobs).toHaveLength(1);
    const { owners } = await post(stub, '/lookup', { occurrenceIds: ['occ-A', 'occ-B'] });
    expect(owners['occ-A']).toBe(jobs[0].id);
    expect(owners['occ-B']).toBe(jobs[0].id);
  });

  it('grants exactly one live lease to concurrent claim requests', async () => {
    const stub = coordinator();
    await enqueue(stub);
    const outcomes = await Promise.all([
      post(stub, '/claim', { jobId: 'aggregate-1', enabledChannels: ['webhook', 'serverchan'] }),
      post(stub, '/claim', { jobId: 'aggregate-1', enabledChannels: ['webhook', 'serverchan'] })
    ]);
    expect(outcomes.filter((result) => result.claimed)).toHaveLength(1);
    const leased = outcomes.find((result) => result.claimed).job;
    expect(leased.attempts).toBe(1);
    expect(leased.leaseToken).toBeTruthy();
    expect(leased.pendingChannels).toEqual(['webhook', 'serverchan']);
  });

  it('persists original aggregate, membership, and per-channel receipts through instance reconstruction', async () => {
    const stub = coordinator();
    await enqueue(stub);
    const { job } = await post(stub, '/claim', {
      jobId: 'aggregate-1', enabledChannels: ['webhook', 'serverchan']
    });
    expect((await receipt(stub, job, 'webhook', true)).accepted).toBe(true);
    expect((await receipt(stub, job, 'serverchan', false)).accepted).toBe(true);
    const finished = await post(stub, '/finish', { jobId: job.id, leaseToken: job.leaseToken });
    expect(finished.job.status).toBe('pending');

    const reconstructed = await runInDurableObject(stub, async (_instance, state) => {
      const restarted = new DeliveryCoordinator(state, {});
      const response = await restarted.fetch(new Request('https://delivery.internal/get', {
        method: 'POST', body: JSON.stringify({ jobId: 'aggregate-1', now: START })
      }));
      return response.json();
    });
    expect(reconstructed.job.payload).toEqual({ title: 'Aggregate', content: 'Original A + B payload' });
    expect(reconstructed.job.occurrences.map((item) => item.id)).toEqual(['occ-A', 'occ-B']);
    expect(reconstructed.job.receipts.webhook.status).toBe('success');
    expect(reconstructed.job.receipts.serverchan.status).toBe('failed');
    expect(reconstructed.job.pendingChannels).toEqual(['serverchan']);

    const retry = await post(stub, '/claim', {
      jobId: job.id, now: START + HOUR, enabledChannels: ['webhook', 'serverchan']
    });
    expect(retry.claimed).toBe(true);
    expect(retry.job.attempts).toBe(2);
    expect(retry.job.pendingChannels).toEqual(['serverchan']);
  });

  it('retains a healthy receipt after a crashed attempt and rejects the expired lease token', async () => {
    const stub = coordinator();
    await enqueue(stub);
    const first = (await post(stub, '/claim', {
      jobId: 'aggregate-1', enabledChannels: ['webhook', 'serverchan']
    })).job;
    await receipt(stub, first, 'webhook', true);
    // No finish: simulate the worker stopping while the other channel is pending.
    const next = await post(stub, '/claim', {
      jobId: first.id, now: START + HOUR, enabledChannels: ['webhook', 'serverchan']
    });
    expect(next.claimed).toBe(true);
    expect(next.job.leaseToken).not.toBe(first.leaseToken);
    expect(next.job.pendingChannels).toEqual(['serverchan']);

    const late = await receipt(stub, first, 'serverchan', true, START + HOUR);
    expect(late.accepted).toBe(false);
    const saved = (await post(stub, '/get', { jobId: first.id, now: START + HOUR })).job;
    expect(saved.receipts.webhook.status).toBe('success');
    expect(saved.receipts.serverchan.status).toBe('pending');
  });

  it('uses hourly-compatible backoff and exhausts the fifth failed attempt', async () => {
    const stub = coordinator();
    await enqueue(stub);
    for (const offset of [0, 1, 3, 7, 15]) {
      const now = START + offset * HOUR;
      const claim = await post(stub, '/claim', {
        jobId: 'aggregate-1', now, enabledChannels: ['webhook', 'serverchan']
      });
      expect(claim.claimed).toBe(true);
      await receipt(stub, claim.job, 'webhook', false, now);
      await receipt(stub, claim.job, 'serverchan', false, now);
      await post(stub, '/finish', { jobId: claim.job.id, leaseToken: claim.job.leaseToken, now });
      const immediate = await post(stub, '/claim', {
        jobId: claim.job.id, now: now + 1_000, enabledChannels: ['webhook', 'serverchan']
      });
      expect(immediate.claimed).toBe(false);
    }
    const saved = (await post(stub, '/get', { jobId: 'aggregate-1', now: START + 24 * HOUR })).job;
    expect(saved.status).toBe('exhausted');
    expect(saved.attempts).toBe(5);
    expect(saved.pendingChannels).toEqual(['webhook', 'serverchan']);
    expect((await post(stub, '/pending', { now: START + 24 * HOUR })).jobs).toHaveLength(0);
    expect((await post(stub, '/enqueue', { job: aggregate('replacement'), now: START + 24 * HOUR })).created).toBe(false);
  });

  it('stops a pending job at the 48-hour boundary rather than retrying stale content', async () => {
    const stub = coordinator();
    await enqueue(stub);
    const first = (await post(stub, '/claim', {
      jobId: 'aggregate-1', enabledChannels: ['webhook', 'serverchan']
    })).job;
    await receipt(stub, first, 'webhook', true);
    await receipt(stub, first, 'serverchan', false);
    await post(stub, '/finish', { jobId: first.id, leaseToken: first.leaseToken });

    const expired = await post(stub, '/claim', {
      jobId: first.id, now: START + 48 * HOUR, enabledChannels: ['webhook', 'serverchan']
    });
    expect(expired.claimed).toBe(false);
    expect(expired.job.status).toBe('exhausted');
    expect(expired.job.receipts.webhook.status).toBe('success');
    expect(expired.job.reason).toMatch(/48|expired/);
  });

  it('does not turn disabled channels into new deliveries or introduce newly enabled channels to an old job', async () => {
    const stub = coordinator();
    await enqueue(stub);
    const claim = await post(stub, '/claim', {
      jobId: 'aggregate-1', enabledChannels: ['serverchan', 'telegram']
    });
    expect(claim.claimed).toBe(true);
    expect(claim.job.pendingChannels).toEqual(['serverchan']);
    expect(claim.job.receipts.webhook.status).toBe('disabled');
    await receipt(stub, claim.job, 'serverchan', true);
    await post(stub, '/finish', { jobId: claim.job.id, leaseToken: claim.job.leaseToken });
    const saved = (await post(stub, '/get', { jobId: claim.job.id })).job;
    expect(saved.pendingChannels).toEqual([]);
    expect(saved.receipts.telegram).toBeUndefined();
  });

  it('cancels disabled jobs and fences late results instead of reviving them', async () => {
    const stub = coordinator();
    await enqueue(stub);
    const first = (await post(stub, '/claim', {
      jobId: 'aggregate-1', enabledChannels: ['webhook', 'serverchan']
    })).job;
    await post(stub, '/cancel', { jobId: first.id, reason: 'subscription_disabled' });
    const late = await receipt(stub, first, 'serverchan', true);
    expect(late.accepted).toBe(false);
    expect((await post(stub, '/pending')).jobs).toHaveLength(0);
    expect((await post(stub, '/get', { jobId: first.id })).job.status).toBe('cancelled');
  });

  it('fenced rebasing retains healthy receipts and persists cancelled member tombstones through restart', async () => {
    const stub = coordinator();
    await enqueue(stub);
    const first = (await post(stub, '/claim', {
      jobId: 'aggregate-1', enabledChannels: ['webhook', 'serverchan']
    })).job;
    await receipt(stub, first, 'webhook', true);
    await receipt(stub, first, 'serverchan', false);
    await post(stub, '/finish', { jobId: first.id, leaseToken: first.leaseToken });
    const retry = (await post(stub, '/claim', {
      jobId: first.id, now: START + HOUR, enabledChannels: ['webhook', 'serverchan']
    })).job;
    const rebased = await post(stub, '/rebase', {
      jobId: retry.id, leaseToken: retry.leaseToken, now: START + HOUR,
      activeOccurrenceIds: ['occ-B'],
      payload: { title: 'Aggregate', content: 'Only valid B' },
      metadata: { tags: ['B'] }, droppedReasons: { 'occ-A': 'subscription_disabled' }
    });
    expect(rebased.accepted).toBe(true);
    expect(rebased.job.payload).toEqual({ title: 'Aggregate', content: 'Only valid B' });
    expect(rebased.job.receipts.webhook.status).toBe('success');
    expect(rebased.job.receipts.webhook.attempts).toBe(1);
    expect(rebased.job.pendingChannels).toEqual(['serverchan']);
    expect(rebased.job.attempts).toBe(2);
    expect(rebased.job.leaseToken).toBe(retry.leaseToken);
    const owners = (await post(stub, '/lookup', { occurrenceIds: ['occ-A', 'occ-B'], now: START + HOUR })).owners;
    expect(owners['occ-A']).toBe(retry.id);
    expect(owners['occ-B']).toBe(retry.id);
    const restarted = await runInDurableObject(stub, async (_instance, state) => {
      const instance = new DeliveryCoordinator(state, {});
      return (await instance.fetch(new Request('https://delivery.internal/get', {
        method: 'POST', body: JSON.stringify({ jobId: 'aggregate-1', now: START + HOUR })
      }))).json();
    });
    expect(restarted.job.occurrences.map((item) => item.id)).toEqual(['occ-B']);
    expect(restarted.job.cancelledOccurrences[0]).toMatchObject({ id: 'occ-A', status: 'cancelled' });
    expect(restarted.job.receipts.webhook.status).toBe('success');

    const late = await post(stub, '/rebase', {
      jobId: first.id, leaseToken: first.leaseToken, now: START + HOUR,
      activeOccurrenceIds: ['occ-B'], payload: { title: 'Wrong', content: 'Late stale write' }
    });
    expect(late.accepted).toBe(false);
    expect(late.job.payload.content).toBe('Only valid B');
    await receipt(stub, retry, 'serverchan', true, START + HOUR);
    const finished = await post(stub, '/finish', {
      jobId: retry.id, leaseToken: retry.leaseToken, now: START + HOUR
    });
    expect(finished.job.status).toBe('completed');
  });

  it('rebasing cannot add unowned members while reusing another aggregate’s success receipts', async () => {
    const stub = coordinator();
    await enqueue(stub);
    const first = (await post(stub, '/claim', {
      jobId: 'aggregate-1', enabledChannels: ['webhook', 'serverchan']
    })).job;
    const rejected = await post(stub, '/rebase', {
      jobId: first.id, leaseToken: first.leaseToken,
      activeOccurrenceIds: ['occ-B', 'not-owned'],
      payload: { title: 'Wrong', content: 'Unowned member' }
    });
    expect(rejected.accepted).toBe(false);
    expect(rejected.job.occurrences.map((item) => item.id)).toEqual(['occ-A', 'occ-B']);
    expect(rejected.job.payload.content).toBe('Original A + B payload');
  });

  it('successful receipts are immutable even if a duplicate callback reports failure', async () => {
    const stub = coordinator();
    await enqueue(stub);
    const first = (await post(stub, '/claim', {
      jobId: 'aggregate-1', enabledChannels: ['webhook', 'serverchan']
    })).job;
    await receipt(stub, first, 'webhook', true);
    await receipt(stub, first, 'webhook', false);
    const saved = (await post(stub, '/get', { jobId: first.id })).job;
    expect(saved.receipts.webhook.status).toBe('success');
    expect(saved.receipts.webhook.attempts).toBe(1);
    expect(saved.pendingChannels).toEqual(['serverchan']);
  });
});
