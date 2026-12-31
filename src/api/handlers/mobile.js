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
import { buildSafeConfig } from './config.js';
import { VERSION } from './extras.js';

/**
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace, MCP_API_TOKEN?: string }} env
 * @param {Record<string, any> | null} [preloadedConfig]
 * @returns {Promise<Response>}
 */
async function handleMobileBootstrap(env, preloadedConfig = null) {
  const config = preloadedConfig || (await getConfig(env));
  const [categories, rawSubscriptions] = await Promise.all([
    getCategories(env),
    getAllSubscriptions(env)
  ]);
  const { subscriptions, capability: iconCapability } =
    await attachIconStatesToSubscriptions(env, rawSubscriptions);

  const safeConfig = buildSafeConfig(config);
  safeConfig.MCP_ENV_TOKEN_CONFIGURED =
    typeof env?.MCP_API_TOKEN === 'string' && env.MCP_API_TOKEN.trim().length > 0;
  const timezone =
    typeof safeConfig.TIMEZONE === 'string' && safeConfig.TIMEZONE.trim()
      ? safeConfig.TIMEZONE.trim()
      : 'Asia/Shanghai';

  return new Response(
    JSON.stringify({
      success: true,
      data: {
        version: VERSION,
        serverTime: new Date().toISOString(),
        timezone,
        config: safeConfig,
        categories,
        subscriptions,
        capabilities: {
          subscriptionIcons: iconCapability
        }
      }
    }),
    {
      headers: {
        'Content-Type': 'application/json'
      }
    }
  );
}

export { handleMobileBootstrap };
