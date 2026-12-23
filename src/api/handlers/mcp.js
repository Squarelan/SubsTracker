// @ts-check
/**
 * 原生 Streamable HTTP MCP 服务端（零外部依赖，运行于 Cloudflare Workers）
 *
 * 挂载路径：/mcp
 * 鉴权方式：Authorization: Bearer <MCP_API_TOKEN>（通过 Cloudflare Worker Secret 注入）
 * 设计约束：
 * - Fail-closed：未配置 MCP_API_TOKEN 时返回 503，绝不裸奔开放
 * - 复用现有业务层与 Durable Object 协调器，绝不绕过一致性保证
 * - 配置与备份导出强制脱敏，绝不向 MCP 客户端下发任何密码或渠道密钥
 */

import { constantTimeEqual } from '../../core/auth.js';
import { getNowInTimezone, getDaysBetween } from '../../core/time.js';
import { getConfig } from '../../data/config.js';
import {
  getAllSubscriptions,
  getSubscription,
  createSubscription,
  updateSubscription,
  deleteSubscription,
  manualRenewSubscription,
  toggleSubscriptionStatus,
  syncLegacyReminderFields
} from '../../data/subscriptions.js';
import * as remindersRepo from '../../data/reminders.repo.js';
import * as notifyLogsRepo from '../../data/notification-logs.repo.js';
import * as schedLogsRepo from '../../data/scheduler-logs.repo.js';
import { getCategories, addCategory } from '../../data/categories.js';
import { getNextFireTime } from '../../services/notify/reminder-engine.js';
import { buildSafeConfig } from './config.js';
import { handleDashboardStats } from './dashboard.js';
import { handleExportBackup } from './backup.js';
import { handleTestNotification } from './test-notification.js';
import { testSingleSubscriptionNotification } from './subscriptions.js';
import { VERSION } from './extras.js';

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id, MCP-Protocol-Version'
};

/**
 * @param {any} payload
 * @param {number} [status]
 * @param {Record<string, string>} [extraHeaders]
 */
function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
      ...extraHeaders
    }
  });
}

/**
 * @param {string | number | null} id
 * @param {number} code
 * @param {string} message
 * @param {any} [data]
 */
function rpcError(id, code, message, data) {
  return {
    jsonrpc: '2.0',
    id: id === undefined ? null : id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {})
    }
  };
}

/**
 * @param {string | number | null} id
 * @param {any} result
 */
function rpcResult(id, result) {
  return {
    jsonrpc: '2.0',
    id,
    result
  };
}

/**
 * @param {Request} request
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace, MCP_API_TOKEN?: string }} env
 * @returns {Promise<Response | null>}
 */
async function authenticateMcpRequest(request, env) {
  const config = await getConfig(env);
  if (config && config.MCP_ENABLED === false) {
    return jsonResponse(
      rpcError(null, -32001, 'MCP 服务已在系统配置中关闭'),
      503
    );
  }

  // 优先使用后台系统配置保存的 MCP_API_TOKEN，其次回退 Cloudflare Worker Secret
  const cfgToken = typeof config?.MCP_API_TOKEN === 'string' ? config.MCP_API_TOKEN.trim() : '';
  const envToken = typeof env?.MCP_API_TOKEN === 'string' ? env.MCP_API_TOKEN.trim() : '';
  const expected = cfgToken || envToken;
  if (!expected) {
    return jsonResponse(
      rpcError(null, -32001, 'MCP 服务未启用：请在系统配置中生成 MCP 令牌，或配置 Worker Secret MCP_API_TOKEN'),
      503
    );
  }

  const authHeader = request.headers.get('Authorization') || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const supplied = match ? match[1].trim() : '';
  if (!supplied || !(await constantTimeEqual(supplied, expected))) {
    return jsonResponse(
      rpcError(null, -32002, '未授权：缺少或无效的 Bearer Token'),
      401,
      { 'WWW-Authenticate': 'Bearer realm="SubsTracker MCP"' }
    );
  }

  return null;
}

/** @type {Array<{ name: string, description: string, inputSchema: Record<string, any> }>} */
const MCP_TOOLS = [
  {
    name: 'sub_dashboard',
    description: '获取 SubsTracker 仪表盘总览：月度/年度/周期性支出（含动态汇率折算）、活跃与 7 天内到期数量、近期付款、即将续费、按分类统计及最近调度状态。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'sub_list',
    description: '列出并筛选订阅，自动计算剩余天数 daysRemaining。支持关键词搜索、分类筛选、状态筛选（active/inactive/expired/expiring）与排序。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '模糊搜索名称、分类、自定义类型或备注' },
        category: { type: 'string', description: '按分类精确筛选' },
        status: {
          type: 'string',
          enum: ['all', 'active', 'inactive', 'expired', 'expiring'],
          description: '状态筛选，默认 all'
        },
        expiringWithinDays: {
          type: 'integer',
          minimum: 0,
          maximum: 3650,
          description: '当 status=expiring 时匹配未来 N 天内到期（默认 30）'
        },
        sortBy: {
          type: 'string',
          enum: ['expiry', 'amount', 'name'],
          description: '排序方式，默认 expiry（到期日升序）'
        },
        includePayments: {
          type: 'boolean',
          description: '是否附带完整 paymentHistory，默认 false 以保持精简'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'sub_get',
    description: '获取单条订阅的完整详情（含多档位提醒规则、下次提醒触发时间与支付记录）。可传 id，或传 name 按名称查找。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '订阅 ID' },
        name: { type: 'string', description: '订阅名称（未传 id 时按名称精确或唯一模糊匹配）' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'sub_create',
    description: '创建一条新订阅。未传 reminderRules 时自动套用智能预设（到期前 7/3/1 天 + 到期当天）。',
    inputSchema: {
      type: 'object',
      required: ['name', 'expiryDate'],
      properties: {
        name: { type: 'string', description: '订阅名称（必填）' },
        expiryDate: { type: 'string', description: '到期日期，如 YYYY-MM-DD 或 ISO 字符串（必填）' },
        startDate: { type: 'string', description: '开始日期（可选）' },
        amount: { type: 'number', minimum: 0, description: '价格金额（可选）' },
        currency: {
          type: 'string',
          enum: ['CNY', 'USD', 'HKD', 'TWD', 'JPY', 'EUR', 'GBP', 'KRW', 'TRY'],
          description: '币种，默认 CNY'
        },
        periodValue: { type: 'integer', minimum: 1, maximum: 1000, description: '周期数值，默认 1' },
        periodUnit: { type: 'string', enum: ['day', 'month', 'year'], description: '周期单位，默认 month' },
        category: { type: 'string', description: '分类名（不存在会自动加入分类列表）' },
        customType: { type: 'string', description: '自定义标签/类型（如 VPS、域名、会员）' },
        notes: { type: 'string', description: '备注' },
        subscriptionMode: { type: 'string', enum: ['cycle', 'reset'], description: '续订计算模式，默认 cycle' },
        autoRenew: { type: 'boolean', description: '是否自动续订，默认 true' },
        isActive: { type: 'boolean', description: '是否启用，默认 true' },
        useLunar: { type: 'boolean', description: '是否按农历周期计算，默认 false' },
        endOfMonth: { type: 'boolean', description: '是否按月末对齐（公历），默认 false' },
        reminderRules: {
          type: 'array',
          description: '自定义提醒规则数组；传 [] 表示静音；不传则使用默认 7/3/1/0 天预设',
          items: { type: 'object' }
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'sub_update',
    description: '局部更新已有订阅（只需传入要修改的字段，其余自动保留原值）。如传入 reminderRules 则整体替换提醒规则。',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: '订阅 ID（必填）' },
        name: { type: 'string' },
        expiryDate: { type: 'string', description: '新到期日期 YYYY-MM-DD 或 ISO' },
        startDate: { type: ['string', 'null'] },
        amount: { type: ['number', 'null'], minimum: 0 },
        currency: { type: 'string', enum: ['CNY', 'USD', 'HKD', 'TWD', 'JPY', 'EUR', 'GBP', 'KRW', 'TRY'] },
        periodValue: { type: 'integer', minimum: 1, maximum: 1000 },
        periodUnit: { type: 'string', enum: ['day', 'month', 'year'] },
        category: { type: 'string' },
        customType: { type: 'string' },
        notes: { type: 'string' },
        subscriptionMode: { type: 'string', enum: ['cycle', 'reset'] },
        autoRenew: { type: 'boolean' },
        isActive: { type: 'boolean' },
        useLunar: { type: 'boolean' },
        endOfMonth: { type: 'boolean' },
        reminderRules: {
          type: 'array',
          description: '可选：传数组则整体替换提醒规则',
          items: { type: 'object' }
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'sub_renew',
    description: '手动续费某条订阅：按周期顺延到期日，并自动追加一条支付历史记录。',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: '订阅 ID' },
        paymentDate: { type: 'string', description: '支付日期 YYYY-MM-DD 或 ISO（默认当前时间）' },
        amount: { type: 'number', minimum: 0, description: '本次续费金额（默认沿用订阅金额）' },
        periodMultiplier: { type: 'integer', minimum: 1, maximum: 120, description: '续费周期倍数，默认 1' },
        note: { type: 'string', description: '续费备注，默认“手动续订”' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'sub_toggle',
    description: '启用或停用指定订阅。',
    inputSchema: {
      type: 'object',
      required: ['id', 'isActive'],
      properties: {
        id: { type: 'string', description: '订阅 ID' },
        isActive: { type: 'boolean', description: 'true=启用，false=停用' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'sub_delete',
    description: '删除指定订阅，并联动清理其提醒规则。',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: '订阅 ID' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'sub_reminders_manage',
    description: '管理某条订阅的多档位提醒规则（查看、新增、更新、删除、整体替换、套用默认预设、确认过期提醒）。',
    inputSchema: {
      type: 'object',
      required: ['subId', 'action'],
      properties: {
        subId: { type: 'string', description: '订阅 ID' },
        action: {
          type: 'string',
          enum: ['list', 'add', 'update', 'delete', 'replace', 'apply_preset', 'acknowledge'],
          description: '操作类型'
        },
        ruleId: { type: 'string', description: 'update / delete / acknowledge 时必填' },
        rule: {
          type: 'object',
          description: 'add / update 时的规则对象（type: before_expiry|on_expiry|after_expiry, value, unit: days|hours, matchMode, repeatInWindow, repeatInterval, repeatUntil, isEnabled）'
        },
        rules: {
          type: 'array',
          description: 'replace 时的完整规则数组（传 [] 表示静音）',
          items: { type: 'object' }
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'sub_categories',
    description: '查看当前所有订阅分类，或新增一个分类名称。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add'], description: '默认 list' },
        name: { type: 'string', description: 'action=add 时要添加的分类名' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'sub_test_notify',
    description: '发送测试通知：传 subId 则对单条订阅触发全启用渠道测试；传 channel（如 telegram/email/bark/notifyx/webhook/wechatbot/gotify/serverchan/pushplus/ntfy/wpush）则测试单个渠道。',
    inputSchema: {
      type: 'object',
      properties: {
        subId: { type: 'string', description: '订阅 ID（测试该订阅的实际提醒内容）' },
        channel: {
          type: 'string',
          enum: ['telegram', 'notifyx', 'webhook', 'wechatbot', 'email', 'bark', 'gotify', 'serverchan', 'pushplus', 'ntfy', 'wpush'],
          description: '通知渠道名（测试该渠道连通性）'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'sub_logs',
    description: '查询通知发送日志（notification）或定时调度执行日志（scheduler），用于排查漏发或检查推送记录。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['notification', 'scheduler'], description: '默认 notification' },
        subId: { type: 'string', description: '仅 notification：按订阅 ID 筛选' },
        channel: { type: 'string', description: '仅 notification：按渠道筛选' },
        status: { type: 'string', enum: ['success', 'failed'], description: '仅 notification：按状态筛选' },
        since: { type: 'string', description: '仅 notification：起始 ISO 时间' },
        until: { type: 'string', description: '仅 notification：结束 ISO 时间' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '返回条数，默认 20' },
        cursor: { type: 'string', description: '仅 notification：分页游标' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'sub_config_get',
    description: '获取 SubsTracker 脱敏系统配置（时区、允许通知小时段、已启用的通知渠道、各渠道配置状态等；绝不返回密码或密钥）。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'sub_backup_export',
    description: '导出当前订阅、提醒规则、分类与脱敏系统配置的完整 JSON 备份（强制不含密钥与密码）。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  }
];

/**
 * 解析并查找订阅（优先按 id，其次按精确或唯一模糊名称）
 * @param {any} env
 * @param {{ id?: string, name?: string }} args
 */
async function resolveSubscription(env, args) {
  if (typeof args.id === 'string' && args.id.trim()) {
    const sub = await getSubscription(args.id.trim(), env);
    if (!sub) throw new Error(`订阅不存在: ${args.id}`);
    return sub;
  }
  if (typeof args.name === 'string' && args.name.trim()) {
    const needle = args.name.trim().toLowerCase();
    const all = await getAllSubscriptions(env);
    const exact = all.filter((s) => String(s.name || '').trim().toLowerCase() === needle);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) {
      throw new Error(`存在多条同名订阅，请指定 id：${exact.map((s) => `${s.name}(${s.id})`).join(', ')}`);
    }
    const partial = all.filter((s) => String(s.name || '').toLowerCase().includes(needle));
    if (partial.length === 1) return partial[0];
    if (partial.length > 1) {
      throw new Error(`匹配到多条订阅，请指定 id：${partial.slice(0, 8).map((s) => `${s.name}(${s.id})`).join(', ')}`);
    }
    throw new Error(`未找到名称包含 "${args.name}" 的订阅`);
  }
  throw new Error('请提供订阅 id 或 name');
}

/**
 * 执行具体 MCP 工具调用
 * @param {string} name
 * @param {Record<string, any>} args
 * @param {any} env
 * @param {string} origin
 */
async function executeTool(name, args, env, origin) {
  const input = args && typeof args === 'object' ? args : {};

  switch (name) {
    case 'sub_dashboard': {
      const config = await getConfig(env);
      const res = await handleDashboardStats(env, config);
      const body = await res.json();
      if (!res.ok || !body?.success) {
        throw new Error(body?.message || '获取仪表盘统计失败');
      }
      return body.data;
    }

    case 'sub_list': {
      const [subs, config] = await Promise.all([getAllSubscriptions(env), getConfig(env)]);
      const timezone = config?.TIMEZONE || 'UTC';
      const now = getNowInTimezone(timezone);
      const query = typeof input.query === 'string' ? input.query.trim().toLowerCase() : '';
      const category = typeof input.category === 'string' ? input.category.trim() : '';
      const status = typeof input.status === 'string' ? input.status : 'all';
      const withinDays = Number.isFinite(Number(input.expiringWithinDays))
        ? Math.max(0, Math.floor(Number(input.expiringWithinDays)))
        : 30;
      const sortBy = typeof input.sortBy === 'string' ? input.sortBy : 'expiry';
      const includePayments = input.includePayments === true;

      let enriched = subs.map((s) => {
        const expDate = s.expiryDate ? new Date(s.expiryDate) : null;
        const daysRemaining = expDate && !Number.isNaN(expDate.getTime())
          ? getDaysBetween(now.utc, expDate, timezone)
          : null;
        const base = includePayments
          ? { ...s, daysRemaining }
          : (() => {
              const { paymentHistory, ...rest } = s;
              return {
                ...rest,
                daysRemaining,
                paymentCount: Array.isArray(paymentHistory) ? paymentHistory.length : 0
              };
            })();
        return base;
      });

      if (query) {
        enriched = enriched.filter((s) =>
          [s.name, s.category, s.customType, s.notes]
            .filter(Boolean)
            .some((v) => String(v).toLowerCase().includes(query))
        );
      }
      if (category) {
        enriched = enriched.filter((s) => String(s.category || '').trim() === category);
      }
      if (status === 'active') {
        enriched = enriched.filter((s) => s.isActive !== false);
      } else if (status === 'inactive') {
        enriched = enriched.filter((s) => s.isActive === false);
      } else if (status === 'expired') {
        enriched = enriched.filter((s) => s.daysRemaining !== null && s.daysRemaining < 0);
      } else if (status === 'expiring') {
        enriched = enriched.filter(
          (s) => s.isActive !== false && s.daysRemaining !== null && s.daysRemaining >= 0 && s.daysRemaining <= withinDays
        );
      }

      if (sortBy === 'amount') {
        enriched.sort((a, b) => (Number(b.amount) || 0) - (Number(a.amount) || 0));
      } else if (sortBy === 'name') {
        enriched.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN'));
      } else {
        enriched.sort((a, b) => {
          const ta = a.expiryDate ? new Date(a.expiryDate).getTime() : Infinity;
          const tb = b.expiryDate ? new Date(b.expiryDate).getTime() : Infinity;
          return ta - tb;
        });
      }

      return {
        timezone,
        total: enriched.length,
        subscriptions: enriched
      };
    }

    case 'sub_get': {
      const sub = await resolveSubscription(env, input);
      const [config, rawRules] = await Promise.all([
        getConfig(env),
        remindersRepo.listForSubscriptionRaw(env, sub.id)
      ]);
      const timezone = config?.TIMEZONE || 'UTC';
      const now = getNowInTimezone(timezone);
      const expDate = sub.expiryDate ? new Date(sub.expiryDate) : null;
      const daysRemaining = expDate && !Number.isNaN(expDate.getTime())
        ? getDaysBetween(now.utc, expDate, timezone)
        : null;
      const rules = rawRules !== null ? rawRules : [remindersRepo.legacyFieldToRule(sub)];
      const nowIso = new Date().toISOString();
      const upcomingReminders = sub.isActive === false
        ? []
        : rules
            .map((r) => ({
              ruleId: r.id,
              type: r.type,
              value: r.value,
              unit: r.unit,
              nextFireTime: getNextFireTime(r, sub.expiryDate, nowIso)
            }))
            .filter((t) => t.nextFireTime !== null)
            .sort((a, b) => new Date(a.nextFireTime).getTime() - new Date(b.nextFireTime).getTime());

      return {
        ...sub,
        daysRemaining,
        reminderRules: rules,
        reminderRulesSummary: remindersRepo.formatRulesSummary(rules),
        nextReminder: upcomingReminders[0] || null,
        upcomingReminders
      };
    }

    case 'sub_create': {
      const result = await createSubscription(input, env);
      if (!result.success || !result.subscription) {
        throw new Error(result.message || '创建订阅失败');
      }
      const incoming = Array.isArray(input.reminderRules) ? input.reminderRules : null;
      const rules = incoming !== null
        ? incoming.map(remindersRepo.normalizeRule)
        : remindersRepo.defaultPresetRules();
      await remindersRepo.replaceForSubscription(env, result.subscription.id, rules);
      await syncLegacyReminderFields(env, result.subscription.id, rules);
      const latest = (await getSubscription(result.subscription.id, env)) || result.subscription;
      return {
        success: true,
        subscription: {
          ...latest,
          reminderRules: rules,
          reminderRulesSummary: remindersRepo.formatRulesSummary(rules)
        }
      };
    }

    case 'sub_update': {
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      if (!id) throw new Error('缺少订阅 id');
      const existing = await getSubscription(id, env);
      if (!existing) throw new Error(`订阅不存在: ${id}`);

      // 支持局部更新：未传的必填/配置字段沿用现值
      const mergedInput = {
        name: input.name !== undefined ? input.name : existing.name,
        expiryDate: input.expiryDate !== undefined ? input.expiryDate : existing.expiryDate,
        startDate: input.startDate !== undefined ? input.startDate : existing.startDate,
        amount: input.amount !== undefined ? input.amount : existing.amount,
        currency: input.currency !== undefined ? input.currency : existing.currency,
        periodValue: input.periodValue !== undefined ? input.periodValue : existing.periodValue,
        periodUnit: input.periodUnit !== undefined ? input.periodUnit : existing.periodUnit,
        category: input.category !== undefined ? input.category : existing.category,
        customType: input.customType !== undefined ? input.customType : existing.customType,
        notes: input.notes !== undefined ? input.notes : existing.notes,
        subscriptionMode: input.subscriptionMode !== undefined ? input.subscriptionMode : existing.subscriptionMode,
        autoRenew: input.autoRenew !== undefined ? input.autoRenew : existing.autoRenew,
        isActive: input.isActive !== undefined ? input.isActive : existing.isActive,
        useLunar: input.useLunar !== undefined ? input.useLunar : existing.useLunar,
        endOfMonth: input.endOfMonth !== undefined ? input.endOfMonth : existing.endOfMonth
      };

      const result = await updateSubscription(id, mergedInput, env);
      if (!result.success) {
        throw new Error(result.message || '更新订阅失败');
      }

      if (Array.isArray(input.reminderRules)) {
        const rules = input.reminderRules.map(remindersRepo.normalizeRule);
        await remindersRepo.replaceForSubscription(env, id, rules);
        await syncLegacyReminderFields(env, id, rules);
      }

      const latest = (await getSubscription(id, env)) || result.subscription;
      const rules = await remindersRepo.listForSubscription(env, id);
      return {
        success: true,
        subscription: {
          ...latest,
          reminderRules: rules,
          reminderRulesSummary: remindersRepo.formatRulesSummary(rules)
        }
      };
    }

    case 'sub_renew': {
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      if (!id) throw new Error('缺少订阅 id');
      const result = await manualRenewSubscription(id, env, {
        paymentDate: input.paymentDate,
        amount: input.amount,
        periodMultiplier: input.periodMultiplier,
        note: input.note
      });
      if (!result.success) throw new Error(result.message || '续订失败');
      return result;
    }

    case 'sub_toggle': {
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      if (!id) throw new Error('缺少订阅 id');
      if (typeof input.isActive !== 'boolean') throw new Error('isActive 必须为布尔值');
      const result = await toggleSubscriptionStatus(id, input.isActive, env);
      if (!result.success) throw new Error(result.message || '切换状态失败');
      return result;
    }

    case 'sub_delete': {
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      if (!id) throw new Error('缺少订阅 id');
      const result = await deleteSubscription(id, env);
      if (!result.success) throw new Error(result.message || '删除订阅失败');
      return { success: true, id };
    }

    case 'sub_reminders_manage': {
      const subId = typeof input.subId === 'string' ? input.subId.trim() : '';
      if (!subId) throw new Error('缺少 subId');
      const sub = await getSubscription(subId, env);
      if (!sub) throw new Error(`订阅不存在: ${subId}`);

      const action = String(input.action || 'list');
      if (action === 'list') {
        const rules = await remindersRepo.listForSubscription(env, subId);
        return { success: true, subId, rules, summary: remindersRepo.formatRulesSummary(rules) };
      }
      if (action === 'add') {
        const rule = await remindersRepo.addRule(env, subId, input.rule || {});
        const rules = await remindersRepo.listForSubscription(env, subId);
        await syncLegacyReminderFields(env, subId, rules);
        return { success: true, rule, rules };
      }
      if (action === 'update') {
        if (!input.ruleId) throw new Error('update 需要提供 ruleId');
        const updated = await remindersRepo.updateRule(env, subId, String(input.ruleId), input.rule || {});
        if (!updated) throw new Error(`规则不存在: ${input.ruleId}`);
        const rules = await remindersRepo.listForSubscription(env, subId);
        await syncLegacyReminderFields(env, subId, rules);
        return { success: true, rule: updated, rules };
      }
      if (action === 'delete') {
        if (!input.ruleId) throw new Error('delete 需要提供 ruleId');
        const ok = await remindersRepo.deleteRule(env, subId, String(input.ruleId));
        if (!ok) throw new Error(`规则不存在: ${input.ruleId}`);
        const rules = await remindersRepo.listForSubscription(env, subId);
        await syncLegacyReminderFields(env, subId, rules);
        return { success: true, rules };
      }
      if (action === 'replace') {
        if (!Array.isArray(input.rules)) throw new Error('replace 需要提供 rules 数组');
        await remindersRepo.replaceForSubscription(env, subId, input.rules);
        const rules = await remindersRepo.listForSubscription(env, subId);
        await syncLegacyReminderFields(env, subId, rules);
        return { success: true, rules };
      }
      if (action === 'apply_preset') {
        const presets = remindersRepo.defaultPresetRules();
        await remindersRepo.replaceForSubscription(env, subId, presets);
        await syncLegacyReminderFields(env, subId, presets);
        return { success: true, rules: presets };
      }
      if (action === 'acknowledge') {
        if (!input.ruleId) throw new Error('acknowledge 需要提供 ruleId');
        const ok = await remindersRepo.acknowledgeRule(env, subId, String(input.ruleId));
        if (!ok) throw new Error(`规则不存在: ${input.ruleId}`);
        return { success: true, subId, ruleId: String(input.ruleId) };
      }
      throw new Error(`不支持的 action: ${action}`);
    }

    case 'sub_categories': {
      const action = String(input.action || 'list');
      if (action === 'add') {
        const catName = typeof input.name === 'string' ? input.name.trim() : '';
        if (!catName) throw new Error('分类名不能为空');
        await addCategory(env, catName);
      }
      return { success: true, categories: await getCategories(env) };
    }

    case 'sub_test_notify': {
      const subId = typeof input.subId === 'string' ? input.subId.trim() : '';
      const channel = typeof input.channel === 'string' ? input.channel.trim() : '';
      if (!subId && !channel) {
        throw new Error('请提供 subId 或 channel 之一');
      }
      if (subId) {
        const res = await testSingleSubscriptionNotification(subId, env);
        if (!res.success) throw new Error(res.message || '订阅测试通知失败');
        return res;
      }
      const req = new Request(`${origin}/api/test-notification`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: channel })
      });
      const res = await handleTestNotification(req, env);
      const body = await res.json();
      if (!res.ok || !body?.success) {
        throw new Error(body?.message || '渠道测试通知失败');
      }
      return body;
    }

    case 'sub_logs': {
      const kind = String(input.kind || 'notification');
      const limit = Math.min(200, Math.max(1, Number(input.limit) || 20));
      if (kind === 'scheduler') {
        const logs = await schedLogsRepo.getRecent(env, limit);
        return { kind: 'scheduler', count: logs.length, logs };
      }
      const page = await notifyLogsRepo.queryPage(env, {
        subId: typeof input.subId === 'string' ? input.subId : undefined,
        channel: typeof input.channel === 'string' ? input.channel : undefined,
        status: input.status === 'success' || input.status === 'failed' ? input.status : undefined,
        since: typeof input.since === 'string' ? input.since : undefined,
        until: typeof input.until === 'string' ? input.until : undefined,
        limit,
        cursor: typeof input.cursor === 'string' ? input.cursor : undefined
      });
      return { kind: 'notification', ...page };
    }

    case 'sub_config_get': {
      const config = await getConfig(env);
      return buildSafeConfig(config);
    }

    case 'sub_backup_export': {
      // 强制 includeSecrets=0，绝不经由 MCP 泄露任何密钥
      const req = new Request(`${origin}/api/backup?includeSecrets=0`, { method: 'GET' });
      const res = await handleExportBackup(req, env);
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body?.message || '导出备份失败');
      }
      return body;
    }

    default:
      throw new Error(`未知工具: ${name}`);
  }
}

/**
 * 处理单条 JSON-RPC 2.0 消息；通知类消息返回 null（无需响应体）
 * @param {any} msg
 * @param {any} env
 * @param {string} origin
 * @returns {Promise<any | null>}
 */
async function handleRpcMessage(msg, env, origin) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return rpcError(null, -32600, 'Invalid Request');
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const id = hasId ? msg.id : null;

  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return hasId ? rpcError(id, -32600, 'Invalid JSON-RPC 2.0 Request') : null;
  }

  const method = msg.method;
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

  // 客户端通知（无 id）
  if (!hasId) {
    return null;
  }

  if (method === 'initialize') {
    const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
      ? requested
      : DEFAULT_PROTOCOL_VERSION;
    return rpcResult(id, {
      protocolVersion,
      capabilities: {
        tools: {}
      },
      serverInfo: {
        name: 'substracker',
        version: VERSION
      }
    });
  }

  if (method === 'ping') {
    return rpcResult(id, {});
  }

  if (method === 'tools/list') {
    return rpcResult(id, { tools: MCP_TOOLS });
  }

  if (method === 'tools/call') {
    const toolName = typeof params.name === 'string' ? params.name.trim() : '';
    if (!toolName) {
      return rpcError(id, -32602, 'Missing tool name');
    }
    const exists = MCP_TOOLS.some((t) => t.name === toolName);
    if (!exists) {
      return rpcError(id, -32602, `Unknown tool: ${toolName}`);
    }
    try {
      const data = await executeTool(toolName, params.arguments || {}, env, origin);
      return rpcResult(id, {
        content: [
          {
            type: 'text',
            text: JSON.stringify(data, null, 2)
          }
        ]
      });
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      return rpcResult(id, {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({ success: false, error: message }, null, 2)
          }
        ]
      });
    }
  }

  return rpcError(id, -32601, `Method not found: ${method}`);
}

/**
 * Hono / Workers 入口：处理 /mcp 请求
 * @param {Request} request
 * @param {any} env
 * @returns {Promise<Response>}
 */
export async function handleMcpRequest(request, env) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const authErr = await authenticateMcpRequest(request, env);
  if (authErr) return authErr;

  if (request.method === 'DELETE') {
    return jsonResponse({ ok: true }, 200);
  }

  if (request.method === 'GET') {
    return new Response(
      JSON.stringify(rpcError(null, -32000, 'Method Not Allowed: use POST for Streamable HTTP MCP')),
      {
        status: 405,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          Allow: 'POST, DELETE, OPTIONS',
          ...CORS_HEADERS
        }
      }
    );
  }

  if (request.method !== 'POST') {
    return jsonResponse(rpcError(null, -32000, 'Method Not Allowed'), 405, {
      Allow: 'POST, DELETE, OPTIONS'
    });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(rpcError(null, -32700, 'Parse error: invalid JSON'), 400);
  }

  const origin = new URL(request.url).origin;

  if (Array.isArray(body)) {
    if (body.length === 0) {
      return jsonResponse(rpcError(null, -32600, 'Invalid Request: empty batch'), 400);
    }
    const responses = (
      await Promise.all(body.map((msg) => handleRpcMessage(msg, env, origin)))
    ).filter((r) => r !== null);
    if (responses.length === 0) {
      return new Response(null, { status: 202, headers: CORS_HEADERS });
    }
    return jsonResponse(responses, 200);
  }

  const response = await handleRpcMessage(body, env, origin);
  if (response === null) {
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }
  return jsonResponse(response, 200);
}

export { MCP_TOOLS };
