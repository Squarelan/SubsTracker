const CATEGORY_SEPARATOR_REGEX = /[\/，,\s]+/;

function getCookieValue(cookieString, key) {
  if (!cookieString || !key) return null;
  const pairs = String(cookieString).split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const name = pair.slice(0, idx).trim();
    if (name === key) {
      return pair.slice(idx + 1).trim();
    }
  }
  return null;
}

function generateRandomSecret() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*';
  const buffer = new Uint8Array(64);
  crypto.getRandomValues(buffer);
  let result = '';
  for (let i = 0; i < buffer.length; i++) {
    result += chars.charAt(buffer[i] % chars.length);
  }
  return result;
}

/**
 * 安全解析 JSON 请求体为普通对象，避免 null / 数组 / 语法错误导致 500。
 *
 * @param {Request} request
 * @returns {Promise<{ ok: true, data: Record<string, any> } | { ok: false }>}
 */
async function parseJsonObject(request) {
  try {
    const body = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { ok: false };
    }
    return { ok: true, data: body };
  } catch {
    return { ok: false };
  }
}

function extractTagsFromSubscriptions(subscriptions = []) {
  const tagSet = new Set();
  (subscriptions || []).forEach(sub => {
    if (!sub || typeof sub !== 'object') return;
    if (Array.isArray(sub.tags)) {
      sub.tags.forEach(tag => {
        if (typeof tag === 'string' && tag.trim().length > 0) {
          tagSet.add(tag.trim());
        }
      });
    }
    if (typeof sub.category === 'string') {
      sub.category.split(CATEGORY_SEPARATOR_REGEX)
        .map(tag => tag.trim())
        .filter(tag => tag.length > 0)
        .forEach(tag => tagSet.add(tag));
    }
    if (typeof sub.customType === 'string' && sub.customType.trim().length > 0) {
      tagSet.add(sub.customType.trim());
    }
  });
  return Array.from(tagSet);
}

function sanitizeNotificationHours(input) {
  const raw = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[,，\s]+/)
      : [];

  const seen = new Set();
  const result = [];
  for (const item of raw) {
    const value = String(item ?? '').trim().replace(/：/g, ':');
    if (!value) continue;
    const upperValue = value.toUpperCase();
    if (upperValue === '*' || upperValue === 'ALL') {
      if (!seen.has('*')) {
        seen.add('*');
        result.push('*');
      }
      continue;
    }
    const hmMatch = value.match(/^(\d{1,2}):(\d{1,2})$/);
    if (hmMatch) {
      const h = Math.max(0, Math.min(23, Math.floor(Number(hmMatch[1]))));
      const m = Math.max(0, Math.min(59, Math.floor(Number(hmMatch[2]))));
      const normalized = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        result.push(normalized);
      }
      continue;
    }
    if (!/^\d+$/.test(upperValue)) {
      // 忽略非法非数字项，避免误输字符导致整个通知窗口永久失效
      continue;
    }
    const numeric = Number(upperValue);
    if (Number.isFinite(numeric)) {
      const normalized = String(Math.max(0, Math.min(23, Math.floor(numeric)))).padStart(2, '0');
      if (!seen.has(normalized)) {
        seen.add(normalized);
        result.push(normalized);
      }
    }
  }
  return result;
}

const VALID_RULE_TYPES = new Set(['before_expiry', 'on_expiry', 'after_expiry']);
const VALID_RULE_UNITS = new Set(['days', 'hours']);
const VALID_REPEAT_UNTIL = new Set(['renewed', 'acknowledged', 'never']);

function sanitizeReminderRuleTemplates(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  const seenIds = new Set();
  for (const item of input) {
    if (out.length >= 30) break;
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.name === 'string' ? item.name.trim().slice(0, 40) : '';
    if (!name || !Array.isArray(item.rules)) continue;

    const rules = [];
    for (const r of item.rules) {
      if (rules.length >= 20) break;
      if (!r || typeof r !== 'object') continue;
      const type = VALID_RULE_TYPES.has(r.type) ? r.type : 'before_expiry';
      const unit = VALID_RULE_UNITS.has(r.unit) ? r.unit : 'days';
      const rawVal = Number(r.value);
      const value = type === 'before_expiry' && Number.isFinite(rawVal)
        ? Math.max(0, Math.min(3650, Math.floor(rawVal)))
        : 0;
      const rawRepeat = Number(r.repeatInterval);
      const repeatInterval = type === 'after_expiry'
        ? (Number.isFinite(rawRepeat) && rawRepeat >= 1 ? Math.min(720, Math.floor(rawRepeat)) : 24)
        : null;
      const repeatUntil = VALID_REPEAT_UNTIL.has(r.repeatUntil) ? r.repeatUntil : 'renewed';
      const supportsWindowRepeat = type === 'on_expiry' || (type === 'before_expiry' && unit !== 'hours');
      const repeatInWindow = supportsWindowRepeat && (r.repeatInWindow === 'once' || r.repeatInWindow === 'every_hour')
        ? r.repeatInWindow
        : undefined;
      rules.push({
        type,
        value,
        unit,
        ...(type === 'before_expiry' ? { matchMode: r.matchMode === 'exact' ? 'exact' : 'range' } : {}),
        ...(repeatInWindow ? { repeatInWindow } : {}),
        repeatInterval,
        repeatUntil,
        isEnabled: r.isEnabled !== false
      });
    }
    if (rules.length === 0) continue;

    let id = typeof item.id === 'string' && item.id.trim()
      ? item.id.trim().slice(0, 64)
      : `tpl-${crypto.randomUUID()}`;
    if (id === 'builtin-7310' || seenIds.has(id)) {
      id = `tpl-${crypto.randomUUID()}`;
    }
    seenIds.add(id);
    out.push({ id, name, rules });
  }
  return out;
}

export {
  CATEGORY_SEPARATOR_REGEX,
  getCookieValue,
  generateRandomSecret,
  parseJsonObject,
  extractTagsFromSubscriptions,
  sanitizeNotificationHours,
  sanitizeReminderRuleTemplates
};
