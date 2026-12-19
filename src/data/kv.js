async function getKVJson(env, key, defaultValue = null) {
  const raw = await env.SUBSCRIPTIONS_KV.get(key);
  if (!raw) return defaultValue;
  try {
    return JSON.parse(raw);
  } catch (error) {
    console.error(`[KV] 解析 ${key} 失败:`, error);
    return defaultValue;
  }
}

async function putKVJson(env, key, value) {
  await env.SUBSCRIPTIONS_KV.put(key, JSON.stringify(value));
}

/**
 * 批量读取 KV 字符串值（每批最多 100 个键，符合 Cloudflare KV 上限）。
 * 兼容不支持数组参数批量读取的旧版 Miniflare / 测试替身。
 *
 * @param {any} kv
 * @param {string[]} keys
 * @param {number} [chunkSize=100]
 * @returns {Promise<Map<string, string | null>>}
 */
async function readKvBatch(kv, keys, chunkSize = 100) {
  const result = new Map();
  if (!Array.isArray(keys) || keys.length === 0) return result;
  const size = Math.max(1, Math.min(100, chunkSize));

  for (let i = 0; i < keys.length; i += size) {
    const chunk = keys.slice(i, i + size);
    let batchMap = null;
    try {
      const maybeMap = await kv.get(chunk);
      if (maybeMap instanceof Map) {
        batchMap = maybeMap;
      }
    } catch {
      batchMap = null;
    }

    if (batchMap) {
      for (const k of chunk) {
        result.set(k, batchMap.get(k) ?? null);
      }
    } else {
      const pairs = await Promise.all(
        chunk.map(async (k) => [k, (await kv.get(k)) ?? null])
      );
      for (const [k, v] of pairs) {
        result.set(k, v);
      }
    }
  }
  return result;
}

export { getKVJson, putKVJson, readKvBatch };
