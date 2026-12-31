import {
  getAllSubscriptions,
  getSubscription,
  createSubscription,
  updateSubscription,
  deleteSubscription,
  manualRenewSubscription,
  deletePaymentRecord,
  updatePaymentRecord,
  toggleSubscriptionStatus
} from '../../data/subscriptions.js';
import { getConfig } from '../../data/config.js';
import { sendNotificationToAllChannels } from '../../services/notify/index.js';
import { formatNotificationContent } from '../../services/notify/reminder.js';
import { getNowInTimezone, getDaysBetween } from '../../core/time.js';
import { extractTagsFromSubscriptions, parseJsonObject } from '../utils.js';
import { acknowledgeRule, listForSubscriptionRaw, formatRulesSummary } from '../../data/reminders.repo.js';
import {
  attachIconStatesToSubscriptions,
  getSubscriptionIconState,
  putSubscriptionIconState,
  beginDeleteIcon,
  commitDeleteIcon,
  abortDeleteIcon
} from '../../data/subscription-icons.repo.js';

async function testSingleSubscriptionNotification(id, env) {
  try {
    const subscription = await getSubscription(id, env);
    if (!subscription) {
      return { success: false, message: '未找到该订阅' };
    }
    const config = await getConfig(env);
    const timezone = config?.TIMEZONE || 'UTC';
    const now = getNowInTimezone(timezone);
    const daysRemaining = getDaysBetween(now.utc, new Date(subscription.expiryDate), timezone);
    const rawRules = await listForSubscriptionRaw(env, id);
    const reminderRulesSummary = rawRules !== null ? formatRulesSummary(rawRules) : undefined;

    const title = `手动测试通知: ${subscription.name}`;
    const commonContent = formatNotificationContent(
      [{ ...subscription, daysRemaining, reminderRulesSummary }],
      config
    );

    const tags = extractTagsFromSubscriptions([subscription]);
    const notifyResult = await sendNotificationToAllChannels(title, commonContent, config, '[手动测试]', {
      env, subId: id, ruleId: 'manual-test',
      metadata: { tags }
    });

    const attempted = notifyResult?.attempted || 0;
    const successCount = notifyResult?.successCount || 0;
    const failedCount = notifyResult?.failedCount || 0;

    if (attempted === 0) {
      return { success: false, message: '未启用任何通知渠道，请先在系统配置中开启至少一种通知方式' };
    }

    if (successCount === 0) {
      return { success: false, message: `测试通知发送失败（已尝试 ${attempted} 个渠道）` };
    }

    if (failedCount > 0) {
      return { success: true, message: `测试通知已发送：成功 ${successCount} 个，失败 ${failedCount} 个渠道` };
    }

    return { success: true, message: `测试通知发送成功（共 ${successCount} 个渠道）` };
  } catch (error) {
    console.error('[手动测试] 发送失败:', error);
    return { success: false, message: '发送时发生错误: ' + error.message };
  }
}

async function handleSubscriptions(request, env, path) {
  const method = request.method;

  if (path === '/subscriptions') {
    if (method === 'GET') {
      const rawSubscriptions = await getAllSubscriptions(env);
      const { subscriptions } = await attachIconStatesToSubscriptions(env, rawSubscriptions);
      return new Response(JSON.stringify(subscriptions), { headers: { 'Content-Type': 'application/json' } });
    }

    if (method === 'POST') {
      let subscription;
      try {
        subscription = await request.json();
      } catch {
        return new Response(
          JSON.stringify({ success: false, message: '请求体不是合法 JSON' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }
      const result = await createSubscription(subscription, env);
      // 创建成功后写入提醒规则，并同步 legacy 提醒字段（列表展示依赖）
      if (result.success && result.subscription) {
        try {
          const remindersRepo = await import('../../data/reminders.repo.js');
          const { syncLegacyReminderFields } = await import('../../data/subscriptions.js');
          const incoming = Array.isArray(subscription.reminderRules)
            ? subscription.reminderRules
            : null;
          const rules = incoming !== null
            ? incoming.map(remindersRepo.normalizeRule)
            : remindersRepo.defaultPresetRules();
          await remindersRepo.replaceForSubscription(env, result.subscription.id, rules);
          await syncLegacyReminderFields(env, result.subscription.id, rules);
        } catch (err) {
          console.error('[subscriptions] 写入提醒规则失败（订阅本身已创建）:', err);
        }
      }
      return new Response(JSON.stringify(result), {
        status: result.success ? 201 : 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  }

  if (path.startsWith('/subscriptions/')) {
    const parts = path.split('/').filter(Boolean); // ['subscriptions', id, ...]
    const id = parts[1];
    if (!id) return null;

    if (parts[2] === 'toggle-status' && parts.length === 3 && method === 'POST') {
      const parsed = await parseJsonObject(request);
      if (!parsed.ok) {
        return new Response(
          JSON.stringify({ success: false, message: '请求体不是合法 JSON' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }
      const result = await toggleSubscriptionStatus(id, parsed.data.isActive, env);
      return new Response(JSON.stringify(result), {
        status: result.success ? 200 : 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (parts[2] === 'test-notify' && parts.length === 3 && method === 'POST') {
      const result = await testSingleSubscriptionNotification(id, env);
      return new Response(JSON.stringify(result), { status: result.success ? 200 : 400, headers: { 'Content-Type': 'application/json' } });
    }

    // 确认过期提醒：标记某条 after_expiry(acknowledged) 规则已确认，停止其重复触发
    if (parts[2] === 'acknowledge' && parts[3] && parts.length === 4 && method === 'POST') {
      const ruleId = parts[3];
      const ok = await acknowledgeRule(env, id, ruleId);
      return new Response(
        JSON.stringify(ok ? { success: true } : { success: false, message: '规则不存在' }),
        { status: ok ? 200 : 404, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (parts[2] === 'renew' && parts.length === 3 && method === 'POST') {
      const parsed = await parseJsonObject(request);
      const options = parsed.ok ? parsed.data : {};
      const result = await manualRenewSubscription(id, env, options);
      return new Response(JSON.stringify(result), { status: result.success ? 200 : 400, headers: { 'Content-Type': 'application/json' } });
    }

    if (parts[2] === 'payments' && parts.length === 3 && method === 'GET') {
      const subscription = await getSubscription(id, env);
      if (!subscription) {
        return new Response(JSON.stringify({ success: false, message: '订阅不存在' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ success: true, payments: subscription.paymentHistory || [] }), { headers: { 'Content-Type': 'application/json' } });
    }

    if (parts[2] === 'payments' && parts[3] && parts.length === 4 && method === 'DELETE') {
      const paymentId = parts[3];
      const result = await deletePaymentRecord(id, paymentId, env);
      return new Response(JSON.stringify(result), { status: result.success ? 200 : 400, headers: { 'Content-Type': 'application/json' } });
    }

    if (parts[2] === 'payments' && parts[3] && parts.length === 4 && method === 'PUT') {
      const parsed = await parseJsonObject(request);
      if (!parsed.ok) {
        return new Response(
          JSON.stringify({ success: false, message: '请求体不是合法 JSON' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }
      const paymentId = parts[3];
      const result = await updatePaymentRecord(id, paymentId, parsed.data, env);
      return new Response(JSON.stringify(result), { status: result.success ? 200 : 400, headers: { 'Content-Type': 'application/json' } });
    }

    if (parts[2] === 'icon' && parts.length === 3 && (method === 'GET' || method === 'PUT')) {
      let decodedId;
      try {
        decodedId = decodeURIComponent(id);
      } catch {
        return new Response(
          JSON.stringify({ success: false, message: '订阅 ID 编码无效' }),
          { status: 400, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
        );
      }
      const subscription = await getSubscription(decodedId, env);
      if (!subscription) {
        return new Response(
          JSON.stringify({ success: false, message: '订阅不存在' }),
          { status: 404, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
        );
      }
      if (method === 'GET') {
        const iconResult = await getSubscriptionIconState(env, subscription);
        if (!iconResult.ok) {
          return new Response(
            JSON.stringify({ success: false, code: iconResult.code, message: iconResult.message }),
            { status: iconResult.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
          );
        }
        return new Response(
          JSON.stringify({
            success: true,
            subscriptionId: decodedId,
            iconState: iconResult.iconState
          }),
          { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
        );
      }
      const parsed = await parseJsonObject(request);
      if (!parsed.ok) {
        return new Response(
          JSON.stringify({ success: false, code: 'invalid_json', message: '请求体不是合法 JSON' }),
          { status: 400, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
        );
      }
      const writeResult = await putSubscriptionIconState(env, subscription, parsed.data);
      if (!writeResult.ok) {
        return new Response(
          JSON.stringify({
            success: false,
            code: writeResult.code,
            message: writeResult.message,
            ...(writeResult.current ? { current: writeResult.current } : {})
          }),
          { status: writeResult.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
        );
      }
      return new Response(
        JSON.stringify({
          success: true,
          subscriptionId: decodedId,
          iconState: writeResult.iconState
        }),
        { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
      );
    }

    // 禁止未识别的子路径（例如 DELETE /subscriptions/:id/payments）意外落入单条订阅增删改查
    if (parts.length !== 2) {
      return null;
    }

    if (method === 'GET') {
      const subscription = await getSubscription(id, env);
      if (!subscription) {
        return new Response(
          JSON.stringify({ success: false, message: '订阅不存在' }),
          { status: 404, headers: { 'Content-Type': 'application/json' } }
        );
      }
      const { subscriptions: enriched } = await attachIconStatesToSubscriptions(env, [subscription]);
      return new Response(JSON.stringify(enriched[0] || subscription), { headers: { 'Content-Type': 'application/json' } });
    }

    if (method === 'PUT') {
      let subscription;
      try {
        subscription = await request.json();
      } catch {
        return new Response(
          JSON.stringify({ success: false, message: '请求体不是合法 JSON' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }
      const result = await updateSubscription(id, subscription, env);
      // 与创建路径对称：若 body 带 reminderRules 则整体替换并同步 legacy
      if (result.success && Array.isArray(subscription.reminderRules)) {
        try {
          const remindersRepo = await import('../../data/reminders.repo.js');
          const { syncLegacyReminderFields } = await import('../../data/subscriptions.js');
          const rules = subscription.reminderRules.map(remindersRepo.normalizeRule);
          await remindersRepo.replaceForSubscription(env, id, rules);
          await syncLegacyReminderFields(env, id, rules);
        } catch (err) {
          console.error('[subscriptions] 更新提醒规则失败（订阅本体已更新）:', err);
        }
      }
      return new Response(JSON.stringify(result), { status: result.success ? 200 : 400, headers: { 'Content-Type': 'application/json' } });
    }

    if (method === 'DELETE') {
      const opId = crypto.randomUUID();
      await beginDeleteIcon(env, id, opId);
      const result = await deleteSubscription(id, env);
      if (result.success) {
        await commitDeleteIcon(env, id, opId);
      } else {
        await abortDeleteIcon(env, id, opId);
      }
      return new Response(JSON.stringify(result), { status: result.success ? 200 : 400, headers: { 'Content-Type': 'application/json' } });
    }
  }

  return null;
}

export { handleSubscriptions, testSingleSubscriptionNotification };
