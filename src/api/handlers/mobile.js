// @ts-check
/**
 * 移动端首屏聚合接口：GET /api/mobile/bootstrap
 *
 * 单次请求返回版本、服务端时间、时区、脱敏系统配置、分类列表与全部订阅，
 * 减少 Flutter 客户端冷启动与下拉刷新的网络往返与 KV 读取开销。
 */
import { getConfig } from '../../data/config.js';
import { getCategories } from '../../data/categories.js';
import { getAllSubscriptions } from '../../data/subscriptions.js';
import { attachIconStatesToSubscriptions } from '../../data/subscription-icons.repo.js';
import { isModesV1Enabled, getLifecycleStatus } from '../../data/lifecycle.repo.js';
import { buildModesCapability, clientSupportsModesV1, isExtendedModeRecord } from '../../core/subscription-modes.js';
import { buildSafeConfig } from './config.js';
import { VERSION } from './extras.js';

/**
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace, MCP_API_TOKEN?: string, SUBSCRIPTION_LIFECYCLE?: any, MODES_V1_ENABLED?: string }} env
 * @param {Record<string, any> | null} [preloadedConfig]
 * @param {Request | null} [request]
 * @returns {Promise<Response>}
 */
async function handleMobileBootstrap(env, preloadedConfig = null, request = null) {
  const config = preloadedConfig || (await getConfig(env));
  const [categories, rawSubscriptions] = await Promise.all([
    getCategories(env),
    getAllSubscriptions(env)
  ]);
  const modesV1Client = clientSupportsModesV1(request);
  const modesEnabled = isModesV1Enabled(env);
  let automationReady = false;
  if (modesEnabled && env?.SUBSCRIPTION_LIFECYCLE) {
    const st = await getLifecycleStatus(env);
    automationReady = !!st.ok && !!st.ready;
  }

  const hasExtended = rawSubscriptions.some(isExtendedModeRecord);
  const visibleRaw = modesV1Client
    ? rawSubscriptions
    : rawSubscriptions.filter((s) => !isExtendedModeRecord(s));
  const { subscriptions, capability: iconCapability } =
    await attachIconStatesToSubscriptions(env, visibleRaw);

  const safeConfig = buildSafeConfig(config);
  safeConfig.MCP_ENV_TOKEN_CONFIGURED =
    typeof env?.MCP_API_TOKEN === 'string' && env.MCP_API_TOKEN.trim().length > 0;
  const timezone =
    typeof safeConfig.TIMEZONE === 'string' && safeConfig.TIMEZONE.trim()
      ? safeConfig.TIMEZONE.trim()
      : 'Asia/Shanghai';
  const serverNow = new Date().toISOString();
  const subscriptionModes = buildModesCapability({
    automationReady,
    timezone,
    serverNow,
    enabled: modesEnabled
  });

  return new Response(
    JSON.stringify({
      success: true,
      data: {
        version: VERSION,
        serverTime: serverNow,
        timezone,
        config: safeConfig,
        categories,
        subscriptions,
        ...(hasExtended && !modesV1Client
          ? { upgradeNotice: '服务端存在一次性或永久订阅，请升级客户端以查看和编辑全部模式' }
          : {}),
        capabilities: {
          subscriptionIcons: iconCapability,
          ...(subscriptionModes ? { subscriptionModes } : {})
        }
      }
    }),
    {
      headers: {
        'Content-Type': 'application/json',
        Vary: 'X-SubsTracker-Modes, Cookie, Authorization'
      }
    }
  );
}

export { handleMobileBootstrap };
