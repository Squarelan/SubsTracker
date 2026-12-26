import { getKVJson, putKVJson } from './kv.js';

const DEFAULT_CONFIG = {
  ADMIN_USERNAME: 'admin',
  ADMIN_PASSWORD: 'password',
  TG_BOT_TOKEN: '',
  TG_CHAT_ID: '',
  TG_TOPIC_ID: '',
  NOTIFYX_API_KEY: '',
  WEBHOOK_URL: '',
  WEBHOOK_METHOD: 'POST',
  WEBHOOK_HEADERS: '',
  WEBHOOK_TEMPLATE: '',
  SHOW_LUNAR: false,
  WECHATBOT_WEBHOOK: '',
  WECHATBOT_MSG_TYPE: 'text',
  WECHATBOT_AT_MOBILES: '',
  WECHATBOT_AT_ALL: 'false',
  RESEND_API_KEY: '',
  EMAIL_FROM: '',
  EMAIL_FROM_NAME: '订阅提醒系统',
  EMAIL_TO: '',
  BARK_DEVICE_KEY: '',
  BARK_SERVER: 'https://api.day.app',
  BARK_IS_ARCHIVE: 'false',
  BARK_DEEPLINK_ENABLED: false,
  ENABLED_NOTIFIERS: ['notifyx'],
  THEME_MODE: 'system',
  TIMEZONE: 'Asia/Shanghai',
  NOTIFICATION_HOURS: [],
  NOTIFY_EVERY_ALLOWED_HOUR: false,
  THIRD_PARTY_API_TOKEN: '',
  MCP_ENABLED: true,
  MCP_API_TOKEN: '',
  DEBUG_LOGS: false,
  PAYMENT_HISTORY_LIMIT: 100,
  GOTIFY_SERVER_URL: '',
  GOTIFY_APP_TOKEN: '',
  SERVERCHAN_SENDKEY: '',
  PUSHPLUS_TOKEN: '',
  PUSHPLUS_TOPIC: '',
  PUSHPLUS_CHANNEL: '',
  NTFY_SERVER: 'https://ntfy.sh',
  NTFY_TOPIC: '',
  NTFY_TOKEN: '',
  WPUSH_APIKEY: '',
  WPUSH_CHANNEL: '',
  WPUSH_TOPIC_CODE: '',
  REMINDER_RULE_TEMPLATES: []
};

const REVISION = Symbol('configRevision');
const fallbackQueues = new WeakMap();

class ConfigConflictError extends Error {
  constructor() {
    super('Configuration conflict; retry with the latest snapshot');
    this.name = 'ConfigConflictError';
  }
}

function attachRevision(config, revision) {
  // Symbol 随对象展开传递，但不会出现在 API/备份的 JSON 中。
  Object.defineProperty(config, REVISION, { value: revision, enumerable: true });
  return config;
}

function normalizeConfig(raw) {
  let parsed = {};
  if (raw) {
    try {
      const value = JSON.parse(raw);
      if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value;
    } catch {
      console.error('[配置] KV 配置 JSON 解析失败，回退默认配置');
    }
  }
  const jwtSecret = typeof parsed.JWT_SECRET === 'string' && parsed.JWT_SECRET && parsed.JWT_SECRET !== 'your-secret-key'
    ? parsed.JWT_SECRET : crypto.randomUUID();
  return { ...DEFAULT_CONFIG, ...parsed, JWT_SECRET: jwtSecret };
}

function getCoordinator(env) {
  if (!env.SUBSCRIPTIONS_KV) throw new Error('KV存储未绑定');
  if (env.CONFIG_COORDINATOR) {
    const id = env.CONFIG_COORDINATOR.idFromName(env.COORDINATOR_KEY || 'default');
    return env.CONFIG_COORDINATOR.get(id);
  }
  if (env.REQUIRE_COORDINATORS === 'true' || env.REQUIRE_COORDINATORS === true) {
    throw new Error('配置协调器未绑定');
  }
  return null;
}

async function callCoordinator(stub, path, body = {}) {
  const response = await stub.fetch('https://config.internal' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  // 即使是冲突/未初始化响应也必须消费 body，释放跨 Worker 的流资源。
  const data = await response.json().catch(() => null);
  if (response.status === 409) throw new ConfigConflictError();
  if (response.status === 428 && path === '/read') return null;
  if (!response.ok || !data) throw new Error('配置协调器请求失败');
  return data;
}

async function readCoordinator(env, stub) {
  let snapshot = await callCoordinator(stub, '/read');
  if (!snapshot) {
    const seed = normalizeConfig(await env.SUBSCRIPTIONS_KV.get('config'));
    snapshot = await callCoordinator(stub, '/seed', { config: seed });
  }
  return attachRevision(snapshot.config, snapshot.version);
}

function withFallbackLock(env, action) {
  const previous = fallbackQueues.get(env.SUBSCRIPTIONS_KV) || Promise.resolve();
  const operation = previous.catch(() => {}).then(action);
  fallbackQueues.set(env.SUBSCRIPTIONS_KV, operation.then(() => {}, () => {}));
  return operation;
}

async function readFallback(env) {
  let raw = await env.SUBSCRIPTIONS_KV.get('config');
  const config = normalizeConfig(raw);
  let stored;
  try { stored = raw ? JSON.parse(raw) : null; } catch { /* defaults above */ }
  if (!stored || stored.JWT_SECRET !== config.JWT_SECRET) {
    raw = JSON.stringify(config);
    await env.SUBSCRIPTIONS_KV.put('config', raw);
  }
  return attachRevision(config, raw);
}

async function getConfig(env) {
  const stub = getCoordinator(env);
  return stub ? readCoordinator(env, stub) : withFallbackLock(env, () => readFallback(env));
}

async function setConfig(env, config) {
  const stub = getCoordinator(env);
  if (stub) {
    const version = config[REVISION] ?? (await readCoordinator(env, stub))[REVISION];
    const saved = await callCoordinator(stub, '/commit', { version, config });
    return attachRevision(saved.config, saved.version);
  }
  return withFallbackLock(env, async () => {
    const current = await readFallback(env);
    if (config[REVISION] !== undefined && config[REVISION] !== current[REVISION]) throw new ConfigConflictError();
    await putKVJson(env, 'config', config);
    return attachRevision({ ...config }, JSON.stringify(config));
  });
}

/** 在当前快照上合并；DO CAS 冲突时重新计算，KV-only 仅用于旧部署/开发兼容。 */
async function updateConfig(env, mutate) {
  const stub = getCoordinator(env);
  if (!stub) {
    return withFallbackLock(env, async () => {
      const current = await readFallback(env);
      const next = await mutate(current);
      if (!next || next === current) return current;
      await putKVJson(env, 'config', next);
      return attachRevision({ ...next }, JSON.stringify(next));
    });
  }
  for (let attempt = 0; attempt < 8; attempt++) {
    const current = await readCoordinator(env, stub);
    const next = await mutate(current);
    if (!next || next === current) return current;
    try {
      const saved = await callCoordinator(stub, '/commit', { version: current[REVISION], config: next });
      return attachRevision(saved.config, saved.version);
    } catch (error) {
      if (!(error instanceof ConfigConflictError)) throw error;
    }
  }
  throw new ConfigConflictError();
}

export { DEFAULT_CONFIG, getConfig, setConfig, updateConfig, ConfigConflictError };
