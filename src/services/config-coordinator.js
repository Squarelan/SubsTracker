/** 强一致的配置快照；提交必须匹配读取到的版本。 */
export class ConfigCoordinator {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  read() {
    const row = this.state.storage.sql.exec('SELECT version, data FROM config_state WHERE id = 1').toArray()[0];
    return row ? { version: row.version, config: JSON.parse(row.data) } : null;
  }

  async fetch(request) {
    this.state.storage.sql.exec('CREATE TABLE IF NOT EXISTS config_state (id INTEGER PRIMARY KEY, version INTEGER NOT NULL, data TEXT NOT NULL)');
    const path = new URL(request.url).pathname;
    const reply = (body, status = 200) => Response.json(body, { status });
    if (request.method !== 'POST') return reply({ error: 'method_not_allowed' }, 405);
    let body;
    try { body = await request.json(); } catch { return reply({ error: 'invalid_json' }, 400); }
    if (path === '/read') {
      const current = this.read();
      return current ? reply(current) : reply({ error: 'not_initialized' }, 428);
    }
    if (!body.config || typeof body.config !== 'object' || Array.isArray(body.config) ||
        typeof body.config.ADMIN_USERNAME !== 'string' ||
        typeof body.config.ADMIN_PASSWORD !== 'string' ||
        typeof body.config.JWT_SECRET !== 'string' || !body.config.JWT_SECRET) {
      return reply({ error: 'invalid_config' }, 400);
    }
    const data = JSON.stringify(body.config);
    if (new TextEncoder().encode(data).byteLength > 256 * 1024) return reply({ error: 'config_too_large' }, 413);
    if (path === '/seed') {
      const current = this.state.storage.transactionSync(() => {
        const existing = this.read();
        if (existing) return existing;
        this.state.storage.sql.exec('INSERT INTO config_state (id, version, data) VALUES (1, 1, ?)', data);
        return this.read();
      });
      return reply(current);
    }
    if (path === '/commit') {
      const result = this.state.storage.transactionSync(() => {
        const current = this.read();
        if (!current || !Number.isInteger(body.version) || current.version !== body.version) return null;
        this.state.storage.sql.exec('UPDATE config_state SET version = version + 1, data = ? WHERE id = 1', data);
        return this.read();
      });
      return result ? reply(result) : reply({ error: 'config_conflict' }, 409);
    }
    return reply({ error: 'not_found' }, 404);
  }
}
