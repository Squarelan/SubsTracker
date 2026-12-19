import { dataStore } from './restore-store.js';

const KEY = 'categories';

/**
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @returns {Promise<string[]>}
 */
export async function getCategories(env) {
  const raw = await (await dataStore(env)).get(KEY);
  return raw === null ? [] : JSON.parse(raw);
}

/**
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {string} category
 */
export async function addCategory(env, category) {
  const trimmed = category.trim();
  if (!trimmed) return;
  const list = await getCategories(env);
  if (!list.includes(trimmed)) {
    list.push(trimmed);
    list.sort();
    await (await dataStore(env)).put(KEY, JSON.stringify(list));
  }
}
