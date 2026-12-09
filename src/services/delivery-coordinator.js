import {
  createDeliveryJob,
  refreshDeliveryJob,
  transitionDeliveryJob,
  DELIVERY_HISTORY_MS
} from '../data/delivery-jobs.repo.js';

const OPERATIONS = new Set([
  '/enqueue', '/lookup', '/pending', '/claim', '/receipt',
  '/finish', '/cancel', '/get', '/last-fire', '/rebase'
]);

/**
 * One named SQLite Durable Object coordinates all aggregate delivery jobs.
 * Only state.storage is retained in memory: payloads, memberships, leases and
 * per-channel receipts survive object eviction/restarts. Provider calls stay
 * in the scheduler, outside the transaction. A crash after provider success
 * but before its receipt remains an unavoidable ambiguous-delivery window.
 */
export class DeliveryCoordinator {
  constructor(state, env) {
    this.storage = state.storage;
    this.env = env;
    if (!this.storage?.sql || typeof this.storage.transactionSync !== 'function') {
      throw new Error('DeliveryCoordinator requires SQLite Durable Object storage');
    }
    this.sql = this.storage.sql;
    // Initialization is synchronous; there is no await across which another
    // request could observe an incompletely initialized schema.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS delivery_jobs (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS delivery_jobs_status ON delivery_jobs(status, created_at);
      CREATE TABLE IF NOT EXISTS delivery_occurrences (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES delivery_jobs(id),
        sub_id TEXT NOT NULL,
        rule_id TEXT NOT NULL,
        expiry_cycle TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS delivery_occurrences_rule
        ON delivery_occurrences(sub_id, rule_id, expiry_cycle, created_at);
    `).toArray();
  }

  save(job) {
    this.sql.exec(`
      INSERT INTO delivery_jobs(id, status, created_at, data) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET status = excluded.status, data = excluded.data
    `, job.id, job.status, job.createdAt, JSON.stringify(job)).toArray();
  }

  load(jobId, now) {
    const rows = this.sql.exec('SELECT data FROM delivery_jobs WHERE id = ?', jobId).toArray();
    if (!rows.length) return null;
    const job = refreshDeliveryJob(JSON.parse(rows[0].data), now);
    this.save(job);
    return job;
  }

  lookup(ids) {
    const owners = Object.create(null);
    // Keep each query within SQLite's binding-count allowance.
    for (let offset = 0; offset < ids.length; offset += 100) {
      const selected = ids.slice(offset, offset + 100);
      const rows = this.sql.exec(
        `SELECT id, job_id FROM delivery_occurrences WHERE id IN (${selected.map(() => '?').join(',')})`,
        ...selected
      ).toArray();
      for (const row of rows) owners[row.id] = row.job_id;
    }
    return owners;
  }

  prune(now) {
    const cutoff = now - DELIVERY_HISTORY_MS;
    this.sql.exec(`DELETE FROM delivery_occurrences WHERE job_id IN (
      SELECT id FROM delivery_jobs WHERE created_at < ? AND status IN ('completed', 'cancelled', 'exhausted')
    )`, cutoff).toArray();
    this.sql.exec(`DELETE FROM delivery_jobs
      WHERE created_at < ? AND status IN ('completed', 'cancelled', 'exhausted')`, cutoff).toArray();
  }

  handle(operation, input, now) {
    this.prune(now);
    if (operation === '/enqueue') {
      const job = createDeliveryJob(input.job, now);
      const owners = this.lookup(job.occurrences.map((item) => item.id));
      const conflicts = Object.keys(owners);
      // All-or-none membership: a partially overlapping snapshot must be
      // reformatted by the scheduler before it can become a new aggregate.
      if (conflicts.length) return { created: false, conflicts, job: null };
      if (this.load(job.id, now)) throw new Error('Delivery job ID already exists');
      this.save(job);
      for (const item of job.occurrences) {
        this.sql.exec(`INSERT INTO delivery_occurrences
          (id, job_id, sub_id, rule_id, expiry_cycle, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
        item.id, job.id, item.subId, item.ruleId, item.expiryCycle, now).toArray();
      }
      return { created: true, conflicts: [], job };
    }
    if (operation === '/lookup') return { owners: this.lookup(input.occurrenceIds || []) };
    if (operation === '/pending') {
      const rows = this.sql.exec(`SELECT data FROM delivery_jobs
        WHERE status IN ('pending', 'leased') ORDER BY created_at, id`).toArray();
      const jobs = rows.map((row) => refreshDeliveryJob(JSON.parse(row.data), now));
      for (const job of jobs) this.save(job);
      return { jobs: jobs.filter((job) => job.status === 'pending' || job.status === 'leased') };
    }
    if (operation === '/last-fire') {
      const [row] = this.sql.exec(`SELECT MAX(created_at) AS last_fire FROM delivery_occurrences
        WHERE sub_id = ? AND rule_id = ? AND expiry_cycle = ?`,
      input.subId, input.ruleId, input.expiryCycle).toArray();
      return { lastFireAt: row?.last_fire == null ? null : new Date(row.last_fire).toISOString() };
    }
    const output = transitionDeliveryJob(this.load(input.jobId, now), operation, input, now);
    if (output.job) this.save(output.job);
    return output;
  }

  async fetch(request) {
    const operation = new URL(request.url).pathname;
    if (request.method !== 'POST') return Response.json({ error: 'method_not_allowed' }, { status: 405 });
    if (!OPERATIONS.has(operation)) return Response.json({ error: 'not_found' }, { status: 404 });
    let input;
    try {
      input = await request.json();
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid request');
      const now = Number(input.now ?? Date.now());
      if (!Number.isFinite(now)) throw new Error('Invalid delivery time');
      // No asynchronous work or live SQL cursor crosses this transaction.
      const output = this.storage.transactionSync(() => this.handle(operation, input, now));
      return Response.json(output);
    } catch (error) {
      return Response.json({ error: error?.message || 'delivery_storage_error' }, { status: 400 });
    }
  }
}
