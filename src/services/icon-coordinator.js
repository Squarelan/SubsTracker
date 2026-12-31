import {
  DEFAULT_SUBSCRIPTION_ICON,
  validateSubscriptionIcon,
} from '../core/subscription-icon.js';

const MAX_BATCH_SQL_IDS = 80;
const MUTATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function canonicalIcon(icon) {
  return {
    v: icon.v,
    mode: icon.mode,
    value: icon.value,
    color: icon.color,
  };
}

function buildMutationDigest(id, expectedRevision, icon) {
  return JSON.stringify({
    id,
    expectedRevision,
    icon: canonicalIcon(icon),
  });
}

function rowToState(row) {
  if (!row) return null;
  let icon = DEFAULT_SUBSCRIPTION_ICON;
  try {
    const parsed = JSON.parse(row.icon_json);
    if (parsed && typeof parsed === 'object') icon = parsed;
  } catch {
    icon = DEFAULT_SUBSCRIPTION_ICON;
  }
  return {
    id: row.id,
    revision: Number(row.revision) || 0,
    icon,
    updatedAt: row.updated_at || null,
    status: row.status || 'active',
  };
}

/**
 * 订阅图标强一致 SQLite Durable Object。
 * 每个可信实例一个命名对象，所有并发校验、幂等回执与墓碑状态在 transactionSync 内同步完成。
 */
export class IconCoordinator {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this._initialized = false;
  }

  ensureSchema() {
    if (this._initialized) return;
    this.state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS icon_state (
        id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        icon_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        last_op_id TEXT
      )
    `);
    this.state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS icon_mutation (
        id TEXT NOT NULL,
        mutation_id TEXT NOT NULL,
        request_digest TEXT NOT NULL,
        result_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (id, mutation_id)
      )
    `);
    this._initialized = true;
  }

  readRow(id) {
    return (
      this.state.storage.sql
        .exec(
          'SELECT id, revision, icon_json, updated_at, status, last_op_id FROM icon_state WHERE id = ?',
          id,
        )
        .toArray()[0] || null
    );
  }

  async fetch(request) {
    this.ensureSchema();
    const reply = (body, status = 200) => Response.json(body, { status });
    if (request.method !== 'POST') return reply({ error: 'method_not_allowed' }, 405);

    let body;
    try {
      body = await request.json();
    } catch {
      return reply({ success: false, code: 'invalid_json', message: '请求体不是合法 JSON' }, 400);
    }

    const path = new URL(request.url).pathname;
    const nowIso =
      typeof body?.now === 'string' && !Number.isNaN(new Date(body.now).getTime())
        ? body.now
        : new Date().toISOString();
    const nowMs = new Date(nowIso).getTime();

    if (path === '/get') {
      const id = typeof body?.id === 'string' ? body.id.trim() : '';
      if (!id) return reply({ success: false, code: 'invalid_id', message: '订阅 ID 无效' }, 422);
      const state = rowToState(this.readRow(id));
      return reply({ success: true, state });
    }

    if (path === '/batch-read') {
      const rawIds = Array.isArray(body?.ids) ? body.ids : [];
      const includeDeleted = body?.includeDeleted === true;
      const ids = [...new Set(rawIds.filter((x) => typeof x === 'string' && x.length > 0))];
      /** @type {Record<string, any>} */
      const states = Object.create(null);

      for (let i = 0; i < ids.length; i += MAX_BATCH_SQL_IDS) {
        const chunk = ids.slice(i, i + MAX_BATCH_SQL_IDS);
        const placeholders = chunk.map(() => '?').join(',');
        const rows = this.state.storage.sql
          .exec(
            `SELECT id, revision, icon_json, updated_at, status FROM icon_state WHERE id IN (${placeholders})`,
            ...chunk,
          )
          .toArray();
        for (const row of rows) {
          if (!includeDeleted && row.status === 'deleted') continue;
          states[row.id] = rowToState(row);
        }
      }
      return reply({ success: true, states });
    }

    if (path === '/put') {
      const id = typeof body?.id === 'string' ? body.id.trim() : '';
      if (!id) return reply({ success: false, code: 'invalid_id', message: '订阅 ID 无效' }, 422);

      if (body?.expectedRevision === undefined || body?.expectedRevision === null) {
        return reply(
          {
            success: false,
            code: 'expected_revision_required',
            message: '缺少 expectedRevision',
          },
          428,
        );
      }
      const expectedRevision = body.expectedRevision;
      if (
        typeof expectedRevision !== 'number' ||
        !Number.isInteger(expectedRevision) ||
        expectedRevision < 0
      ) {
        return reply(
          {
            success: false,
            code: 'invalid_expected_revision',
            message: 'expectedRevision 须为非负整数',
          },
          422,
        );
      }

      const mutationId = typeof body?.mutationId === 'string' ? body.mutationId.trim() : '';
      if (!mutationId || mutationId.length > 128) {
        return reply(
          {
            success: false,
            code: 'invalid_mutation_id',
            message: 'mutationId 须为 1–128 位非空字符串',
          },
          422,
        );
      }

      if (!validateSubscriptionIcon(body?.icon)) {
        return reply(
          {
            success: false,
            code: 'invalid_icon',
            message: '图标对象不符合 v1 契约规范',
          },
          422,
        );
      }

      const icon = canonicalIcon(body.icon);
      const digest = buildMutationDigest(id, expectedRevision, icon);

      const outcome = this.state.storage.transactionSync(() => {
        this.state.storage.sql.exec('DELETE FROM icon_mutation WHERE expires_at < ?', nowMs);

        const existingMut =
          this.state.storage.sql
            .exec(
              'SELECT request_digest, result_json FROM icon_mutation WHERE id = ? AND mutation_id = ?',
              id,
              mutationId,
            )
            .toArray()[0] || null;
        if (existingMut) {
          if (existingMut.request_digest !== digest) {
            return {
              status: 409,
              body: {
                success: false,
                code: 'mutation_id_reused',
                message: '同一 mutationId 不能用于不同图标载荷',
              },
            };
          }
          return { status: 200, body: JSON.parse(existingMut.result_json) };
        }

        const currentRow = this.readRow(id);
        if (currentRow?.status === 'deleting') {
          return {
            status: 409,
            body: {
              success: false,
              code: 'subscription_deleting',
              message: '订阅正在删除，暂拒绝图标写入',
              current: rowToState(currentRow),
            },
          };
        }
        if (currentRow?.status === 'deleted') {
          return {
            status: 409,
            body: {
              success: false,
              code: 'subscription_deleted',
              message: '订阅已删除，墓碑拒绝过期图标写入',
              current: rowToState(currentRow),
            },
          };
        }

        const currentRev = currentRow ? Number(currentRow.revision) || 0 : 0;
        if (expectedRevision !== currentRev) {
          return {
            status: 409,
            body: {
              success: false,
              code: 'revision_conflict',
              message: '图标已被其他端修改，请刷新后重试',
              current: {
                revision: currentRev,
                updatedAt: currentRow?.updated_at || null,
                icon: currentRow ? rowToState(currentRow).icon : DEFAULT_SUBSCRIPTION_ICON,
              },
            },
          };
        }

        const nextRev = currentRev + 1;
        const iconJson = JSON.stringify(icon);
        this.state.storage.sql.exec(
          `INSERT INTO icon_state (id, revision, icon_json, updated_at, status, last_op_id)
           VALUES (?, ?, ?, ?, 'active', ?)
           ON CONFLICT(id) DO UPDATE SET
             revision = excluded.revision,
             icon_json = excluded.icon_json,
             updated_at = excluded.updated_at,
             status = 'active',
             last_op_id = excluded.last_op_id`,
          id,
          nextRev,
          iconJson,
          nowIso,
          mutationId,
        );

        const state = {
          id,
          revision: nextRev,
          icon,
          updatedAt: nowIso,
          status: 'active',
        };
        const resultBody = { success: true, state };
        this.state.storage.sql.exec(
          `INSERT INTO icon_mutation (id, mutation_id, request_digest, result_json, expires_at)
           VALUES (?, ?, ?, ?, ?)`,
          id,
          mutationId,
          digest,
          JSON.stringify(resultBody),
          nowMs + MUTATION_TTL_MS,
        );
        return { status: 200, body: resultBody };
      });

      return reply(outcome.body, outcome.status);
    }

    if (path === '/delete-begin') {
      const id = typeof body?.id === 'string' ? body.id.trim() : '';
      const opId = typeof body?.opId === 'string' ? body.opId.trim() : '';
      if (!id) return reply({ success: false, code: 'invalid_id' }, 422);

      const state = this.state.storage.transactionSync(() => {
        const current = this.readRow(id);
        if (current) {
          if (current.status === 'deleted') return rowToState(current);
          this.state.storage.sql.exec(
            `UPDATE icon_state SET status = 'deleting', last_op_id = ? WHERE id = ?`,
            opId || current.last_op_id || null,
            id,
          );
          return rowToState(this.readRow(id));
        }
        this.state.storage.sql.exec(
          `INSERT INTO icon_state (id, revision, icon_json, updated_at, status, last_op_id)
           VALUES (?, 0, ?, ?, 'deleting', ?)`,
          id,
          JSON.stringify(DEFAULT_SUBSCRIPTION_ICON),
          nowIso,
          opId || null,
        );
        return rowToState(this.readRow(id));
      });
      return reply({ success: true, state });
    }

    if (path === '/delete-commit') {
      const id = typeof body?.id === 'string' ? body.id.trim() : '';
      const opId = typeof body?.opId === 'string' ? body.opId.trim() : '';
      if (!id) return reply({ success: false, code: 'invalid_id' }, 422);

      const state = this.state.storage.transactionSync(() => {
        const current = this.readRow(id);
        if (current && current.status === 'deleted' && opId && current.last_op_id === opId) {
          return rowToState(current);
        }
        const nextRev = (current ? Number(current.revision) || 0 : 0) + 1;
        this.state.storage.sql.exec(
          `INSERT INTO icon_state (id, revision, icon_json, updated_at, status, last_op_id)
           VALUES (?, ?, ?, ?, 'deleted', ?)
           ON CONFLICT(id) DO UPDATE SET
             revision = excluded.revision,
             icon_json = excluded.icon_json,
             updated_at = excluded.updated_at,
             status = 'deleted',
             last_op_id = excluded.last_op_id`,
          id,
          nextRev,
          JSON.stringify(DEFAULT_SUBSCRIPTION_ICON),
          nowIso,
          opId || null,
        );
        return rowToState(this.readRow(id));
      });
      return reply({ success: true, state });
    }

    if (path === '/delete-abort') {
      const id = typeof body?.id === 'string' ? body.id.trim() : '';
      if (!id) return reply({ success: false, code: 'invalid_id' }, 422);

      const state = this.state.storage.transactionSync(() => {
        const current = this.readRow(id);
        if (!current || current.status !== 'deleting') return rowToState(current);
        if ((Number(current.revision) || 0) === 0) {
          this.state.storage.sql.exec('DELETE FROM icon_state WHERE id = ?', id);
          return null;
        }
        this.state.storage.sql.exec(`UPDATE icon_state SET status = 'active' WHERE id = ?`, id);
        return rowToState(this.readRow(id));
      });
      return reply({ success: true, state });
    }

    if (path === '/restore-unbury') {
      const id = typeof body?.id === 'string' ? body.id.trim() : '';
      if (!id) return reply({ success: false, code: 'invalid_id' }, 422);
      const hasIcon = body?.icon !== undefined;
      if (hasIcon && !validateSubscriptionIcon(body.icon)) {
        return reply({ success: false, code: 'invalid_icon' }, 422);
      }

      const state = this.state.storage.transactionSync(() => {
        const current = this.readRow(id);
        const mode = body?.mode || 'set';
        if (mode === 'unbury_keep' && current?.status === 'active') {
          return rowToState(current);
        }
        const nextIcon = hasIcon
          ? canonicalIcon(body.icon)
          : mode === 'reset'
            ? DEFAULT_SUBSCRIPTION_ICON
            : current?.status === 'active'
              ? rowToState(current).icon
              : DEFAULT_SUBSCRIPTION_ICON;
        const nextRev = (current ? Number(current.revision) || 0 : 0) + 1;
        this.state.storage.sql.exec(
          `INSERT INTO icon_state (id, revision, icon_json, updated_at, status, last_op_id)
           VALUES (?, ?, ?, ?, 'active', 'restore')
           ON CONFLICT(id) DO UPDATE SET
             revision = excluded.revision,
             icon_json = excluded.icon_json,
             updated_at = excluded.updated_at,
             status = 'active',
             last_op_id = 'restore'`,
          id,
          nextRev,
          JSON.stringify(nextIcon),
          nowIso,
        );
        return rowToState(this.readRow(id));
      });
      return reply({ success: true, state });
    }

    if (path === '/export-all') {
      const rows = this.state.storage.sql
        .exec(
          `SELECT id, revision, icon_json, updated_at, status FROM icon_state WHERE status = 'active' AND revision > 0 ORDER BY id ASC`,
        )
        .toArray();
      const items = rows.map((r) => {
        const st = rowToState(r);
        return {
          subscriptionId: st.id,
          icon: st.icon,
          revision: st.revision,
          updatedAt: st.updatedAt,
        };
      });
      return reply({ success: true, items });
    }

    return reply({ error: 'not_found' }, 404);
  }
}
