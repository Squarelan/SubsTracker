// @ts-check
/**
 * 配置与数据备份 / 恢复
 *
 * GET  /api/backup?includeSecrets=0|1
 * POST /api/restore  body: { backup, mode: 'merge'|'replace', includeSecrets?: boolean }
 *
 * 设计约束：
 * - 默认导出不含密钥/密码，避免备份文件泄露
 * - JWT_SECRET 永不导出、导入时也不覆盖（避免会话被意外作废；换环境请重新登录）
 * - 订阅 + reminder_rules 一并导出，保证多规则提醒可无损迁移
 */
import { DEFAULT_CONFIG, getConfig, updateConfig } from '../../data/config.js';
import { isValidTimezone } from '../../core/time.js';
import { sanitizeNotificationHours, sanitizeReminderRuleTemplates } from '../utils.js';
import * as subRepo from '../../data/subscriptions.repo.js';
import * as remindersRepo from '../../data/reminders.repo.js';
import { getCategories } from '../../data/categories.js';
import { putKVJson } from '../../data/kv.js';
import {
  exportAllSubscriptionIcons,
  commitDeleteIcon,
  restoreIconUnbury,
  readAllIconStatesIncludingDeleted
} from '../../data/subscription-icons.repo.js';
import { validateSubscriptionIcon } from '../../core/subscription-icon.js';
import { SUBSCRIPTION_MODES, clientSupportsModesV1, isExtendedModeRecord, isValidCalendarDay } from '../../core/subscription-modes.js';
import { exportLifecycleData, importLifecycleData } from '../../data/lifecycle.repo.js';
import { SECRET_FIELDS } from './config.js';
import { VERSION } from './extras.js';

const BACKUP_FORMAT = 'substracker-backup';
const BACKUP_VERSION = 1;

// 导入体积与条数上限，防止超大备份撑爆 Worker 内存 / KV 配额
const MAX_IMPORT_BYTES = 5 * 1024 * 1024; // 5MB
const MAX_IMPORT_SUBSCRIPTIONS = 5000;

/** 永不导出/覆盖的字段 */
const NEVER_EXPORT_FIELDS = ['JWT_SECRET', 'ADMIN_PASSWORD'];

/**
 * @param {any} data
 * @param {number} [status]
 */
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

/**
 * @param {any} config
 * @param {boolean} includeSecrets
 */
function buildExportConfig(config, includeSecrets) {
  /** @type {Record<string, any>} */
  const out = { ...config };
  // JWT_SECRET 与 ADMIN_PASSWORD 永不导出（恢复端也不会覆盖）
  for (const field of NEVER_EXPORT_FIELDS) {
    delete out[field];
  }

  if (!includeSecrets) {
    for (const key of SECRET_FIELDS) {
      if (key in out) out[key] = '';
    }
    // 剥离 BARK_SERVER 中可能内嵌的 Basic Auth 凭证或自定义路径 key
    if (typeof out.BARK_SERVER === 'string' && out.BARK_SERVER.trim()) {
      try {
        const parsed = new URL(out.BARK_SERVER.trim());
        if (parsed.username || parsed.password || (parsed.pathname && parsed.pathname !== '/')) {
          parsed.username = '';
          parsed.password = '';
          parsed.pathname = '/';
          out.BARK_SERVER = parsed.origin;
        }
      } catch {
        out.BARK_SERVER = '';
      }
    }
  }

  return out;
}

/**
 * GET /api/backup
 *
 * @param {Request} request
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace, SUBSCRIPTION_LIFECYCLE?: any }} env
 */
export async function handleExportBackup(request, env) {
  try {
    const url = new URL(request.url);
    const includeSecrets =
      url.searchParams.get('includeSecrets') === '1' ||
      url.searchParams.get('includeSecrets') === 'true';

    const config = await getConfig(env);
    const categories = await getCategories(env);
    const subscriptions = await subRepo.listAll(env);

    const rawRulesMap = await remindersRepo.listManyForSubscriptionsRaw(
      env,
      subscriptions.map((sub) => sub && sub.id).filter(Boolean)
    );

    /** @type {Record<string, any[]>} */
    const reminderRules = Object.create(null);
    for (const sub of subscriptions) {
      if (!sub || !sub.id) continue;
      const rawRules = rawRulesMap.has(sub.id) ? rawRulesMap.get(sub.id) : null;
      // 显式空数组 [] 表示用户主动静音，导出时原样保留；仅键缺失时回退 legacy 规则
      reminderRules[sub.id] = rawRules !== null
        ? rawRules
        : [remindersRepo.legacyFieldToRule(sub)];
    }

    // 导出体不附带运行时附加字段
    const cleanSubs = subscriptions.map((sub) => {
      const {
        reminderRules: _rr,
        reminderRulesSummary: _rs,
        iconState: _is,
        icon: _ic,
        resolvedIcon: _ri,
        ...rest
      } = sub || {};
      return rest;
    });

    const allowPartialIcons =
      url.searchParams.get('allowPartialIcons') === '1' ||
      url.searchParams.get('allowPartialIcons') === 'true';
    const iconExport = await exportAllSubscriptionIcons(env);
    if (iconExport.bound && !iconExport.ok && !allowPartialIcons) {
      return json(
        {
          success: false,
          code: 'icons_unavailable',
          message: '图标同步服务暂不可用，无法生成完整备份（可显式传入 allowPartialIcons=1 仅导出业务数据）'
        },
        503
      );
    }

    const lifecycleExport = env?.SUBSCRIPTION_LIFECYCLE ? await exportLifecycleData(env) : null;
    const backup = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      appVersion: VERSION,
      exportedAt: new Date().toISOString(),
      includeSecrets,
      config: buildExportConfig(config, includeSecrets),
      categories,
      subscriptions: cleanSubs,
      reminderRules,
      ...(lifecycleExport?.ok
        ? {
            subscriptionLifecycleV1: {
              version: 1,
              records: lifecycleExport.records || [],
              ledger: lifecycleExport.ledger || []
            }
          }
        : {}),
      ...(iconExport.ok
        ? { subscriptionIconsV1: iconExport.items }
        : iconExport.bound
          ? { iconsUnavailable: true }
          : {})
    };

    return new Response(JSON.stringify(backup, null, 2), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="substracker-backup-${new Date()
          .toISOString()
          .slice(0, 10)}.json"`
      }
    });
  } catch (error) {
    console.error('[backup] 导出失败:', error);
    return json(
      { success: false, message: '导出失败: ' + (error && error.message ? error.message : String(error)) },
      500
    );
  }
}

/**
 * 校验备份结构
 * @param {any} raw
 * @returns {{ ok: true, backup: any } | { ok: false, message: string }}
 */
/**
 * @param {any} sub
 * @param {number} index
 * @returns {string|null} 错误信息
 */
function validateSubscriptionEntry(sub, index) {
  if (!sub || typeof sub !== 'object') {
    return `subscriptions[${index}] 不是对象`;
  }
  if (typeof sub.id !== 'string' || !sub.id.trim() || /[/\\\s]/.test(sub.id)) {
    return `subscriptions[${index}] 缺少有效 id`;
  }
  if (new TextEncoder().encode(sub.id).length > 450) {
    return `subscriptions[${index}] 的 id 过长`;
  }
  if (typeof sub.name !== 'string' || !sub.name.trim()) {
    return `subscriptions[${index}] 缺少 name`;
  }
  const mode = sub.subscriptionMode || 'cycle';
  if (typeof mode !== 'string' || !SUBSCRIPTION_MODES.includes(/** @type {any} */ (mode))) {
    return `subscriptions[${index}] subscriptionMode 未知: ${mode}`;
  }
  if (mode === 'lifetime') {
    if (sub.expiryDate !== null && sub.expiryDate !== undefined && sub.expiryDate !== '') {
      return `subscriptions[${index}] 永久模式不能包含 expiryDate`;
    }
    sub.expiryDate = null;
  } else {
    if (!sub.expiryDate || Number.isNaN(new Date(sub.expiryDate).getTime())) {
      return `subscriptions[${index}] 缺少有效 expiryDate`;
    }
    if (mode === 'once' && sub.expiryDay && !isValidCalendarDay(sub.expiryDay)) {
      return `subscriptions[${index}] expiryDay 无效: ${sub.expiryDay}`;
    }
  }
  // 归一化 amount：拒绝非有限数与负数，非法置 null
  const amount = sub.amount;
  if (amount !== undefined && amount !== null && amount !== '') {
    const num = Number(amount);
    if (!Number.isFinite(num) || num < 0) {
      return `subscriptions[${index}] amount 非法（须为非负数字）`;
    }
    sub.amount = num;
  } else {
    sub.amount = null;
  }
  // 归一化 currency：仅放行已知币种，未知回退 CNY，防止任意字符串入库
  const VALID_CURRENCIES = ['CNY', 'USD', 'HKD', 'TWD', 'JPY', 'EUR', 'GBP', 'KRW', 'TRY'];
  const cur = String(sub.currency || 'CNY').toUpperCase();
  sub.currency = VALID_CURRENCIES.includes(cur) ? cur : 'CNY';
  return null;
}

function validateBackup(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, message: '备份内容不是有效 JSON 对象' };
  }
  if (raw.format && raw.format !== BACKUP_FORMAT) {
    return { ok: false, message: `不支持的备份格式: ${raw.format}` };
  }
  if (raw.version != null && Number(raw.version) > BACKUP_VERSION) {
    return { ok: false, message: `备份版本过高 (${raw.version})，请升级应用后再导入` };
  }
  if (!Array.isArray(raw.subscriptions)) {
    return { ok: false, message: '备份缺少 subscriptions 数组' };
  }
  if (raw.subscriptions.length > MAX_IMPORT_SUBSCRIPTIONS) {
    return { ok: false, message: `订阅数量超过上限 (${MAX_IMPORT_SUBSCRIPTIONS})` };
  }
  const seenIds = new Set();
  for (let i = 0; i < raw.subscriptions.length; i++) {
    const err = validateSubscriptionEntry(raw.subscriptions[i], i);
    if (err) return { ok: false, message: err };
    if (seenIds.has(raw.subscriptions[i].id)) {
      return { ok: false, message: `subscriptions[${i}] 存在重复 id: ${raw.subscriptions[i].id}` };
    }
    seenIds.add(raw.subscriptions[i].id);
  }
  if (raw.config != null && (typeof raw.config !== 'object' || Array.isArray(raw.config))) {
    return { ok: false, message: '备份配置必须是对象' };
  }
  const isValidRuleList = (list) =>
    Array.isArray(list) && list.every((r) => r && typeof r === 'object' && !Array.isArray(r));
  if (
    raw.reminderRules != null &&
    (typeof raw.reminderRules !== 'object' ||
      Array.isArray(raw.reminderRules) ||
      !Object.values(raw.reminderRules).every(isValidRuleList))
  ) {
    return { ok: false, message: 'reminderRules 必须是按订阅 ID 分组的规则数组' };
  }
  if (raw.subscriptions.some((s) => s.reminderRules != null && !isValidRuleList(s.reminderRules))) {
    return { ok: false, message: '订阅内的提醒规则格式错误' };
  }
  if (
    raw.categories != null &&
    (!Array.isArray(raw.categories) || raw.categories.some((c) => typeof c !== 'string'))
  ) {
    return { ok: false, message: '分类必须是字符串数组' };
  }
  if (raw.subscriptionIconsV1 !== undefined) {
    if (!Array.isArray(raw.subscriptionIconsV1)) {
      return { ok: false, status: 422, message: 'subscriptionIconsV1 必须是数组' };
    }
    const seenIconIds = new Set();
    for (let i = 0; i < raw.subscriptionIconsV1.length; i++) {
      const entry = raw.subscriptionIconsV1[i];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return { ok: false, status: 422, message: `subscriptionIconsV1[${i}] 不是对象` };
      }
      const subId = entry.subscriptionId;
      if (typeof subId !== 'string' || !subId.trim()) {
        return { ok: false, status: 422, message: `subscriptionIconsV1[${i}] 缺少 subscriptionId` };
      }
      if (seenIconIds.has(subId)) {
        return { ok: false, status: 422, message: `subscriptionIconsV1[${i}] 存在重复 subscriptionId: ${subId}` };
      }
      if (!seenIds.has(subId)) {
        return { ok: false, status: 422, message: `subscriptionIconsV1[${i}] 指向不存在的订阅 ID: ${subId}` };
      }
      if (!validateSubscriptionIcon(entry.icon)) {
        return { ok: false, status: 422, message: `subscriptionIconsV1[${i}] 图标对象不符合 v1 规范` };
      }
      seenIconIds.add(subId);
    }
  }
  return { ok: true, backup: raw };
}

const ALLOWED_CONFIG_KEYS = new Set(Object.keys(DEFAULT_CONFIG));

/**
 * 合并配置：仅接受已知配置白名单；默认不覆盖密钥空值；includeSecrets 时才写入非空密钥
 *
 * @param {any} current
 * @param {any} incoming
 * @param {boolean} includeSecrets
 */
function mergeConfig(current, incoming, includeSecrets) {
  if (!incoming || typeof incoming !== 'object') return current;

  /** @type {Record<string, any>} */
  const next = { ...current };

  for (const [key, value] of Object.entries(incoming)) {
    if (NEVER_EXPORT_FIELDS.includes(key) || !ALLOWED_CONFIG_KEYS.has(key)) continue;

    if (SECRET_FIELDS.includes(key)) {
      if (!includeSecrets) continue;
      if (typeof value === 'string' && value.trim() !== '') {
        next[key] = value;
      }
      continue;
    }

    if (key === 'ADMIN_USERNAME') {
      if (typeof value === 'string' && value.trim()) {
        next.ADMIN_USERNAME = value.trim();
      }
      continue;
    }

    if (key === 'TIMEZONE') {
      if (typeof value === 'string' && isValidTimezone(value.trim())) {
        next.TIMEZONE = value.trim();
      }
      continue;
    }

    if (key === 'NOTIFICATION_HOURS') {
      next.NOTIFICATION_HOURS = sanitizeNotificationHours(value);
      continue;
    }

    if (key === 'NOTIFY_EVERY_ALLOWED_HOUR') {
      next.NOTIFY_EVERY_ALLOWED_HOUR = value === true;
      continue;
    }

    if (key === 'BARK_DEEPLINK_ENABLED') {
      next.BARK_DEEPLINK_ENABLED = value === true || value === 'true';
      continue;
    }

    if (key === 'REMINDER_RULE_TEMPLATES') {
      next.REMINDER_RULE_TEMPLATES = sanitizeReminderRuleTemplates(value);
      continue;
    }

    if (value !== undefined) {
      next[key] = value;
    }
  }

  // 恢复业务配置不能替换管理员身份或使已作废的会话重新有效。
  next.ADMIN_USERNAME = current.ADMIN_USERNAME;
  next.JWT_SECRET = current.JWT_SECRET;
  next.ADMIN_PASSWORD = current.ADMIN_PASSWORD;
  return next;
}

/**
 * POST /api/restore
 *
 * @param {Request} request
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace, SUBSCRIPTION_LIFECYCLE?: any }} env
 */
export async function handleImportBackup(request, env) {
  try {
    // 体积限制：拒绝明显过大的请求体，避免撑爆 Worker 内存
    const contentLength = Number(request.headers.get('Content-Length') || 0);
    if (contentLength > MAX_IMPORT_BYTES) {
      return json({ success: false, message: `备份过大 (${Math.round(contentLength / 1024 / 1024)}MB)，上限 ${MAX_IMPORT_BYTES / 1024 / 1024}MB` }, 400);
    }

    let body;
    try {
      const text = await request.text();
      if (new TextEncoder().encode(text).length > MAX_IMPORT_BYTES) {
        return json({ success: false, message: `备份过大，上限 ${MAX_IMPORT_BYTES / 1024 / 1024}MB` }, 400);
      }
      body = JSON.parse(text);
    } catch {
      return json({ success: false, message: '请求体不是合法 JSON' }, 400);
    }

    // 兼容：body 直接是备份，或 { backup, mode, includeSecrets }
    const rawBackup = body && body.backup ? body.backup : body;
    const mode = body && body.mode === 'replace' ? 'replace' : 'merge';
    const includeSecrets = !!(body && body.includeSecrets);
    const modesV1Client = clientSupportsModesV1(request);

    if (!modesV1Client && mode === 'replace' && env?.SUBSCRIPTION_LIFECYCLE) {
      const existingAll = await subRepo.listAll(env).catch(() => []);
      if (existingAll.some(isExtendedModeRecord)) {
        return json(
          {
            success: false,
            code: 'CLIENT_UPGRADE_REQUIRED',
            message: '服务端包含一次性或永久订阅，请升级客户端后再执行覆盖恢复'
          },
          409
        );
      }
    }

    const validated = validateBackup(rawBackup);
    if (!validated.ok) {
      return json(
        { success: false, message: /** @type {any} */ (validated).message },
        /** @type {any} */ (validated).status || 400
      );
    }
    const backup = /** @type {any} */ (validated).backup;

    // 先写订阅/规则，再写配置：避免配置已改但数据半残
    const incomingSubs = backup.subscriptions.filter((s) => s && typeof s.id === 'string' && s.id);
    if (mode === 'replace' && incomingSubs.length === 0) {
      return json(
        { success: false, message: '覆盖模式拒绝空订阅列表（请确认备份完整或改用合并模式）' },
        400
      );
    }

    const rulesMap =
      backup.reminderRules && typeof backup.reminderRules === 'object' ? backup.reminderRules : {};

    let importedRules = 0;
    /** @type {Array<{ subId: string, rules: any[] }>} */
    const rulesToWrite = [];

    // 先在内存中规范化提醒规则并同步 legacy 提醒字段，避免逐条回写引发大量 KV 子请求
    const subsToWrite = incomingSubs.map((sub) => {
      const {
        reminderRules: inlineRules,
        reminderRulesSummary: _rs,
        iconState: _is,
        icon: _ic,
        resolvedIcon: _ri,
        ...rest
      } = sub;
      let rules = Array.isArray(rulesMap[sub.id]) ? rulesMap[sub.id] : null;
      if (!rules && Array.isArray(inlineRules)) rules = inlineRules;
      if (rules !== null) {
        const normalized = rules.map((r) => remindersRepo.normalizeRule(r));
        rulesToWrite.push({ subId: sub.id, rules: normalized });
        importedRules += normalized.length;
        const legacy = remindersRepo.deriveLegacyFromRules(normalized);
        return {
          ...rest,
          reminderUnit: legacy.unit,
          reminderValue: legacy.value,
          reminderDays: legacy.unit === 'day' ? legacy.value : undefined,
          reminderHours: legacy.unit === 'hour' ? legacy.value : undefined
        };
      }
      return rest;
    });

    const existingIds = await subRepo.listIds(env);
    const oldIdsBeforeReplace = mode === 'replace' ? existingIds : [];
    const incomingIdSet = new Set(subsToWrite.map((s) => s.id));
    if (mode === 'merge') {
      const mergedIds = new Set([...existingIds, ...incomingIdSet]);
      if (mergedIds.size > MAX_IMPORT_SUBSCRIPTIONS) {
        return json(
          { success: false, message: `合并后订阅数量超过上限 (${MAX_IMPORT_SUBSCRIPTIONS})` },
          400
        );
      }
    }

    if (backup.subscriptionLifecycleV1 && env?.SUBSCRIPTION_LIFECYCLE) {
      const lcSection = backup.subscriptionLifecycleV1;
      const lcRecs = Array.isArray(lcSection.records) ? lcSection.records : [];
      const lcLedger = Array.isArray(lcSection.ledger) ? lcSection.ledger : [];
      const nowMs = Date.now();
      // 已超恢复期限的回收项仅导入去标识化账本，不复活正文也不延长 purgeAt
      const safeRecs = lcRecs.filter((r) => {
        if (!r || !r.id) return false;
        if (r.lifecycleState === 'trashed' && r.purgeAt && nowMs >= Date.parse(r.purgeAt)) {
          return false;
        }
        return true;
      });
      await importLifecycleData(env, {
        mode,
        records: safeRecs,
        ledger: lcLedger
      });
    }

    if (mode === 'replace') {
      await subRepo.replaceAll(env, subsToWrite);
    } else {
      await subRepo.saveMany(env, subsToWrite);
    }
    const importedSubs = subsToWrite.length;

    await Promise.all(
      rulesToWrite.map(({ subId, rules }) => remindersRepo.replaceForSubscription(env, subId, rules))
    );

    // 覆盖模式在写入新数据完成后，再清理已被移除的旧订阅提醒规则
    if (mode === 'replace') {
      const removedIds = oldIdsBeforeReplace.filter((id) => !incomingIdSet.has(id));
      await Promise.all(removedIds.map((id) => remindersRepo.clearForSubscription(env, id)));
      await Promise.all(removedIds.map((id) => commitDeleteIcon(env, id, `restore-replace-${id}`)));
    }

    // 恢复图标状态（权威来源为 IconCoordinator DO，不信任备份中的旧 revision）
    const iconStats = {
      applied: 0,
      skipped: 0,
      conflicts: 0,
      failed: 0,
      /** @type {Array<{ subscriptionId: string, reason: string }>} */
      failedItems: []
    };
    const hasIconSection = Array.isArray(backup.subscriptionIconsV1);
    /** @type {Map<string, any>} */
    const incomingIconMap = new Map();
    if (hasIconSection) {
      for (const entry of backup.subscriptionIconsV1) {
        incomingIconMap.set(entry.subscriptionId, entry.icon);
      }
    }
    const existingIconStates = await readAllIconStatesIncludingDeleted(
      env,
      subsToWrite.map((s) => s.id)
    ).catch(() => null);

    if (existingIconStates !== null) {
      for (const sub of subsToWrite) {
        const current = existingIconStates[sub.id] || null;
        if (incomingIconMap.has(sub.id)) {
          const res = await restoreIconUnbury(env, sub.id, {
            icon: incomingIconMap.get(sub.id),
            mode: 'set'
          });
          if (res.ok) iconStats.applied++;
          else {
            iconStats.failed++;
            iconStats.failedItems.push({ subscriptionId: sub.id, reason: 'write_failed' });
          }
        } else if (hasIconSection && mode === 'replace') {
          if (current && (current.status === 'deleted' || current.revision > 0)) {
            const res = await restoreIconUnbury(env, sub.id, { mode: 'reset' });
            if (res.ok) iconStats.applied++;
            else {
              iconStats.failed++;
              iconStats.failedItems.push({ subscriptionId: sub.id, reason: 'reset_failed' });
            }
          } else {
            iconStats.skipped++;
          }
        } else if (current && current.status === 'deleted') {
          // 同 ID 正式恢复时显式解除墓碑并分配更高版本
          const res = await restoreIconUnbury(env, sub.id, { mode: 'unbury_keep' });
          if (res.ok) iconStats.applied++;
          else {
            iconStats.failed++;
            iconStats.failedItems.push({ subscriptionId: sub.id, reason: 'unbury_failed' });
          }
        } else {
          iconStats.skipped++;
        }
      }
    } else if (hasIconSection && incomingIconMap.size > 0) {
      iconStats.failed = incomingIconMap.size;
      for (const subId of incomingIconMap.keys()) {
        iconStats.failedItems.push({ subscriptionId: subId, reason: 'icons_unavailable' });
      }
    }

    // 分类
    let importedCategories = 0;
    if (Array.isArray(backup.categories)) {
      const cats = [
        ...new Set(
          backup.categories
            .filter((c) => typeof c === 'string' && c.trim())
            .map((c) => c.trim())
        )
      ];
      importedCategories = cats.length;
      if (mode === 'replace') {
        await putKVJson(env, 'categories', cats.sort());
      } else {
        const existing = await getCategories(env);
        const set = new Set([...existing, ...cats]);
        await putKVJson(env, 'categories', [...set].sort());
      }
    }

    // 配置放最后，在最新版本上原子合并；恢复不能撤销并发的密码轮换。
    if (backup.config && typeof backup.config === 'object') {
      await updateConfig(env, current => mergeConfig(current, backup.config, includeSecrets));
    }

    return json({
      success: true,
      message: `恢复完成（模式: ${mode === 'replace' ? '覆盖' : '合并'}）`,
      stats: {
        subscriptions: importedSubs,
        reminderRules: importedRules,
        categories: importedCategories,
        configRestored: !!backup.config,
        secretsApplied: includeSecrets,
        icons: iconStats
      }
    });
  } catch (error) {
    console.error('[backup] 导入失败:', error);
    return json(
      { success: false, message: '导入失败: ' + (error && error.message ? error.message : String(error)) },
      500
    );
  }
}
