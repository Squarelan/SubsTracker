// @ts-check
import {
  RETENTION_MS,
  DEFAULT_RETENTION_DAYS,
  decideTransition,
  getLocalDayInTimezone,
  isValidCalendarDay
} from '../core/subscription-modes.js';

const DEFAULT_INSTANCE = 'default';
const MUTATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BATCH = 100;

function parseJson(raw, fallback = null) {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function makeStablePaymentId(subId, payment, index) {
  if (payment && typeof payment.id === 'string' && payment.id.trim()) {
    return payment.id.trim();
  }
  const datePart = String(payment?.date || '').slice(0, 19);
  const amtPart = Number(payment?.amount ?? 0).toFixed(2);
  const curPart = String(payment?.currency || 'CNY').toUpperCase();
  return `legacy-${subId}-${index}-${datePart}-${amtPart}-${curPart}`;
}

function rowToSummary(row) {
  if (!row) return null;
  const doc = parseJson(row.document_json, null);
  return {
    id: row.id,
    revision: Number(row.revision) || 0,
    lifecycleState: row.state,
    subscriptionMode: row.mode,
    expiryDay: row.expiry_day || null,
    processedAt: row.processed_at || null,
    purgeAt: row.purge_at || null,
    document: doc
      ? {
          ...doc,
          id: row.id,
          revision: Number(row.revision) || 0,
          lifecycleState: row.state,
          subscriptionMode: row.mode,
          expiryDay: row.expiry_day || null,
          processedAt: row.processed_at || null,
          purgeAt: row.purge_at || null
        }
      : null
  };
}

/**
 * 订阅生命周期强一致 SQLite Durable Object。
 * 独立于 IconCoordinator，按 instance 隔离 records / mutations / ledger / outbox。
 */
export class SubscriptionLifecycle {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this._initialized = false;
  }

  ensureSchema() {
    if (this._initialized) return;
    const sql = this.state.storage.sql;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS records (
        instance TEXT NOT NULL,
        id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        state TEXT NOT NULL,
        mode TEXT NOT NULL,
        expiry_day TEXT,
        processed_at TEXT,
        purge_at TEXT,
        document_json TEXT NOT NULL,
        PRIMARY KEY (instance, id)
      )
    `);
    sql.exec(`CREATE INDEX IF NOT EXISTS idx_records_state_expiry ON records (instance, state, expiry_day)`);
    sql.exec(`CREATE INDEX IF NOT EXISTS idx_records_state_purge ON records (instance, state, purge_at)`);
    sql.exec(`
      CREATE TABLE IF NOT EXISTS mutations (
        instance TEXT NOT NULL,
        actor TEXT NOT NULL,
        mutation_id TEXT NOT NULL,
        request_digest TEXT NOT NULL,
        result_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (instance, actor, mutation_id)
      )
    `);
    sql.exec(`
      CREATE TABLE IF NOT EXISTS ledger (
        instance TEXT NOT NULL,
        sub_id TEXT NOT NULL,
        payment_id TEXT NOT NULL,
        paid_at TEXT NOT NULL,
        amount REAL NOT NULL,
        currency TEXT NOT NULL,
        category TEXT NOT NULL,
        custom_type TEXT NOT NULL,
        sub_deleted INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (instance, sub_id, payment_id)
      )
    `);
    sql.exec(`
      CREATE TABLE IF NOT EXISTS outbox (
        instance TEXT NOT NULL,
        sub_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (instance, sub_id, revision, kind)
      )
    `);
    this._initialized = true;
  }

  _readRecord(instance, id) {
    return (
      this.state.storage.sql
        .exec(
          `SELECT instance, id, revision, state, mode, expiry_day, processed_at, purge_at, document_json
           FROM records WHERE instance = ? AND id = ?`,
          instance,
          id
        )
        .toArray()[0] || null
    );
  }

  _syncLedger(instance, subId, doc, subDeleted = 0) {
    const sql = this.state.storage.sql;
    const history = Array.isArray(doc?.paymentHistory) ? doc.paymentHistory : [];
    const category = String(doc?.category || '');
    const customType = String(doc?.customType || '');
    const fallbackCurrency = String(doc?.currency || 'CNY').toUpperCase();
    for (let i = 0; i < history.length; i++) {
      const p = history[i];
      if (!p || typeof p !== 'object') continue;
      const amt = Number(p.amount);
      if (!Number.isFinite(amt) || amt < 0) continue;
      const paymentId = makeStablePaymentId(subId, p, i);
      const paidAt = String(p.date || doc?.startDate || '');
      const currency = String(p.currency || fallbackCurrency).toUpperCase();
      sql.exec(
        `INSERT INTO ledger (instance, sub_id, payment_id, paid_at, amount, currency, category, custom_type, sub_deleted)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(instance, sub_id, payment_id) DO UPDATE SET
           paid_at = excluded.paid_at,
           amount = excluded.amount,
           currency = excluded.currency,
           category = excluded.category,
           custom_type = excluded.custom_type,
           sub_deleted = MAX(ledger.sub_deleted, excluded.sub_deleted)`,
        instance,
        subId,
        paymentId,
        paidAt,
        amt,
        currency,
        category,
        customType,
        subDeleted ? 1 : 0
      );
    }
  }

  _clearLedgerForSub(instance, subId) {
    this.state.storage.sql.exec(
      `DELETE FROM ledger WHERE instance = ? AND sub_id = ? AND sub_deleted = 0`,
      instance,
      subId
    );
  }

  _readMutation(instance, actor, mutationId) {
    return (
      this.state.storage.sql
        .exec(
          `SELECT request_digest, result_json, expires_at FROM mutations
           WHERE instance = ? AND actor = ? AND mutation_id = ?`,
          instance,
          actor,
          mutationId
        )
        .toArray()[0] || null
    );
  }

  _saveMutation(instance, actor, mutationId, digest, result, nowMs) {
    this.state.storage.sql.exec(
      `INSERT INTO mutations (instance, actor, mutation_id, request_digest, result_json, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(instance, actor, mutation_id) DO UPDATE SET
         request_digest = excluded.request_digest,
         result_json = excluded.result_json,
         expires_at = excluded.expires_at`,
      instance,
      actor,
      mutationId,
      digest,
      JSON.stringify(result),
      nowMs + MUTATION_TTL_MS
    );
  }

  async fetch(request) {
    this.ensureSchema();
    const reply = (body, status = 200) => Response.json(body, { status });
    if (request.method !== 'POST') return reply({ success: false, code: 'method_not_allowed' }, 405);

    let body;
    try {
      body = await request.json();
    } catch {
      return reply({ success: false, code: 'invalid_json', message: '请求体不是合法 JSON' }, 400);
    }

    const path = new URL(request.url).pathname;
    const instance = (typeof body?.instance === 'string' && body.instance.trim()) || DEFAULT_INSTANCE;
    const nowIso =
      typeof body?.now === 'string' && Number.isFinite(Date.parse(body.now))
        ? new Date(body.now).toISOString()
        : new Date().toISOString();
    const nowMs = Date.parse(nowIso);
    const sql = this.state.storage.sql;

    if (path === '/status') {
      const counts = sql
        .exec(
          `SELECT state, COUNT(*) AS cnt FROM records WHERE instance = ? GROUP BY state`,
          instance
        )
        .toArray();
      const pendingOutbox =
        sql
          .exec(`SELECT COUNT(*) AS cnt FROM outbox WHERE instance = ? AND status = 'pending'`, instance)
          .toArray()[0]?.cnt || 0;
      return reply({
        success: true,
        ready: true,
        counts: Object.fromEntries(counts.map((r) => [r.state, Number(r.cnt) || 0])),
        pendingOutbox: Number(pendingOutbox) || 0
      });
    }

    if (path === '/get') {
      const id = typeof body?.id === 'string' ? body.id.trim() : '';
      if (!id) return reply({ success: false, code: 'invalid_id', message: '订阅 ID 无效' }, 422);
      const rec = rowToSummary(this._readRecord(instance, id));
      return reply({ success: true, record: rec });
    }

    if (path === '/list-all') {
      const rows = sql
        .exec(
          `SELECT instance, id, revision, state, mode, expiry_day, processed_at, purge_at, document_json
           FROM records WHERE instance = ?`,
          instance
        )
        .toArray();
      return reply({
        success: true,
        records: rows.map(rowToSummary)
      });
    }

    if (path === '/list-history') {
      const stateFilter = body?.state === 'archived' ? 'archived' : 'trashed';
      const query = typeof body?.q === 'string' ? body.q.trim().toLowerCase() : '';
      const limit = Math.max(1, Math.min(100, Number(body?.limit) || 30));
      const cursor = typeof body?.cursor === 'string' && body.cursor.includes('|') ? body.cursor : null;
      const rows = cursor
        ? sql
            .exec(
              `SELECT instance, id, revision, state, mode, expiry_day, processed_at, purge_at, document_json
               FROM records
               WHERE instance = ? AND state = ?
                 AND (processed_at < ? OR (processed_at = ? AND id < ?))
               ORDER BY processed_at DESC, id DESC
               LIMIT ?`,
              instance,
              stateFilter,
              cursor.split('|')[0],
              cursor.split('|')[0],
              cursor.split('|')[1],
              limit + 50
            )
            .toArray()
        : sql
            .exec(
              `SELECT instance, id, revision, state, mode, expiry_day, processed_at, purge_at, document_json
               FROM records
               WHERE instance = ? AND state = ?
               ORDER BY processed_at DESC, id DESC
               LIMIT ?`,
              instance,
              stateFilter,
              limit + 50
            )
            .toArray();

      const matched = [];
      for (const row of rows) {
        const summary = rowToSummary(row);
        if (!summary || !summary.document) continue;
        if (query) {
          const hay = [
            summary.document.name,
            summary.document.category,
            summary.document.customType,
            summary.document.notes,
            summary.id
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          if (!hay.includes(query)) continue;
        }
        matched.push({
          ...summary.document,
          lifecycleState: summary.lifecycleState,
          revision: summary.revision,
          processedAt: summary.processedAt,
          purgeAt: summary.purgeAt,
          retentionDays: summary.lifecycleState === 'trashed' ? DEFAULT_RETENTION_DAYS : null,
          canRestore:
            summary.lifecycleState === 'archived' ||
            (summary.lifecycleState === 'trashed' &&
              !!summary.purgeAt &&
              nowMs < Date.parse(summary.purgeAt))
        });
        if (matched.length >= limit + 1) break;
      }

      const hasMore = matched.length > limit;
      const items = hasMore ? matched.slice(0, limit) : matched;
      const last = items[items.length - 1];
      const nextCursor = hasMore && last ? `${last.processedAt || ''}|${last.id}` : null;
      return reply({
        success: true,
        items,
        nextCursor,
        serverNow: nowIso,
        retentionDays: DEFAULT_RETENTION_DAYS
      });
    }

    if (path === '/upsert') {
      const id = typeof body?.id === 'string' ? body.id.trim() : '';
      const doc = body?.document;
      if (!id || !doc || typeof doc !== 'object') {
        return reply({ success: false, code: 'invalid_payload', message: '缺少订阅 ID 或文档' }, 422);
      }
      const actor = (typeof body?.actor === 'string' && body.actor.trim()) || 'admin';
      const mutationId = typeof body?.mutationId === 'string' && body.mutationId.trim() ? body.mutationId.trim() : null;
      const hasExpected = body?.expectedRevision !== undefined && body?.expectedRevision !== null;
      const expectedRevision = hasExpected ? Number(body.expectedRevision) : null;
      const allowInsertIfMissing = body?.allowInsertIfMissing !== false;
      const requestDigest = JSON.stringify({ id, expectedRevision, doc });

      const outcome = this.state.storage.transactionSync(() => {
        if (mutationId) {
          const prevMut = this._readMutation(instance, actor, mutationId);
          if (prevMut) {
            if (prevMut.request_digest !== requestDigest) {
              return {
                status: 409,
                body: {
                  success: false,
                  code: 'MUTATION_CONFLICT',
                  message: '同一 mutationId 已用于不同请求内容'
                }
              };
            }
            return { status: 200, body: { ...parseJson(prevMut.result_json, {}), replayed: true } };
          }
        }

        const existingRow = this._readRecord(instance, id);
        if (existingRow && existingRow.state === 'purged') {
          return {
            status: 409,
            body: {
              success: false,
              code: 'STATE_CONFLICT',
              currentRevision: Number(existingRow.revision) || 0,
              message: '该记录已被永久清理，无法修改'
            }
          };
        }
        if (existingRow && existingRow.state !== 'normal' && body?.allowNonNormal !== true) {
          return {
            status: 409,
            body: {
              success: false,
              code: 'STATE_CONFLICT',
              currentRevision: Number(existingRow.revision) || 0,
              message: '已归档或回收站记录为只读，请先恢复后再编辑'
            }
          };
        }
        if (!existingRow && !allowInsertIfMissing) {
          return {
            status: 404,
            body: { success: false, code: 'NOT_FOUND', message: '订阅不存在' }
          };
        }

        const currentRev = existingRow ? Number(existingRow.revision) || 0 : 0;
        if (hasExpected && Number.isFinite(expectedRevision) && expectedRevision !== currentRev) {
          return {
            status: 409,
            body: {
              success: false,
              code: 'REVISION_CONFLICT',
              currentRevision: currentRev,
              message: '该订阅已被其他设备更新，请刷新后重试'
            }
          };
        }

        const nextRev = existingRow ? currentRev + 1 : Math.max(1, Number(doc.revision) || 1);
        const nextState = existingRow ? existingRow.state : 'normal';
        const nextMode = String(doc.subscriptionMode || 'cycle');
        const nextExpiryDay = doc.expiryDay && isValidCalendarDay(doc.expiryDay) ? doc.expiryDay : null;
        const storedDoc = {
          ...doc,
          id,
          subscriptionMode: nextMode,
          expiryDay: nextExpiryDay,
          lifecycleState: nextState,
          revision: nextRev,
          processedAt: existingRow ? existingRow.processed_at : null,
          purgeAt: existingRow ? existingRow.purge_at : null
        };

        sql.exec(
          `INSERT INTO records (instance, id, revision, state, mode, expiry_day, processed_at, purge_at, document_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(instance, id) DO UPDATE SET
             revision = excluded.revision,
             state = excluded.state,
             mode = excluded.mode,
             expiry_day = excluded.expiry_day,
             processed_at = excluded.processed_at,
             purge_at = excluded.purge_at,
             document_json = excluded.document_json`,
          instance,
          id,
          nextRev,
          nextState,
          nextMode,
          nextExpiryDay,
          storedDoc.processedAt,
          storedDoc.purgeAt,
          JSON.stringify(storedDoc)
        );

        const result = { success: true, record: rowToSummary(this._readRecord(instance, id)) };
        if (mutationId) {
          this._saveMutation(instance, actor, mutationId, requestDigest, { success: true, id, revision: nextRev }, nowMs);
        }
        return { status: 200, body: result };
      });

      return reply(outcome.body, outcome.status);
    }

    if (path === '/transition') {
      const id = typeof body?.id === 'string' ? body.id.trim() : '';
      const timezone = typeof body?.timezone === 'string' ? body.timezone.trim() : 'Asia/Shanghai';
      const taskRevision = body?.taskRevision !== undefined ? Number(body.taskRevision) : undefined;
      const forceAction = body?.action || null; // optional explicit test/repair action

      const outcome = this.state.storage.transactionSync(() => {
        const row = this._readRecord(instance, id);
        if (!row) return { status: 404, body: { success: false, code: 'NOT_FOUND', transition: 'none' } };
        const summary = rowToSummary(row);
        if (!summary) return { status: 404, body: { success: false, code: 'NOT_FOUND', transition: 'none' } };

        const candidate = {
          ...(summary.document || {}),
          id: summary.id,
          revision: summary.revision,
          taskRevision: taskRevision !== undefined ? taskRevision : summary.revision,
          lifecycleState: summary.lifecycleState,
          subscriptionMode: summary.subscriptionMode,
          expiryDay: summary.expiryDay,
          processedAt: summary.processedAt,
          purgeAt: summary.purgeAt
        };
        const transition = forceAction || decideTransition(candidate, nowIso, timezone);
        if (transition === 'none') {
          return { status: 200, body: { success: true, transition: 'none', record: summary } };
        }

        const nextRev = summary.revision + 1;
        if (transition === 'archive') {
          const updated = {
            ...(summary.document || {}),
            id,
            revision: nextRev,
            lifecycleState: 'archived',
            processedAt: nowIso,
            purgeAt: null
          };
          this._syncLedger(instance, id, summary.document, 0);
          sql.exec(
            `UPDATE records SET revision = ?, state = 'archived', processed_at = ?, purge_at = NULL, document_json = ?
             WHERE instance = ? AND id = ?`,
            nextRev,
            nowIso,
            JSON.stringify(updated),
            instance,
            id
          );
          sql.exec(
            `INSERT OR REPLACE INTO outbox (instance, sub_id, revision, kind, status, attempts, last_error, updated_at)
             VALUES (?, ?, ?, 'freeze_reminders', 'pending', 0, NULL, ?)`,
            instance,
            id,
            nextRev,
            nowIso
          );
          return { status: 200, body: { success: true, transition: 'archive', record: rowToSummary(this._readRecord(instance, id)) } };
        }

        if (transition === 'trash') {
          const purgeAt = new Date(nowMs + RETENTION_MS).toISOString();
          const updated = {
            ...(summary.document || {}),
            id,
            revision: nextRev,
            lifecycleState: 'trashed',
            processedAt: nowIso,
            purgeAt
          };
          this._syncLedger(instance, id, summary.document, 0);
          sql.exec(
            `UPDATE records SET revision = ?, state = 'trashed', processed_at = ?, purge_at = ?, document_json = ?
             WHERE instance = ? AND id = ?`,
            nextRev,
            nowIso,
            purgeAt,
            JSON.stringify(updated),
            instance,
            id
          );
          sql.exec(
            `INSERT OR REPLACE INTO outbox (instance, sub_id, revision, kind, status, attempts, last_error, updated_at)
             VALUES (?, ?, ?, 'freeze_reminders', 'pending', 0, NULL, ?)`,
            instance,
            id,
            nextRev,
            nowIso
          );
          return { status: 200, body: { success: true, transition: 'trash', record: rowToSummary(this._readRecord(instance, id)) } };
        }

        if (transition === 'purge') {
          // 清理前先固化最小去标识化账本，再抹除正文并写入最小墓碑。
          this._syncLedger(instance, id, summary.document, 1);
          const tombstone = { id, revision: nextRev, lifecycleState: 'purged', processedAt: nowIso };
          sql.exec(
            `UPDATE records SET revision = ?, state = 'purged', expiry_day = NULL, processed_at = ?, purge_at = ?, document_json = ?
             WHERE instance = ? AND id = ?`,
            nextRev,
            row.processed_at || nowIso,
            row.purge_at || nowIso,
            JSON.stringify(tombstone),
            instance,
            id
          );
          for (const kind of ['purge_reminders', 'purge_icon', 'purge_kv']) {
            sql.exec(
              `INSERT OR REPLACE INTO outbox (instance, sub_id, revision, kind, status, attempts, last_error, updated_at)
               VALUES (?, ?, ?, ?, 'pending', 0, NULL, ?)`,
              instance,
              id,
              nextRev,
              kind,
              nowIso
            );
          }
          return { status: 200, body: { success: true, transition: 'purge', record: rowToSummary(this._readRecord(instance, id)) } };
        }

        return { status: 200, body: { success: true, transition: 'none', record: summary } };
      });

      return reply(outcome.body, outcome.status);
    }

    if (path === '/restore') {
      const id = typeof body?.id === 'string' ? body.id.trim() : '';
      const actor = (typeof body?.actor === 'string' && body.actor.trim()) || 'admin';
      const mutationId = typeof body?.mutationId === 'string' && body.mutationId.trim() ? body.mutationId.trim() : null;
      const expectedRevision = body?.expectedRevision !== undefined && body?.expectedRevision !== null ? Number(body.expectedRevision) : null;
      const requestDigest = JSON.stringify({ op: 'restore', id, expectedRevision });

      const outcome = this.state.storage.transactionSync(() => {
        if (mutationId) {
          const prevMut = this._readMutation(instance, actor, mutationId);
          if (prevMut) {
            if (prevMut.request_digest !== requestDigest) {
              return { status: 409, body: { success: false, code: 'MUTATION_CONFLICT', message: '同一 mutationId 已用于不同请求内容' } };
            }
            const cached = parseJson(prevMut.result_json, {});
            return { status: 200, body: { ...cached, replayed: true, record: rowToSummary(this._readRecord(instance, id)) } };
          }
        }

        const row = this._readRecord(instance, id);
        if (!row) {
          return { status: 404, body: { success: false, code: 'NOT_FOUND', message: '记录不存在' } };
        }
        if (row.state === 'purged') {
          return { status: 410, body: { success: false, code: 'RESTORE_WINDOW_CLOSED', message: '记录已过恢复期限并被清理' } };
        }
        if (row.state === 'normal') {
          return { status: 409, body: { success: false, code: 'STATE_CONFLICT', currentRevision: Number(row.revision) || 0, message: '记录已处于正常状态' } };
        }
        if (row.state === 'trashed' && row.purge_at && nowMs >= Date.parse(row.purge_at)) {
          return { status: 410, body: { success: false, code: 'RESTORE_WINDOW_CLOSED', message: '超过 7 天恢复期限，无法恢复' } };
        }
        const currentRev = Number(row.revision) || 0;
        if (expectedRevision !== null && Number.isFinite(expectedRevision) && expectedRevision !== currentRev) {
          return { status: 409, body: { success: false, code: 'REVISION_CONFLICT', currentRevision: currentRev, message: '记录版本已变化，请刷新后重试' } };
        }

        const doc = parseJson(row.document_json, {}) || {};
        const nextRev = currentRev + 1;
        const nextAction = row.mode === 'once' ? 'keep' : null;
        const restored = {
          ...doc,
          id,
          revision: nextRev,
          lifecycleState: 'normal',
          expiryAction: nextAction,
          retentionDays: null,
          processedAt: null,
          purgeAt: null
        };
        sql.exec(
          `UPDATE records SET revision = ?, state = 'normal', processed_at = NULL, purge_at = NULL, document_json = ?
           WHERE instance = ? AND id = ?`,
          nextRev,
          JSON.stringify(restored),
          instance,
          id
        );
        // 恢复后切回正常 paymentHistory 口径，清除临时 ledger 影子防双计。
        this._clearLedgerForSub(instance, id);
        if (mutationId) {
          this._saveMutation(instance, actor, mutationId, requestDigest, { success: true, id, revision: nextRev }, nowMs);
        }
        return { status: 200, body: { success: true, record: rowToSummary(this._readRecord(instance, id)) } };
      });

      return reply(outcome.body, outcome.status);
    }

    if (path === '/due-candidates') {
      const timezone = typeof body?.timezone === 'string' ? body.timezone.trim() : 'Asia/Shanghai';
      const todayDay = getLocalDayInTimezone(nowIso, timezone);
      if (!todayDay) return reply({ success: true, expiryCandidates: [], purgeCandidates: [] });
      const limit = Math.max(1, Math.min(MAX_BATCH, Number(body?.limit) || MAX_BATCH));
      const expiryRows = sql
        .exec(
          `SELECT id, revision, state, mode, expiry_day, processed_at, purge_at, document_json
           FROM records
           WHERE instance = ? AND state = 'normal' AND mode = 'once' AND expiry_day IS NOT NULL AND expiry_day < ?
           ORDER BY expiry_day ASC, id ASC
           LIMIT ?`,
          instance,
          todayDay,
          limit
        )
        .toArray();
      const purgeRows = sql
        .exec(
          `SELECT id, revision, state, mode, expiry_day, processed_at, purge_at, document_json
           FROM records
           WHERE instance = ? AND state = 'trashed' AND purge_at IS NOT NULL AND purge_at <= ?
           ORDER BY purge_at ASC, id ASC
           LIMIT ?`,
          instance,
          nowIso,
          limit
        )
        .toArray();
      return reply({
        success: true,
        expiryCandidates: expiryRows.map((r) => ({ id: r.id, revision: Number(r.revision) || 0, expiryDay: r.expiry_day })),
        purgeCandidates: purgeRows.map((r) => ({ id: r.id, revision: Number(r.revision) || 0, purgeAt: r.purge_at }))
      });
    }

    if (path === '/list-ledger') {
      const rows = sql
        .exec(
          `SELECT sub_id, payment_id, paid_at, amount, currency, category, custom_type, sub_deleted
           FROM ledger WHERE instance = ?`,
          instance
        )
        .toArray();
      return reply({
        success: true,
        entries: rows.map((r) => ({
          subId: r.sub_id,
          paymentId: r.payment_id,
          date: r.paid_at,
          amount: Number(r.amount) || 0,
          currency: r.currency,
          category: r.category,
          customType: r.custom_type,
          subscriptionPurged: Number(r.sub_deleted) === 1
        }))
      });
    }

    if (path === '/outbox-pending') {
      const rows = sql
        .exec(
          `SELECT sub_id, revision, kind, attempts, last_error, updated_at
           FROM outbox WHERE instance = ? AND status = 'pending'
           ORDER BY updated_at ASC LIMIT 100`,
          instance
        )
        .toArray();
      return reply({ success: true, items: rows });
    }

    if (path === '/outbox-ack') {
      const { subId, revision, kind, ok, error } = body || {};
      if (ok) {
        sql.exec(
          `UPDATE outbox SET status = 'done', updated_at = ? WHERE instance = ? AND sub_id = ? AND revision = ? AND kind = ?`,
          nowIso,
          instance,
          subId,
          Number(revision) || 0,
          kind
        );
      } else {
        sql.exec(
          `UPDATE outbox SET attempts = attempts + 1, last_error = ?, updated_at = ?
           WHERE instance = ? AND sub_id = ? AND revision = ? AND kind = ?`,
          String(error || 'unknown').slice(0, 240),
          nowIso,
          instance,
          subId,
          Number(revision) || 0,
          kind
        );
      }
      return reply({ success: true });
    }

    if (path === '/export-all') {
      const recs = sql
        .exec(
          `SELECT id, revision, state, mode, expiry_day, processed_at, purge_at, document_json
           FROM records WHERE instance = ? AND state != 'normal'`,
          instance
        )
        .toArray()
        .map(rowToSummary);
      const ledger = sql
        .exec(
          `SELECT sub_id, payment_id, paid_at, amount, currency, category, custom_type, sub_deleted
           FROM ledger WHERE instance = ?`,
          instance
        )
        .toArray();
      return reply({
        success: true,
        records: recs,
        ledger: ledger.map((r) => ({
          subId: r.sub_id,
          paymentId: r.payment_id,
          date: r.paid_at,
          amount: Number(r.amount) || 0,
          currency: r.currency,
          category: r.category,
          customType: r.custom_type,
          subscriptionPurged: Number(r.sub_deleted) === 1
        }))
      });
    }

    if (path === '/import-staged') {
      const recs = Array.isArray(body?.records) ? body.records : [];
      const ledger = Array.isArray(body?.ledger) ? body.ledger : [];
      const mode = body?.mode === 'replace' ? 'replace' : 'merge';
      this.state.storage.transactionSync(() => {
        if (mode === 'replace') {
          // 保留墓碑，防止旧备份覆盖已清理记录
          sql.exec(`DELETE FROM records WHERE instance = ? AND state != 'purged'`, instance);
        }
        for (const r of recs) {
          if (!r || !r.id) continue;
          const existing = this._readRecord(instance, r.id);
          if (existing && existing.state === 'purged' && r.lifecycleState !== 'purged') {
            continue;
          }
          sql.exec(
            `INSERT INTO records (instance, id, revision, state, mode, expiry_day, processed_at, purge_at, document_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(instance, id) DO UPDATE SET
               revision = MAX(records.revision, excluded.revision),
               state = excluded.state,
               mode = excluded.mode,
               expiry_day = excluded.expiry_day,
               processed_at = excluded.processed_at,
               purge_at = excluded.purge_at,
               document_json = excluded.document_json`,
            instance,
            r.id,
            Number(r.revision) || 1,
            r.lifecycleState || 'normal',
            r.subscriptionMode || 'cycle',
            r.expiryDay || null,
            r.processedAt || null,
            r.purgeAt || null,
            JSON.stringify(r.document || r)
          );
        }
        for (const l of ledger) {
          if (!l || !l.subId || !l.paymentId) continue;
          sql.exec(
            `INSERT INTO ledger (instance, sub_id, payment_id, paid_at, amount, currency, category, custom_type, sub_deleted)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(instance, sub_id, payment_id) DO NOTHING`,
            instance,
            l.subId,
            l.paymentId,
            String(l.date || ''),
            Number(l.amount) || 0,
            String(l.currency || 'CNY').toUpperCase(),
            String(l.category || ''),
            String(l.customType || ''),
            l.subscriptionPurged ? 1 : 0
          );
        }
      });
      return reply({ success: true, importedRecords: recs.length, importedLedger: ledger.length });
    }

    if (path === '/delete-hard') {
      const id = typeof body?.id === 'string' ? body.id.trim() : '';
      if (!id) return reply({ success: false, code: 'invalid_id' }, 422);
      sql.exec(`DELETE FROM records WHERE instance = ? AND id = ?`, instance, id);
      sql.exec(`DELETE FROM ledger WHERE instance = ? AND sub_id = ? AND sub_deleted = 0`, instance, id);
      return reply({ success: true });
    }

    return reply({ success: false, code: 'not_found' }, 404);
  }
}
