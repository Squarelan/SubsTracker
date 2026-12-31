// 注：本文件暂不启用 // @ts-check，因 lunar 库返回类型分支较多，类型清理推迟到后续 Task。
/**
 * 定时任务调度器
 *
 * ── 修复的核心问题（#91 / #52 / #166 根因）─────────────────
 * 旧调度器把"当前 UTC 时刻的小时"当作"用户本地小时"来对比 NOTIFICATION_HOURS，
 * 配合"通知时段语义不一致"的文档表述，造成大量"不响 / 错时响"。
 *
 * 修复：
 * 1. 统一时区基准：通过 getNowInTimezone(config.TIMEZONE) 取用户 TZ 下的 hourString
 *    与 NOTIFICATION_HOURS（按用户 TZ 解释）比对，语义清晰。
 * 2. 多提醒规则：从 reminders.repo 加载每个订阅的规则数组，逐条调
 *    reminder-engine.shouldFire 判断（不再单点 reminderUnit/reminderValue）。
 * 3. 持久化交付：用 (subId × ruleId × expiry cycle × trigger) 标识 occurrence，
 *    SQLite 协调器原子保存聚合快照、成员、租约和渠道回执；只重试失败渠道。
 * 4. 结构化日志：每次执行写一条 sched_log；聚合成员的渠道结果写 notify_log。
 *
 * 数据流：
 *   Cron tick →
 *     ensureMigrations →
 *     load config + subs + rules →
 *     check window →
 *     for each (sub, rule):
 *       - daysDiff/hoursDiff 用 getDaysBetween（按用户 TZ）算
 *       - 自动续订（针对 sub 整体，仅算一次）
 *       - shouldFire? → 原子 enqueue 聚合 occurrence
 *     pending jobs → 验证仍有效 → claim → dispatch 待处理渠道 → 持久化 receipt
 *     → sched_log（部分成功状态为 partial）
 *
 */

import { getConfig } from '../data/config.js';
import { trimPaymentHistory } from '../data/subscriptions.js';
import * as subRepo from '../data/subscriptions.repo.js';
import * as remindersRepo from '../data/reminders.repo.js';
import * as schedulerLogsRepo from '../data/scheduler-logs.repo.js';
import { createDeliveryJobsRepository, buildOccurrenceId, ruleFingerprint } from '../data/delivery-jobs.repo.js';
import {
  isModesAutomationEnabled,
  isModesPurgeEnabled,
  getDueLifecycleCandidates,
  transitionLifecycleRecord,
  listPendingLifecycleOutbox,
  ackLifecycleOutbox
} from '../data/lifecycle.repo.js';
import { commitDeleteIcon } from '../data/subscription-icons.repo.js';
import {
  MS_PER_HOUR,
  getNowInTimezone,
  getDaysBetween,
  getTimezoneDateParts,
  getTimezoneMidnightTimestamp,
  addCalendarPeriodInTimezone,
  getTimestampForTimezoneParts
} from '../core/time.js';
import { formatNotificationContent } from './notify/reminder.js';
import { dispatch, ALL_CHANNELS } from './notify/dispatch.js';
import { shouldFire } from './notify/reminder-engine.js';
import { lunarCalendar, lunarBiz } from '../core/lunar.js';

const DEDUPE_TTL_SEC = 60 * 60 * 48; // 48h
const LAST_FIRE_TTL_SEC = 60 * 60 * 24 * 60; // 60 天
const VALID_PERIOD_UNITS = new Set(['day', 'month', 'year']);

// Capture only the fields consumed by the existing notification formatter,
// not credentials/configuration or unrelated payment history.
function notificationSnapshot(sub, rule, daysDiff, hoursDiff) {
  const fields = ['id', 'name', 'expiryDate', 'customType', 'category', 'periodValue',
    'periodUnit', 'amount', 'currency', 'useLunar', 'autoRenew', 'notes'];
  return {
    ...Object.fromEntries(fields.map((field) => [field, sub[field]])),
    daysRemaining: daysDiff,
    hoursRemaining: Math.round(hoursDiff),
    matchedReminderRule: rule
  };
}

/**
 * 仅供旧 KV 观测字段使用：日规则按本地日期、小时规则按本地小时。
 * 真正的交付去重由带 expiry cycle 的持久化 occurrence membership 负责。
 * @param {import('../data/reminders.repo.js').ReminderRule} rule
 * @param {{ year: number, month: number, day: number, hourString: string }} nowParts
 */
function buildDedupeBucket(rule, nowParts) {
  const ymd = `${nowParts.year}${String(nowParts.month).padStart(2, '0')}${String(nowParts.day).padStart(2, '0')}`;
  const isDayRule =
    rule.type === 'on_expiry' ||
    (rule.type === 'before_expiry' && rule.unit !== 'hours');
  return isDayRule ? ymd : `${ymd}${nowParts.hourString}`;
}

/**
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {string} subId
 * @param {string} ruleId
 * @param {string} iso
 */
async function writeLastFireAt(env, subId, ruleId, iso) {
  await env.SUBSCRIPTIONS_KV.put(`notify_lastfire:${subId}:${ruleId}`, iso, {
    expirationTtl: LAST_FIRE_TTL_SEC
  });
}

/**
 * 独立于通知窗口与渠道配置处理 once 自动归档/入站与 168h 到期清理。
 * 严格遵循 MODES_AUTOMATION_ENABLED / MODES_PURGE_ENABLED 开关。
 */
export async function processLifecycleExpirations(env, opts = {}) {
  const summary = { archived: 0, trashed: 0, purged: 0, skipped: 0, outboxRetried: 0, errors: 0 };
  if (!env?.SUBSCRIPTION_LIFECYCLE || !isModesAutomationEnabled(env)) {
    return summary;
  }
  const config = opts.config || (await getConfig(env));
  if (config?.MODES_AUTOMATION_PAUSED === true) {
    return summary;
  }
  const timezone = opts.timezone || config?.TIMEZONE || 'Asia/Shanghai';
  const nowIso = opts.now instanceof Date ? opts.now.toISOString() : (typeof opts.now === 'string' ? opts.now : new Date().toISOString());
  const batchSize = Math.max(1, Math.min(100, Number(opts.batchSize) || 100));

  const due = await getDueLifecycleCandidates(env, { timezone, now: nowIso, limit: batchSize });
  if (!due.ok) {
    summary.errors++;
    return summary;
  }

  for (const cand of due.expiryCandidates || []) {
    const tr = await transitionLifecycleRecord(env, {
      id: cand.id,
      taskRevision: cand.revision,
      timezone,
      now: nowIso
    });
    if (!tr.ok) {
      summary.errors++;
    } else if (tr.transition === 'archive') {
      summary.archived++;
    } else if (tr.transition === 'trash') {
      summary.trashed++;
    } else {
      summary.skipped++;
    }
  }

  if (isModesPurgeEnabled(env)) {
    for (const cand of due.purgeCandidates || []) {
      const tr = await transitionLifecycleRecord(env, {
        id: cand.id,
        taskRevision: cand.revision,
        timezone,
        now: nowIso
      });
      if (!tr.ok) {
        summary.errors++;
      } else if (tr.transition === 'purge') {
        summary.purged++;
      } else {
        summary.skipped++;
      }
    }
  }

  // 处理 outbox 外部副作用重试（冻结/清理提醒规则、图标墓碑与 KV 影子）
  const outbox = await listPendingLifecycleOutbox(env);
  if (outbox.ok && Array.isArray(outbox.items)) {
    for (const item of outbox.items) {
      summary.outboxRetried++;
      try {
        if (item.kind === 'freeze_reminders' || item.kind === 'purge_reminders') {
          await remindersRepo.clearForSubscription(env, item.sub_id);
        } else if (item.kind === 'purge_icon') {
          await commitDeleteIcon(env, item.sub_id, `lifecycle-purge-${item.revision}`);
        } else if (item.kind === 'purge_kv') {
          await subRepo.deleteById(env, item.sub_id);
        }
        await ackLifecycleOutbox(env, {
          subId: item.sub_id,
          revision: item.revision,
          kind: item.kind,
          ok: true,
          now: nowIso
        });
      } catch (err) {
        summary.errors++;
        await ackLifecycleOutbox(env, {
          subId: item.sub_id,
          revision: item.revision,
          kind: item.kind,
          ok: false,
          error: err?.message || String(err),
          now: nowIso
        });
      }
    }
  }

  return summary;
}

/**
 * 入口：被 Cron 触发的 scheduled() 调用。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {{ isMinuteTick?: boolean, now?: Date | string }} [opts]
 * @returns {Promise<import('../data/scheduler-logs.repo.js').SchedulerLogEntry|null>}
 */
export async function checkExpiringSubscriptions(env, opts = {}) {
  const isMinuteTick = !!(opts && opts.isMinuteTick);
  const startedAtIso = new Date().toISOString();
  try {
    const deliveryJobs = createDeliveryJobsRepository(env);
    const config = await getConfig(env);
    const timezone = config.TIMEZONE || 'UTC';
    const now = opts.now
      ? {
          ...getNowInTimezone(timezone),
          utc: opts.now instanceof Date ? opts.now : new Date(opts.now)
        }
      : getNowInTimezone(timezone);

    // 生命周期处理独立于通知窗口、渠道配置与提醒开关执行
    try {
      await processLifecycleExpirations(env, { config, timezone, now: now.utc });
    } catch (err) {
      console.error('[定时任务] 生命周期自动处理失败:', err);
    }
    const nowMinuteStr = String(now.parts.minute).padStart(2, '0');
    const nowHm = `${now.hourString}:${nowMinuteStr}`;
    const isTopOfHour = now.parts.minute === 0;
    const displaySlot = isTopOfHour ? now.hourString : nowHm;

    const normalizedHours = Array.isArray(config.NOTIFICATION_HOURS)
      ? config.NOTIFICATION_HOURS
          .map((h) => String(h).trim().replace(/：/g, ':'))
          .filter((h) => h.length > 0)
          .map((h) => {
            const up = h.toUpperCase();
            if (up === '*' || up === 'ALL') return '*';
            const hm = h.match(/^(\d{1,2}):(\d{1,2})$/);
            if (hm) {
              const hh = String(Math.max(0, Math.min(23, Number(hm[1])))).padStart(2, '0');
              const mm = String(Math.max(0, Math.min(59, Number(hm[2])))).padStart(2, '0');
              return `${hh}:${mm}`;
            }
            // 仅对纯数字做两位补齐；'*' 之类通配符保持原样
            return /^\d+$/.test(h) ? h.padStart(2, '0') : up;
          })
      : [];
    const hasExplicitHours =
      normalizedHours.length > 0 &&
      !normalizedHours.includes('*') &&
      !normalizedHours.includes('ALL');

    let matchedSlot = null;
    if (!hasExplicitHours) {
      // 未限制时段：分钟级 Cron 下仅整点(:00)触发，防止每分钟写 KV 耗尽免费配额
      matchedSlot = (!isMinuteTick || isTopOfHour) ? now.hourString : null;
    } else {
      for (const slot of normalizedHours) {
        if (slot.includes(':')) {
          if (slot === nowHm) {
            matchedSlot = slot;
            break;
          }
        } else if (slot === now.hourString && (!isMinuteTick || isTopOfHour)) {
          matchedSlot = slot;
          break;
        }
      }
    }
    const inWindow = matchedSlot !== null;

    // 分钟级 Cron 闲置分钟快速退出：既非发送时刻、又非整点、又无待重试任务 → 零 KV 读写
    if (isMinuteTick && !inWindow && !isTopOfHour) {
      const earlyPending = await deliveryJobs.pending(now.utc.getTime());
      if (earlyPending.length === 0) {
        return {
          key: '',
          startedAt: startedAtIso,
          finishedAt: new Date().toISOString(),
          timezone,
          currentHour: nowHm,
          configuredHours: normalizedHours,
          inWindow: false,
          checkedCount: 0,
          matchedCount: 0,
          dedupedCount: 0,
          sentCount: 0,
          autoRenewedCount: 0,
          status: 'skipped',
          reason: `闲置分钟快速跳过 (${nowHm})`
        };
      }
    }

    // 直接从 repo 读取纯订阅数据，避免多做一轮 N 次规则读取以及把派生字段写回 sub:{id}
    const subscriptions = await subRepo.listAll(env);
    let activeCount = 0;
    let matchedCount = 0;
    let dedupedCount = 0;
    let sentCount = 0;
    let autoRenewedCount = 0;

    /** @type {Array<{ sub: any, daysDiff: number, hoursDiff: number }>} */
    const activeEvaluated = [];
    /** @type {Array<any>} */
    const updatedSubsToSave = [];

    for (const subscription of subscriptions) {
      if (!subscription || !subscription.isActive) continue;
      if (subscription.lifecycleState && subscription.lifecycleState !== 'normal') continue;
      const mode = subscription.subscriptionMode || 'cycle';
      // 永久模式无到期日，不参与到期解析、自动续订与到期提醒；未知模式跳过调度
      if (mode === 'lifetime') continue;
      if (mode !== 'cycle' && mode !== 'reset' && mode !== 'once') continue;
      activeCount++;

      let expiryDate = new Date(subscription.expiryDate);
      if (Number.isNaN(expiryDate.getTime())) continue;

      let daysDiff = getDaysBetween(now.utc, expiryDate, timezone);
      let hoursDiff = (expiryDate.getTime() - now.utc.getTime()) / MS_PER_HOUR;

      // 已过期一次性订阅：skipAutoRenew，禁止进自动续订分支
      if (mode === 'once' && daysDiff <= 0) {
        if (daysDiff < 0) continue;
      }

      // 自动续订：仅 cycle/reset 且已过期 + autoRenew=true 推进到期日并写支付记录
      if ((mode === 'cycle' || mode === 'reset') && subscription.autoRenew && daysDiff < 0) {
        const renewed = autoRenew(subscription, now.utc, timezone, config);
        if (renewed) {
          updatedSubsToSave.push(renewed.next);
          autoRenewedCount++;
          expiryDate = new Date(renewed.next.expiryDate);
          daysDiff = getDaysBetween(now.utc, expiryDate, timezone);
          hoursDiff = (expiryDate.getTime() - now.utc.getTime()) / MS_PER_HOUR;
          subscription.expiryDate = renewed.next.expiryDate;
          subscription.startDate = renewed.next.startDate;
          subscription.lastPaymentDate = renewed.next.lastPaymentDate;
          subscription.paymentHistory = renewed.next.paymentHistory;
        }
      }

      activeEvaluated.push({ sub: subscription, daysDiff, hoursDiff });
    }

    // 持久化自动续订结果
    if (updatedSubsToSave.length > 0) {
      await subRepo.saveMany(env, updatedSubsToSave);
      console.log(`[定时任务] 已自动续订 ${updatedSubsToSave.length} 个订阅`);
    }

    const nowMs = now.utc.getTime();
    const enabledChannels = Array.isArray(config.ENABLED_NOTIFIERS)
      ? [...new Set(config.ENABLED_NOTIFIERS)].filter((name) => Object.hasOwn(ALL_CHANNELS, name))
      : [];
    const subscriptionsById = new Map(activeEvaluated.map(({ sub }) => [sub.id, sub]));
    const rulesCache = new Map();
    const loadRules = (sub) => {
      if (!rulesCache.has(sub.id)) {
        rulesCache.set(sub.id, (async () => {
          const rawRules = await remindersRepo.listForSubscriptionRaw(env, sub.id);
          if (rawRules !== null) return rawRules;
          const legacy = remindersRepo.legacyFieldToRule(sub);
          legacy.id = `legacy:${sub.id}`;
          return [legacy];
        })());
      }
      return rulesCache.get(sub.id);
    };
    const occurrenceStopReason = async (occurrence) => {
      const sub = subscriptionsById.get(occurrence.subId);
      if (!sub) return 'subscription_disabled_or_removed';
      if (new Date(sub.expiryDate).toISOString() !== occurrence.expiryCycle) return 'expiry_cycle_changed';
      const rule = (await loadRules(sub)).find((item) => item.id === occurrence.ruleId);
      if (!rule || rule.isEnabled === false) return 'rule_disabled_or_removed';
      if (rule.type === 'after_expiry' && rule.repeatUntil === 'acknowledged' && rule.acknowledgedAt) {
        return 'rule_acknowledged';
      }
      if (ruleFingerprint(rule) !== occurrence.ruleFingerprint) return 'rule_changed';
      return null;
    };
    const evaluateMembership = async (job) => {
      const active = [];
      const droppedReasons = {};
      for (const occurrence of job.occurrences) {
        const reason = await occurrenceStopReason(occurrence);
        if (reason) droppedReasons[occurrence.id] = reason;
        else active.push(occurrence);
      }
      return { active, droppedReasons };
    };

    // 重试不依赖 shouldFire 的原始精确小时/日期。先加载持久化任务，
    // 即使当前不在发送时段，也要停止已续订、禁用、删除或确认的旧快照。
    const pending = await deliveryJobs.pending(nowMs);
    const validPending = [];
    const jobSummaries = [];
    for (const job of pending) {
      const membership = await evaluateMembership(job);
      const reason = membership.active.length === 0
        ? Object.values(membership.droppedReasons)[0] || 'stale_occurrence'
        : job.pendingChannels.length > 0 && !job.pendingChannels.some((channel) => enabledChannels.includes(channel))
          ? 'channels_disabled' : null;
      if (reason) {
        const cancelled = await deliveryJobs.cancel(job.id, reason, nowMs);
        jobSummaries.push({ id: job.id, status: cancelled.status, reason });
      } else {
        validPending.push(job);
      }
    }
    const sendResult = { attempted: 0, successCount: 0, failedCount: 0 };
    if (!inWindow && validPending.length === 0) {
      return await schedulerLogsRepo.writeLog(env, {
        startedAt: startedAtIso,
        finishedAt: new Date().toISOString(),
        timezone,
        currentHour: displaySlot,
        configuredHours: normalizedHours,
        inWindow: false,
        checkedCount: activeCount,
        matchedCount: 0,
        dedupedCount: 0,
        sentCount: 0,
        sendResult,
        autoRenewedCount,
        status: 'skipped',
        reason: `当前${timezone} ${nowHm} 不在允许发送的时间 [${normalizedHours.join(',') || '未限制=每小时整点'}] 内（正常跳过，不会发通知）`,
        extra: { jobs: jobSummaries }
      });
    }

    const jobsToAttempt = [...validPending];
    if (inWindow) {
      // 显式 [] 保持静音，只有缺失的规则 key 才回退 legacy。
      const rulesList = await Promise.all(activeEvaluated.map(({ sub }) => loadRules(sub)));
      const candidates = [];
      for (let i = 0; i < activeEvaluated.length; i++) {
        const { sub: subscription, daysDiff, hoursDiff } = activeEvaluated[i];
        const expiryCycle = new Date(subscription.expiryDate).toISOString();
        const matchedNonAfter = [];
        const matchedAfter = [];
        for (const rule of rulesList[i]) {
          if (rule.type === 'after_expiry' && rule.repeatUntil === 'acknowledged' && rule.acknowledgedAt) continue;
          // 由持久化 occurrence 历史控制 after_expiry 的触发间隔，
          // 不依赖可能过时的 KV lastFire，也不会为每小时的失败另建任务。
          const lastFireAtIso = rule.type === 'after_expiry' && daysDiff < 0
            ? (await deliveryJobs.lastFire(subscription.id, rule.id, expiryCycle)) || undefined
            : undefined;
          if (!shouldFire(rule, { daysDiff, hoursDiff, nowIso: now.utc.toISOString(), lastFireAtIso }).fire) continue;
          if (rule.type === 'after_expiry') matchedAfter.push(rule);
          else matchedNonAfter.push(rule);
        }
        // 多条区间规则同时命中同一订阅（如预设 7/3/1/当天）时，只取最紧的一条，避免同条通知重复列出。
        const selectedRules = [...matchedAfter];
        if (matchedNonAfter.length > 0) {
          matchedNonAfter.sort((a, b) => {
            const rank = (r) => r.type === 'on_expiry' ? 0 : (Number(r.value) || 0) * (r.unit === 'hours' ? 1 : 24);
            return rank(a) - rank(b);
          });
          selectedRules.push(matchedNonAfter[0]);
        }
        for (const rule of selectedRules) {
          matchedCount++;
          const hasPendingSameRule = validPending.some((job) => job.occurrences.some((item) =>
            item.subId === subscription.id && item.ruleId === rule.id && item.expiryCycle === expiryCycle
          ));
          if (hasPendingSameRule) {
            dedupedCount++;
            continue;
          }
          candidates.push({ sub: subscription, rule, daysDiff, hoursDiff, expiryCycle });
        }
      }

      const shouldRepeatInWindow = (rule) => {
        if (!hasExplicitHours || !rule) return false;
        if (rule.type === 'after_expiry') return false;
        if (rule.type === 'before_expiry' && rule.unit === 'hours') return false;
        if (rule.repeatInWindow === 'every_hour') return true;
        if (rule.repeatInWindow === 'once') return false;
        return config.NOTIFY_EVERY_ALLOWED_HOUR === true;
      };
      const nowParts = { ...now.parts, hourString: now.hourString };
      const localYmd = `${nowParts.year}${String(nowParts.month).padStart(2, '0')}${String(nowParts.day).padStart(2, '0')}`;
      const checked = await Promise.all(candidates.map(async (candidate) => {
        const fingerprint = ruleFingerprint(candidate.rule);
        const repeatEveryWindowHour = shouldRepeatInWindow(candidate.rule);
        const trigger = candidate.rule.type === 'after_expiry'
          ? `${fingerprint}:${Math.floor(nowMs / MS_PER_HOUR)}`
          : repeatEveryWindowHour
            ? `${fingerprint}:${localYmd}:${matchedSlot || nowHm}`
            : (candidate.rule.type === 'before_expiry' && candidate.rule.unit !== 'hours' && candidate.rule.value > 0 && candidate.rule.matchMode !== 'exact')
              ? `${fingerprint}:${localYmd}`
              : fingerprint;
        const occurrence = {
          subId: candidate.sub.id,
          subName: candidate.sub.name,
          ruleId: candidate.rule.id,
          expiryCycle: candidate.expiryCycle,
          trigger,
          ruleFingerprint: fingerprint,
          ruleType: candidate.rule.type,
          ruleValue: candidate.rule.value,
          daysDiff: candidate.daysDiff,
          snapshot: notificationSnapshot(candidate.sub, candidate.rule, candidate.daysDiff, candidate.hoursDiff),
          dedupeKey: `notify_dedupe:${candidate.sub.id}:${candidate.rule.id}:${buildDedupeBucket(candidate.rule, nowParts)}`
        };
        occurrence.id = await buildOccurrenceId(occurrence);
        return { ...candidate, occurrence };
      }));
      const owners = await deliveryJobs.lookup(checked.map((item) => item.occurrence.id));
      let ready = checked.filter((item) => {
        if (owners[item.occurrence.id]) { dedupedCount++; return false; }
        return true;
      });
      ready.sort((a, b) => a.daysDiff - b.daysDiff);

      // 原子 enqueue 可能与另一次 Cron 的聚合成员相交。只对未被占用的
      // 剩余成员重新格式化，避免旧成功成员被夹带到另一条聚合通知中。
      // 每次冲突都移除至少一个成员，因此循环有界。
      while (ready.length && enabledChannels.length) {
        const primary = ready[0];
        const enrichedSubs = ready.map((candidate) => candidate.occurrence.snapshot);
        const queued = await deliveryJobs.enqueue({
          id: crypto.randomUUID(),
          payload: { title: '订阅到期/续费提醒', content: formatNotificationContent(enrichedSubs, config) },
          metadata: {
            tags: enrichedSubs.map((sub) => sub.name),
            daysRemaining: primary.daysDiff,
            ruleType: primary.rule.type,
            ruleValue: primary.rule.value
          },
          renderConfig: { TIMEZONE: timezone, SHOW_LUNAR: config.SHOW_LUNAR === true },
          occurrences: ready.map((item) => item.occurrence),
          channels: enabledChannels
        }, nowMs);
        if (queued.created) {
          jobsToAttempt.push(queued.job);
          break;
        }
        const conflicts = new Set(queued.conflicts);
        const remaining = ready.filter((item) => !conflicts.has(item.occurrence.id));
        if (remaining.length === ready.length) throw new Error('DELIVERY_COORDINATOR returned an invalid enqueue conflict');
        dedupedCount += ready.length - remaining.length;
        ready = remaining;
      }
    }

    const channelResults = {};
    const attemptedOccurrences = [];
    let hasPartialDelivery = false;
    for (const job of jobsToAttempt) {
      let leased = await deliveryJobs.claim(job.id, Date.now(), enabledChannels);
      if (!leased) continue;
      const membership = await evaluateMembership(leased);
      if (membership.active.length === 0) {
        const cancelled = await deliveryJobs.cancel(leased.id, 'stale_occurrence', Date.now());
        jobSummaries.push({ id: cancelled.id, status: cancelled.status, reason: cancelled.reason });
        continue;
      }
      if (membership.active.length < leased.occurrences.length) {
        const renderConfig = leased.renderConfig || config;
        const snapshots = await Promise.all(membership.active.map(async (occurrence) => {
          if (occurrence.snapshot) return occurrence.snapshot;
          // Old jobs without snapshots can still recover valid siblings using
          // their original trigger time/diffs and the validated current rule.
          const sub = subscriptionsById.get(occurrence.subId);
          const rule = (await loadRules(sub)).find((item) => item.id === occurrence.ruleId);
          const originalTime = new Date(leased.createdAt);
          return notificationSnapshot(sub, rule,
            occurrence.daysDiff ?? getDaysBetween(originalTime, new Date(sub.expiryDate), renderConfig.TIMEZONE),
            (new Date(sub.expiryDate).getTime() - leased.createdAt) / MS_PER_HOUR);
        }));
        const primary = membership.active[0];
        const rebased = await deliveryJobs.rebase(leased.id, leased.leaseToken, {
          activeOccurrenceIds: membership.active.map((occurrence) => occurrence.id),
          droppedReasons: membership.droppedReasons,
          payload: { title: leased.payload.title, content: formatNotificationContent(snapshots, renderConfig) },
          metadata: {
            ...leased.metadata,
            tags: snapshots.map((snapshot) => snapshot.name),
            daysRemaining: primary.daysDiff,
            ruleType: primary.ruleType,
            ruleValue: primary.ruleValue
          }
        }, Date.now());
        if (!rebased.accepted) throw new Error('Delivery lease lost before aggregate rebase');
        leased = rebased.job;
      }
      const primary = leased.occurrences[0];
      const result = await dispatch(leased.payload, config, {
        env,
        subId: primary.subId,
        ruleId: primary.ruleId,
        occurrences: leased.occurrences,
        channels: leased.pendingChannels,
        metadata: leased.metadata,
        logPrefix: '[定时任务]',
        onResult: async (channelResult) => {
          const receipt = await deliveryJobs.receipt(leased.id, leased.leaseToken, channelResult, Date.now());
          if (!receipt.accepted) throw new Error('Delivery lease lost before channel receipt');
        }
      });
      sendResult.attempted += result.attempted;
      sendResult.successCount += result.successCount;
      sendResult.failedCount += result.failedCount;
      Object.assign(channelResults, result.channelResults);
      attemptedOccurrences.push(...leased.occurrences);
      const finished = await deliveryJobs.finish(leased.id, leased.leaseToken, Date.now());
      if (!finished.accepted) throw new Error('Delivery lease lost before completion');
      const saved = finished.job;
      hasPartialDelivery ||= saved.pendingChannels.length > 0 &&
        Object.values(saved.receipts).some((receipt) => receipt.status === 'success');
      jobSummaries.push({
        id: saved.id, status: saved.status, attempts: saved.attempts,
        pendingChannels: saved.pendingChannels, nextAttemptAt: saved.nextAttemptAt,
        expiresAt: saved.expiresAt, reason: saved.reason
      });
      // Legacy observability keys remain compatible, but are not production
      // locks/deduplication authority. Receipts were durably committed first.
      if (saved.status === 'completed') {
        await Promise.all(saved.occurrences.map(async (occurrence) => {
          if (occurrence.dedupeKey) {
            await env.SUBSCRIPTIONS_KV.put(occurrence.dedupeKey, '1', { expirationTtl: DEDUPE_TTL_SEC });
          }
          if (occurrence.ruleType === 'after_expiry') {
            await writeLastFireAt(env, occurrence.subId, occurrence.ruleId, new Date(saved.createdAt).toISOString());
          }
        })).catch((error) => console.warn('[定时任务] 写兼容去重状态失败:', error));
      }
    }
    sentCount = sendResult.successCount;
    const status = sendResult.failedCount > 0
      ? (sentCount > 0 || hasPartialDelivery ? 'partial' : 'error')
      : sendResult.attempted > 0 ? 'ok'
      : matchedCount > 0 || validPending.length > 0 ? 'skipped' : 'ok';
    return await schedulerLogsRepo.writeLog(env, {
      startedAt: startedAtIso,
      finishedAt: new Date().toISOString(),
      timezone,
      currentHour: displaySlot,
      configuredHours: normalizedHours,
      inWindow,
      checkedCount: activeCount,
      matchedCount,
      dedupedCount,
      sentCount,
      sendResult,
      autoRenewedCount,
      status,
      reason: sendResult.attempted > 0
        ? `发送到 ${sendResult.attempted} 个渠道，成功 ${sendResult.successCount} / 失败 ${sendResult.failedCount}`
        : enabledChannels.length === 0 ? '未启用任何通知渠道'
        : matchedCount > 0 || validPending.length > 0 ? '已持久化的提醒正在去重、租约或退避窗口内'
        : '本次未命中任何提醒规则',
      extra: { candidates: attemptedOccurrences, channelResults, jobs: jobSummaries }
    });
  } catch (error) {
    console.error('[定时任务] 执行失败:', error);
    try {
      return await schedulerLogsRepo.writeLog(env, {
        startedAt: startedAtIso,
        finishedAt: new Date().toISOString(),
        timezone: 'UTC',
        currentHour: '00',
        configuredHours: [],
        inWindow: false,
        checkedCount: 0,
        matchedCount: 0,
        dedupedCount: 0,
        sentCount: 0,
        sendResult: { attempted: 0, successCount: 0, failedCount: 0 },
        autoRenewedCount: 0,
        status: 'error',
        reason: '执行异常: ' + (error && error.message ? error.message : String(error))
      });
    } catch (logErr) {
      console.error('[定时任务] 写入错误日志失败:', logErr);
      return null;
    }
  }
}

/**
 * 自动续订：把已过期的订阅按周期推进，生成 auto 类型支付记录。
 *
 * 按"cycle / reset 模式 + 公历 / 农历分支。
 *
 * @param {any} sub
 * @param {Date} now UTC 时刻
 * @param {string} timezone
 * @param {any} config
 * @returns {{ next: any } | null}
 */
function autoRenew(sub, now, timezone, config) {
  const periodValue = Number(sub.periodValue);
  const periodUnit = sub.periodUnit || 'month';
  if (!Number.isFinite(periodValue) || periodValue <= 0 || !VALID_PERIOD_UNITS.has(periodUnit)) {
    return null;
  }

  const mode = sub.subscriptionMode || 'cycle';
  const tz = timezone || 'UTC';
  let expiryDate = new Date(sub.expiryDate);
  if (Number.isNaN(expiryDate.getTime())) return null;

  let periodsAdded = 0;
  const nowMidnight = getTimezoneMidnightTimestamp(now, tz);

  /**
   * @param {number} y
   * @param {number} m
   * @param {number} d
   */
  function atTimezoneMidnight(y, m, d) {
    const ts = getTimestampForTimezoneParts(
      { year: y, month: m, day: d, hour: 0, minute: 0, second: 0 },
      tz
    );
    return new Date(ts);
  }

  if (sub.useLunar) {
    if (mode === 'reset') {
      const p = getTimezoneDateParts(now, tz);
      const baseLunar = lunarCalendar.solar2lunar(p.year, p.month, p.day);
      if (!baseLunar) return null;
      const nextLunar = lunarBiz.addLunarPeriod(baseLunar, periodValue, periodUnit);
      const solar = nextLunar ? lunarBiz.lunar2solar(nextLunar) : null;
      if (!solar) return null;
      expiryDate = atTimezoneMidnight(solar.year, solar.month, solar.day);
      if (Number.isNaN(expiryDate.getTime())) return null;
      periodsAdded = 1;
    } else {
      const parts = getTimezoneDateParts(expiryDate, tz);
      let lunar = lunarCalendar.solar2lunar(parts.year, parts.month, parts.day);
      while (getTimezoneMidnightTimestamp(expiryDate, tz) <= nowMidnight) {
        if (!lunar) break;
        const prevMid = getTimezoneMidnightTimestamp(expiryDate, tz);
        lunar = lunarBiz.addLunarPeriod(lunar, periodValue, periodUnit);
        const solar = lunar ? lunarBiz.lunar2solar(lunar) : null;
        if (!solar) break;
        const nextDate = atTimezoneMidnight(solar.year, solar.month, solar.day);
        const nextMid = getTimezoneMidnightTimestamp(nextDate, tz);
        if (Number.isNaN(nextMid) || nextMid <= prevMid) break;
        expiryDate = nextDate;
        periodsAdded++;
        if (periodsAdded >= 60) break;
      }
    }
  } else {
    if (mode === 'reset') {
      const p = getTimezoneDateParts(now, tz);
      const resetBase = atTimezoneMidnight(p.year, p.month, p.day);
      const nextDate = addCalendarPeriodInTimezone(resetBase, periodValue, periodUnit, tz, {
        endOfMonth: !!sub.endOfMonth
      });
      if (Number.isNaN(nextDate.getTime())) return null;
      expiryDate = nextDate;
      periodsAdded = 1;
    } else {
      while (getTimezoneMidnightTimestamp(expiryDate, tz) <= nowMidnight) {
        const prevMid = getTimezoneMidnightTimestamp(expiryDate, tz);
        const nextDate = addCalendarPeriodInTimezone(expiryDate, periodValue, periodUnit, tz, {
          endOfMonth: !!sub.endOfMonth
        });
        const nextMid = getTimezoneMidnightTimestamp(nextDate, tz);
        if (Number.isNaN(nextMid) || nextMid <= prevMid) break;
        expiryDate = nextDate;
        periodsAdded++;
        if (periodsAdded >= 120) break;
      }
    }
  }

  if (periodsAdded === 0) return null;

  const newStartDate = mode === 'reset' ? new Date(now) : new Date(sub.expiryDate);
  const newExpiryDate = expiryDate;

  // 补齐多个周期时，支付金额应反映实际跨越的周期数，否则账目与实际续期不符。
  // 单周期 amount 为 null/0 时维持原值，避免对未设金额的订阅凭空产生账目。
  const rawSingleAmount = Number(sub.amount);
  const singleAmount = Number.isFinite(rawSingleAmount) && rawSingleAmount > 0 ? rawSingleAmount : 0;
  const totalAmount = singleAmount * periodsAdded;

  const paymentRecord = {
    id: crypto.randomUUID(),
    date: now.toISOString(),
    amount: totalAmount,
    currency: sub.currency || 'CNY',
    type: 'auto',
    note: `自动续订 (${mode === 'reset' ? '重置模式' : '接续模式'}${
      periodsAdded > 1 ? ', 补齐' + periodsAdded + '周期' : ''
    })`,
    periodStart: newStartDate.toISOString(),
    periodEnd: newExpiryDate.toISOString()
  };

  const paymentHistoryLimit = Number(config.PAYMENT_HISTORY_LIMIT) || 100;
  const ph = [...(sub.paymentHistory || []), paymentRecord];
  const trimmed = trimPaymentHistory(ph, paymentHistoryLimit);

  return {
    next: {
      ...sub,
      startDate: newStartDate.toISOString(),
      expiryDate: newExpiryDate.toISOString(),
      lastPaymentDate: now.toISOString(),
      paymentHistory: trimmed
    }
  };
}
