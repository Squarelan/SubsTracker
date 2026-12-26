import { getConfig, updateConfig } from '../../data/config.js';
import { generateJWT, hashPassword } from '../../core/auth.js';
import { isValidTimezone } from '../../core/time.js';
import { buildAuthCookie, extractBearerToken, buildTokenResponsePayload } from './auth.js';
import {
  generateRandomSecret,
  parseJsonObject,
  sanitizeNotificationHours,
  sanitizeReminderRuleTemplates
} from '../utils.js';

// 这些字段可能包含 token/密钥，绝不下发到浏览器
const SECRET_FIELDS = [
  'TG_BOT_TOKEN',
  'NOTIFYX_API_KEY',
  'WEBHOOK_URL',
  'WEBHOOK_HEADERS',
  'WECHATBOT_WEBHOOK',
  'RESEND_API_KEY',
  'BARK_DEVICE_KEY',
  'THIRD_PARTY_API_TOKEN',
  'MCP_API_TOKEN',
  'GOTIFY_APP_TOKEN',
  'SERVERCHAN_SENDKEY',
  'PUSHPLUS_TOKEN',
  'NTFY_TOKEN',
  'WPUSH_APIKEY'
];

function isConfiguredSecret(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function buildSafeConfig(config) {
  const { JWT_SECRET, ADMIN_PASSWORD, ...safeConfig } = config;
  const response = {
    ...safeConfig,
    IS_DEFAULT_PASSWORD: ADMIN_PASSWORD === 'password'
  };

  // 对每个敏感字段：返回空字符串 + 一个 *_CONFIGURED 标记
  SECRET_FIELDS.forEach((key) => {
    response[`${key}_CONFIGURED`] = isConfiguredSecret(safeConfig[key]);
    response[key] = '';
  });

  return response;
}

function normalizeClearSecretFields(value) {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value.filter(item => typeof item === 'string' && item.trim().length > 0).map(item => item.trim());
  }
  if (typeof value === 'string') {
    return value.split(/[,，\s]+/).map(v => v.trim()).filter(Boolean);
  }
  return [];
}

function mergeSecretField(existingConfig, newConfig, key, clearSecretFields = []) {
  if (clearSecretFields.includes(key)) return '';
  const incoming = newConfig?.[key];
  if (typeof incoming !== 'string') return existingConfig?.[key] || '';
  const trimmed = incoming.trim();
  // 空值/旧前端占位符表示保留；显式清空通过 CLEAR_SECRET_FIELDS 处理。
  if (!trimmed || trimmed === '********') return existingConfig?.[key] || '';
  return trimmed;
}

function pickString(incoming, existing, key, fallback = '') {
  if (incoming[key] === undefined) return existing[key] !== undefined ? existing[key] : fallback;
  if (incoming[key] === null) return fallback;
  return String(incoming[key]).trim();
}

function pickRawString(incoming, existing, key, fallback = '') {
  if (incoming[key] === undefined) return existing[key] !== undefined ? existing[key] : fallback;
  if (incoming[key] === null) return fallback;
  return String(incoming[key]);
}

async function handleGetConfig(env) {
  const config = await getConfig(env);
  const safe = buildSafeConfig(config);
  safe.MCP_ENV_TOKEN_CONFIGURED = isConfiguredSecret(env?.MCP_API_TOKEN);
  return new Response(JSON.stringify(safe), {
    headers: { 'Content-Type': 'application/json' }
  });
}

async function handleUpdateConfig(request, env) {
  try {
    const parsed = await parseJsonObject(request);
    if (!parsed.ok) {
      return new Response(
        JSON.stringify({ success: false, message: '请求体不是合法 JSON 对象' }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const newConfig = parsed.data;
    const requestedPassword = typeof newConfig.ADMIN_PASSWORD === 'string' ? newConfig.ADMIN_PASSWORD.trim() : '';
    const passwordHash = requestedPassword ? await hashPassword(requestedPassword) : null;
    const clearSecretFields = normalizeClearSecretFields(newConfig.CLEAR_SECRET_FIELDS);
    let credentialsChanged = false;
    const updatedConfig = await updateConfig(env, (config) => {
      let nextTimezone = config.TIMEZONE || 'UTC';
      if (newConfig.TIMEZONE !== undefined) {
        const candidateTz = typeof newConfig.TIMEZONE === 'string' ? newConfig.TIMEZONE.trim() : '';
        if (!candidateTz || !isValidTimezone(candidateTz)) throw new Error('无效的时区设置: ' + candidateTz);
        nextTimezone = candidateTz;
      }

      let nextUsername = config.ADMIN_USERNAME;
      if (newConfig.ADMIN_USERNAME !== undefined) {
        const candidateUser = typeof newConfig.ADMIN_USERNAME === 'string' ? newConfig.ADMIN_USERNAME.trim() : '';
        if (candidateUser) nextUsername = candidateUser;
      }

      let paymentHistoryLimit = config.PAYMENT_HISTORY_LIMIT || 100;
      if (newConfig.PAYMENT_HISTORY_LIMIT !== undefined && newConfig.PAYMENT_HISTORY_LIMIT !== '' && newConfig.PAYMENT_HISTORY_LIMIT !== null) {
        const rawLimit = Number(newConfig.PAYMENT_HISTORY_LIMIT);
        if (Number.isFinite(rawLimit)) paymentHistoryLimit = Math.min(1000, Math.max(10, Math.floor(rawLimit)));
      }

      const barkServerRaw = pickString(newConfig, config, 'BARK_SERVER', 'https://api.day.app');
      const ntfyServerRaw = pickString(newConfig, config, 'NTFY_SERVER', 'https://ntfy.sh');
      const next = {
        ...config,
        ADMIN_USERNAME: nextUsername,
        THEME_MODE: pickString(newConfig, config, 'THEME_MODE', 'system') || 'system',

        TG_BOT_TOKEN: mergeSecretField(config, newConfig, 'TG_BOT_TOKEN', clearSecretFields),
        TG_CHAT_ID: pickString(newConfig, config, 'TG_CHAT_ID', ''),
        TG_TOPIC_ID: pickString(newConfig, config, 'TG_TOPIC_ID', ''),
        NOTIFYX_API_KEY: mergeSecretField(config, newConfig, 'NOTIFYX_API_KEY', clearSecretFields),

        WEBHOOK_URL: mergeSecretField(config, newConfig, 'WEBHOOK_URL', clearSecretFields),
        WEBHOOK_METHOD: (pickString(newConfig, config, 'WEBHOOK_METHOD', 'POST') || 'POST').toUpperCase(),
        WEBHOOK_HEADERS: mergeSecretField(config, newConfig, 'WEBHOOK_HEADERS', clearSecretFields),
        WEBHOOK_TEMPLATE: pickRawString(newConfig, config, 'WEBHOOK_TEMPLATE', ''),
        SHOW_LUNAR: newConfig.SHOW_LUNAR !== undefined ? newConfig.SHOW_LUNAR === true : config.SHOW_LUNAR === true,

        WECHATBOT_WEBHOOK: mergeSecretField(config, newConfig, 'WECHATBOT_WEBHOOK', clearSecretFields),
        WECHATBOT_MSG_TYPE: pickString(newConfig, config, 'WECHATBOT_MSG_TYPE', 'text') || 'text',
        WECHATBOT_AT_MOBILES: pickString(newConfig, config, 'WECHATBOT_AT_MOBILES', ''),
        WECHATBOT_AT_ALL: newConfig.WECHATBOT_AT_ALL !== undefined
          ? String(newConfig.WECHATBOT_AT_ALL === true || newConfig.WECHATBOT_AT_ALL === 'true')
          : (config.WECHATBOT_AT_ALL || 'false'),

        RESEND_API_KEY: mergeSecretField(config, newConfig, 'RESEND_API_KEY', clearSecretFields),
        EMAIL_FROM: pickString(newConfig, config, 'EMAIL_FROM', ''),
        EMAIL_FROM_NAME: pickString(newConfig, config, 'EMAIL_FROM_NAME', ''),
        EMAIL_TO: pickString(newConfig, config, 'EMAIL_TO', ''),
        BARK_DEVICE_KEY: mergeSecretField(config, newConfig, 'BARK_DEVICE_KEY', clearSecretFields),
        BARK_SERVER: barkServerRaw || 'https://api.day.app',
        BARK_IS_ARCHIVE: newConfig.BARK_IS_ARCHIVE !== undefined
          ? String(newConfig.BARK_IS_ARCHIVE === true || newConfig.BARK_IS_ARCHIVE === 'true')
          : (config.BARK_IS_ARCHIVE || 'false'),
        BARK_DEEPLINK_ENABLED: newConfig.BARK_DEEPLINK_ENABLED !== undefined
          ? (newConfig.BARK_DEEPLINK_ENABLED === true || newConfig.BARK_DEEPLINK_ENABLED === 'true')
          : config.BARK_DEEPLINK_ENABLED === true,

        GOTIFY_SERVER_URL: pickString(newConfig, config, 'GOTIFY_SERVER_URL', ''),
        GOTIFY_APP_TOKEN: mergeSecretField(config, newConfig, 'GOTIFY_APP_TOKEN', clearSecretFields),
        SERVERCHAN_SENDKEY: mergeSecretField(config, newConfig, 'SERVERCHAN_SENDKEY', clearSecretFields),
        PUSHPLUS_TOKEN: mergeSecretField(config, newConfig, 'PUSHPLUS_TOKEN', clearSecretFields),
        PUSHPLUS_TOPIC: pickString(newConfig, config, 'PUSHPLUS_TOPIC', ''),
        PUSHPLUS_CHANNEL: pickString(newConfig, config, 'PUSHPLUS_CHANNEL', ''),
        NTFY_SERVER: ntfyServerRaw || 'https://ntfy.sh',
        NTFY_TOPIC: pickString(newConfig, config, 'NTFY_TOPIC', ''),
        NTFY_TOKEN: mergeSecretField(config, newConfig, 'NTFY_TOKEN', clearSecretFields),
        WPUSH_APIKEY: mergeSecretField(config, newConfig, 'WPUSH_APIKEY', clearSecretFields),
        WPUSH_CHANNEL: pickString(newConfig, config, 'WPUSH_CHANNEL', ''),
        WPUSH_TOPIC_CODE: pickString(newConfig, config, 'WPUSH_TOPIC_CODE', ''),

        ENABLED_NOTIFIERS: Array.isArray(newConfig.ENABLED_NOTIFIERS)
          ? [...new Set(newConfig.ENABLED_NOTIFIERS.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()))]
          : (config.ENABLED_NOTIFIERS || ['notifyx']),
        TIMEZONE: nextTimezone,
        THIRD_PARTY_API_TOKEN: mergeSecretField(config, newConfig, 'THIRD_PARTY_API_TOKEN', clearSecretFields),
        MCP_ENABLED: newConfig.MCP_ENABLED !== undefined ? newConfig.MCP_ENABLED === true : config.MCP_ENABLED !== false,
        MCP_API_TOKEN: mergeSecretField(config, newConfig, 'MCP_API_TOKEN', clearSecretFields),
        DEBUG_LOGS: newConfig.DEBUG_LOGS !== undefined ? newConfig.DEBUG_LOGS === true : config.DEBUG_LOGS === true,
        PAYMENT_HISTORY_LIMIT: paymentHistoryLimit
      };

      if (newConfig.NOTIFICATION_HOURS !== undefined) {
        next.NOTIFICATION_HOURS = sanitizeNotificationHours(newConfig.NOTIFICATION_HOURS);
      } else if (!Array.isArray(next.NOTIFICATION_HOURS)) {
        next.NOTIFICATION_HOURS = [];
      }
      next.NOTIFY_EVERY_ALLOWED_HOUR = newConfig.NOTIFY_EVERY_ALLOWED_HOUR !== undefined
        ? newConfig.NOTIFY_EVERY_ALLOWED_HOUR === true
        : config.NOTIFY_EVERY_ALLOWED_HOUR === true;
      if (newConfig.REMINDER_RULE_TEMPLATES !== undefined) {
        next.REMINDER_RULE_TEMPLATES = sanitizeReminderRuleTemplates(newConfig.REMINDER_RULE_TEMPLATES);
      } else if (!Array.isArray(next.REMINDER_RULE_TEMPLATES)) {
        next.REMINDER_RULE_TEMPLATES = [];
      }
      credentialsChanged = nextUsername !== config.ADMIN_USERNAME;
      if (passwordHash) {
        next.ADMIN_PASSWORD = passwordHash;
        credentialsChanged = true;
      }
      if (!next.JWT_SECRET || next.JWT_SECRET === 'your-secret-key' || credentialsChanged) {
        next.JWT_SECRET = generateRandomSecret();
        console.log('[安全] 生成新的JWT密钥');
      }
      return next;
    });

    const headers = { 'Content-Type': 'application/json' };
    const responseBody = { success: true };
    if (credentialsChanged) {
      const token = await generateJWT(updatedConfig.ADMIN_USERNAME, updatedConfig.JWT_SECRET);
      headers['Set-Cookie'] = buildAuthCookie(token);
      if (extractBearerToken(request)) {
        Object.assign(responseBody, buildTokenResponsePayload(token));
      }
    }
    return new Response(JSON.stringify(responseBody), { headers });
  } catch (error) {
    console.error('配置保存错误:', error);
    return new Response(
      JSON.stringify({ success: false, message: '更新配置失败: ' + error.message }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }
    );
  }
}

export { SECRET_FIELDS, buildSafeConfig, handleGetConfig, handleUpdateConfig };
