import { getConfig, updateConfig } from './config.js';

// 每个请求只选择一次活动版本。未恢复过的部署继续使用原有的逐键存储。
const scope = Symbol('restoreScope');
export function scopedData(env, config) {
  return { ...env, [scope]: { version: config._restore || null } };
}

export async function ensureScope(env) {
  return env[scope] ? env : scopedData(env, await getConfig(env));
}

async function load(kv, version) {
  const raw = await kv.get('restore:' + version);
  if (raw === null) throw Error('恢复快照暂不可用，请稍后再试');
  const entries = new Map(JSON.parse(raw));
  if (!entries.has('sub_index') || !entries.has('categories')) throw Error('恢复快照不完整');
  return entries;
}

export async function dataStore(env) {
  const current = env[scope] || { version: (await getConfig(env))._restore };
  const kv = env.SUBSCRIPTIONS_KV;
  const prefix = current.version ? 'change:' + current.version + ':' : '';
  if (current.version) current.base ??= load(kv, current.version);
  const base = await current.base;
  // 只读当前索引里的键。用显式墓碑区分已删除与没有修改，防止旧记录重新出现。
  function read(key, value) {
    if (value == null) return base?.get(key) ?? null;
    return prefix && value === 'null' ? null : value;
  }
  return {
    async get(key) {
      if (current.changes?.has(key)) return current.changes.get(key);
      return read(key, await kv.get(prefix + key));
    },
    async put(key, value) {
      await kv.put(prefix + key, value);
      current.changes?.set(key, value);
    },
    async delete(key) {
      if (prefix) await kv.put(prefix + key, 'null');
      else await kv.delete(key);
      current.changes?.set(key, null);
    },
    async preload() {
      if (current.changes) return;
      const index = await this.get('sub_index');
      const ids = index === null ? [] : JSON.parse(index);
      if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id) ||
          new Set(ids).size !== ids.length) throw Error('订阅索引无效');
      const changes = new Map([['sub_index', index]]);
      for (let i = 0; i < ids.length; i += 50) {
        const keys = ids.slice(i, i + 50).flatMap(id => ['sub:' + id, 'reminder_rules:' + id]);
        const values = await readKeys(kv, keys.map(key => prefix + key));
        for (const key of keys) changes.set(key, read(key, values.get(prefix + key)));
      }
      current.changes = changes;
    }
  };
}

async function readKeys(kv, keys) {
  // 旧版 Miniflare 与部分本地替身只实现了单键读取。
  const values = await kv.get(keys);
  if (values instanceof Map) return values;
  return new Map(await Promise.all(keys.map(async key => [key, await kv.get(key)])));
}

// 备份和合并要求索引中的每条记录都完整，不能把读取失败当作空数据。
export async function readDataset(env) {
  const storage = await dataStore(env);
  await storage.preload();
  const ids = JSON.parse(await storage.get('sub_index') ?? '[]');
  const entries = new Map();
  for (const id of ids) {
    const record = await storage.get('sub:' + id);
    if (!record || JSON.parse(record)?.id !== id) throw Error('原订阅缺失，已停止操作');
    entries.set('sub:' + id, record);
    const rules = await storage.get('reminder_rules:' + id);
    if (rules !== null) {
      if (!Array.isArray(JSON.parse(rules))) throw Error('原提醒规则无效，已停止操作');
      entries.set('reminder_rules:' + id, rules);
    }
  }
  return { entries, ids: new Set(ids) };
}

// 正式切换前先写入独立版本，回读一致后才用配置协调器提交指针和业务设置。
export async function publishData(env, config, entries, merge) {
  const version = crypto.randomUUID();
  const key = 'restore:' + version;
  const value = JSON.stringify([...entries]);
  if (new TextEncoder().encode(value).byteLength > 20 * 1024 * 1024) throw Error('恢复快照过大');
  const kv = env.SUBSCRIPTIONS_KV;
  await kv.put(key, value);
  if (await kv.get(key) !== value) throw Error('恢复快照回读校验失败');
  await updateConfig(env, current => {
    if (current._restore !== config._restore) throw Error('另一项恢复已完成，请刷新后重试');
    return { ...merge(current), _restore: version };
  });
}
