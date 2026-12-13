/**
 * Persistent aggregate delivery jobs. SQLite Durable Objects are authoritative
 * in production. The bounded KV path is for legacy tests/development only:
 * its local mutex cannot provide cross-isolate or cross-region consistency.
 */
const HOUR_MS = 3_600_000;
export const DELIVERY_LIFETIME_MS = 48 * HOUR_MS;
export const DELIVERY_HISTORY_MS = 60 * 24 * HOUR_MS;
const LEASE_MS = 5 * 60_000;
const MAX_ATTEMPTS = 5;
const MAX_FALLBACK_JOBS = 256;
const MAX_FALLBACK_BYTES = 4 * 1024 * 1024;
const TERMINAL = new Set(['completed', 'cancelled', 'exhausted']);
const fallbackLocks = new WeakMap();

export function ruleFingerprint(rule) {
  const parts = [
    rule.type, rule.value, rule.unit, rule.repeatInterval || null,
    rule.repeatUntil || 'renewed'
  ];
  if (rule.type === 'before_expiry' && rule.matchMode === 'exact') {
    parts.push('exact');
  }
  if (rule.repeatInWindow === 'once' || rule.repeatInWindow === 'every_hour') {
    parts.push('rw:' + rule.repeatInWindow);
  }
  return JSON.stringify(parts);
}

/** IDs depend on the subscription, rule, expiry cycle and logical trigger,
 * never the time at which a failed delivery happens to be retried. */
export async function buildOccurrenceId({ subId, ruleId, expiryCycle, trigger }) {
  const input = JSON.stringify([subId, ruleId, expiryCycle, trigger]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return 'occ:' + Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function createDeliveryJob(input, now) {
  if (!input || typeof input.id !== 'string' || !input.id ||
      typeof input.payload?.title !== 'string' || typeof input.payload?.content !== 'string' ||
      !Array.isArray(input.occurrences) || input.occurrences.length === 0 ||
      input.occurrences.length > 500 || !Array.isArray(input.channels)) {
    throw new Error('Invalid delivery job');
  }
  const ids = input.occurrences.map((item) => item?.id);
  if (ids.some((id) => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length ||
      input.occurrences.some((item) => !item.subId || !item.ruleId || !item.expiryCycle || !item.trigger)) {
    throw new Error('Invalid delivery occurrence membership');
  }
  const channels = [...new Set(input.channels.filter((channel) => typeof channel === 'string' && channel))];
  const receipts = Object.fromEntries(channels.map((channel) => [channel, {
    status: 'pending', attempts: 0, updatedAt: now, result: null
  }]));
  return {
    id: input.id,
    payload: { ...input.payload },
    metadata: input.metadata || {},
    renderConfig: input.renderConfig ? {
      TIMEZONE: input.renderConfig.TIMEZONE || 'UTC',
      SHOW_LUNAR: input.renderConfig.SHOW_LUNAR === true
    } : null,
    occurrences: input.occurrences,
    cancelledOccurrences: [],
    channels,
    receipts,
    pendingChannels: [...channels],
    createdAt: now,
    updatedAt: now,
    expiresAt: now + DELIVERY_LIFETIME_MS,
    nextAttemptAt: now,
    attempts: 0,
    leaseToken: null,
    leaseUntil: 0,
    status: channels.length ? 'pending' : 'cancelled',
    reason: channels.length ? null : 'channels_disabled'
  };
}

function clearLease(job) {
  job.leaseToken = null;
  job.leaseUntil = 0;
}

export function refreshDeliveryJob(job, now) {
  job.pendingChannels = job.channels.filter((channel) =>
    !['success', 'disabled'].includes(job.receipts[channel]?.status)
  );
  if (TERMINAL.has(job.status)) return job;
  // An in-flight final attempt may still write its receipts. Do not exhaust
  // it merely because its attempt counter has reached five.
  if (now >= job.expiresAt) {
    job.status = 'exhausted';
    job.reason = 'delivery_expired_48h';
    clearLease(job);
  } else if (job.status === 'leased' && now >= job.leaseUntil) {
    job.status = 'pending';
    clearLease(job);
  }
  if (job.status === 'pending') {
    if (job.pendingChannels.length === 0) {
      job.status = job.channels.some((channel) => job.receipts[channel].status === 'disabled')
        ? 'cancelled' : 'completed';
    } else if (job.attempts >= MAX_ATTEMPTS) {
      job.status = 'exhausted';
      job.reason = 'delivery_attempts_exhausted';
    }
  }
  return job;
}

/** Shared state machine; the coordinator invokes it inside transactionSync. */
export function transitionDeliveryJob(job, operation, input, now) {
  if (!job) return { job: null, claimed: false, accepted: false };
  refreshDeliveryJob(job, now);
  if (operation === '/cancel') {
    if (!TERMINAL.has(job.status)) {
      job.status = 'cancelled';
      job.reason = String(input.reason || 'stale_occurrence').slice(0, 256);
      job.updatedAt = now;
      clearLease(job);
    }
    return { job };
  }
  if (operation === '/claim') {
    if (job.status !== 'pending') return { claimed: false, job };
    const enabled = new Set(input.enabledChannels || job.channels);
    for (const channel of job.pendingChannels) {
      if (!enabled.has(channel)) {
        job.receipts[channel] = { ...job.receipts[channel], status: 'disabled', updatedAt: now };
      }
    }
    refreshDeliveryJob(job, now);
    if (job.status !== 'pending' || now < job.nextAttemptAt) return { claimed: false, job };
    job.attempts++;
    job.status = 'leased';
    job.leaseToken = crypto.randomUUID();
    job.leaseUntil = Math.min(now + LEASE_MS, job.expiresAt);
    // Align to Cron's hourly boundary so response latency does not postpone a
    // retry by an entire extra hour. Attempts occur at +0/+1/+3/+7/+15 hours.
    job.nextAttemptAt = Math.floor(now / HOUR_MS) * HOUR_MS + 2 ** (job.attempts - 1) * HOUR_MS;
    job.updatedAt = now;
    return { claimed: true, job };
  }
  if (operation === '/get') return { job };
  const ownsLease = job.status === 'leased' && job.leaseToken === input.leaseToken && now < job.leaseUntil;
  if (!ownsLease) return { accepted: false, job };
  if (operation === '/rebase') {
    const ids = input.activeOccurrenceIds;
    const owned = new Set(job.occurrences.map((item) => item.id));
    if (!Array.isArray(ids) || ids.length === 0 || new Set(ids).size !== ids.length ||
        ids.some((id) => !owned.has(id)) ||
        typeof input.payload?.title !== 'string' || typeof input.payload?.content !== 'string') {
      return { accepted: false, job };
    }
    const active = new Set(ids);
    const dropped = job.occurrences.filter((item) => !active.has(item.id));
    // The original membership index remains owned, so cancelled members are
    // tombstones rather than candidates that could be delivered again. Healthy
    // channel receipts apply to the surviving subset and must never be reset.
    job.cancelledOccurrences = [
      ...(job.cancelledOccurrences || []),
      ...dropped.map((item) => ({
        id: item.id, subId: item.subId, ruleId: item.ruleId,
        expiryCycle: item.expiryCycle, trigger: item.trigger,
        status: 'cancelled', reason: input.droppedReasons?.[item.id] || 'stale_occurrence',
        cancelledAt: now
      }))
    ];
    job.occurrences = job.occurrences.filter((item) => active.has(item.id));
    job.payload = { title: input.payload.title, content: input.payload.content };
    job.metadata = input.metadata || job.metadata;
    job.updatedAt = now;
    return { accepted: true, job };
  }
  if (operation === '/receipt') {
    const result = input.result;
    if (!result || !job.pendingChannels.includes(result.channel) || typeof result.success !== 'boolean') {
      return { accepted: false, job };
    }
    job.receipts[result.channel] = {
      status: result.success ? 'success' : 'failed',
      attempts: job.receipts[result.channel].attempts + 1,
      updatedAt: now,
      result
    };
    job.updatedAt = now;
    refreshDeliveryJob(job, now);
    return { accepted: true, job };
  }
  if (operation === '/finish') {
    job.status = 'pending';
    job.updatedAt = now;
    clearLease(job);
    refreshDeliveryJob(job, now);
    return { accepted: true, job };
  }
  throw new Error('Unknown delivery operation');
}

async function withFallbackLock(kv, key, operation) {
  let locks = fallbackLocks.get(kv);
  if (!locks) { locks = new Map(); fallbackLocks.set(kv, locks); }
  const previous = locks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  locks.set(key, current);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (locks.get(key) === current) locks.delete(key);
  }
}

function allMemberships(job) {
  return [...job.occurrences, ...(job.cancelledOccurrences || [])];
}

async function fallbackRequest(env, operation, input) {
  const key = `delivery_jobs:v1:${env.COORDINATOR_KEY || 'default'}`;
  return withFallbackLock(env.SUBSCRIPTIONS_KV, key, async () => {
    const now = input.now ?? Date.now();
    const raw = await env.SUBSCRIPTIONS_KV.get(key);
    const stored = raw ? JSON.parse(raw) : { jobs: [] };
    if (!Array.isArray(stored.jobs)) throw new Error('Invalid persisted delivery jobs');
    const jobs = stored.jobs
      .map((job) => refreshDeliveryJob(job, now))
      .filter((job) => !TERMINAL.has(job.status) || job.createdAt >= now - DELIVERY_HISTORY_MS);
    let output;
    if (operation === '/enqueue') {
      const candidate = createDeliveryJob(input.job, now);
      const owned = new Set(jobs.flatMap((job) => allMemberships(job).map((item) => item.id)));
      const conflicts = candidate.occurrences.map((item) => item.id).filter((id) => owned.has(id));
      if (conflicts.length) output = { created: false, conflicts, job: null };
      else {
        if (jobs.length >= MAX_FALLBACK_JOBS) throw new Error('KV-only delivery queue capacity exceeded');
        if (jobs.some((job) => job.id === candidate.id)) throw new Error('Delivery job ID already exists');
        jobs.push(candidate);
        output = { created: true, conflicts: [], job: candidate };
      }
    } else if (operation === '/lookup') {
      const selected = new Set(input.occurrenceIds || []);
      const owners = Object.create(null);
      for (const job of jobs) {
        for (const item of allMemberships(job)) if (selected.has(item.id)) owners[item.id] = job.id;
      }
      output = { owners };
    } else if (operation === '/pending') {
      output = { jobs: jobs.filter((job) => !TERMINAL.has(job.status)) };
    } else if (operation === '/last-fire') {
      const times = jobs.filter((job) => allMemberships(job).some((item) =>
        item.subId === input.subId && item.ruleId === input.ruleId && item.expiryCycle === input.expiryCycle
      )).map((job) => job.createdAt);
      output = { lastFireAt: times.length ? new Date(Math.max(...times)).toISOString() : null };
    } else {
      output = transitionDeliveryJob(jobs.find((job) => job.id === input.jobId), operation, input, now);
    }
    const encoded = JSON.stringify({ jobs });
    if (new TextEncoder().encode(encoded).length > MAX_FALLBACK_BYTES) {
      throw new Error('KV-only delivery queue byte capacity exceeded');
    }
    await env.SUBSCRIPTIONS_KV.put(key, encoded, { expirationTtl: DELIVERY_HISTORY_MS / 1000 });
    return JSON.parse(JSON.stringify(output));
  });
}

export function createDeliveryJobsRepository(env) {
  const namespace = env.DELIVERY_COORDINATOR;
  if (!namespace && String(env.REQUIRE_COORDINATORS) === 'true') {
    throw new Error('DELIVERY_COORDINATOR binding is required');
  }
  if (namespace && (typeof namespace.get !== 'function' || typeof namespace.idFromName !== 'function')) {
    throw new Error('Invalid DELIVERY_COORDINATOR binding');
  }
  const stub = namespace?.get(namespace.idFromName(env.COORDINATOR_KEY || 'default'));
  const request = async (operation, body = {}) => {
    const input = { now: Date.now(), ...body };
    if (!stub) return fallbackRequest(env, operation, input);
    const response = await stub.fetch(new Request(`https://delivery.internal${operation}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input)
    }));
    // Consume cross-Worker bodies on success AND error; leaving an error
    // stream unread keeps its Durable Object storage context alive.
    const result = await response.json();
    if (!response.ok) throw new Error(`DELIVERY_COORDINATOR ${operation} failed (${response.status})`);
    return result;
  };
  return {
    enqueue: (job, now) => request('/enqueue', { job, ...(now === undefined ? {} : { now }) }),
    lookup: async (occurrenceIds) => (await request('/lookup', { occurrenceIds })).owners,
    pending: async (now) => (await request('/pending', { ...(now === undefined ? {} : { now }) })).jobs,
    claim: async (jobId, now, enabledChannels) => {
      const result = await request('/claim', { jobId, now, enabledChannels });
      return result.claimed ? result.job : null;
    },
    rebase: (jobId, leaseToken, changes, now) => request('/rebase', { ...changes, jobId, leaseToken, now }),
    receipt: (jobId, leaseToken, result, now) => request('/receipt', { jobId, leaseToken, result, now }),
    finish: (jobId, leaseToken, now) => request('/finish', { jobId, leaseToken, now }),
    cancel: async (jobId, reason, now) => (await request('/cancel', { jobId, reason, now })).job,
    get: async (jobId) => (await request('/get', { jobId })).job,
    lastFire: async (subId, ruleId, expiryCycle) =>
      (await request('/last-fire', { subId, ruleId, expiryCycle })).lastFireAt
  };
}
