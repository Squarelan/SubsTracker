import catalog from '../../contracts/subscription-icons/v1/icon-catalog.v1.json' with { type: 'json' };

export const ICON_CATALOG = Object.freeze(catalog);
export const ICON_CONTRACT_VERSION = 1;

export const DEFAULT_SUBSCRIPTION_ICON = Object.freeze({
  v: ICON_CONTRACT_VERSION,
  mode: 'auto',
  value: null,
  color: null,
});

const ALLOWED_KEYS = new Set(['v', 'mode', 'value', 'color']);
const ALLOWED_MODES = new Set(['auto', 'symbol', 'character']);
const SYMBOL_IDS = new Set(ICON_CATALOG.symbols.map((item) => item.id));
const COLOR_IDS = new Set(ICON_CATALOG.colors.map((item) => item.id));

const VISIBLE_CHAR_RE = /[\p{L}\p{N}\p{Extended_Pictographic}\p{Regional_Indicator}]/u;
const FORBIDDEN_CHAR_RE = /[\p{White_Space}\p{Cc}\p{Cs}\p{Bidi_Control}<>]/u;
const EDGE_JOINER_RE = /^[\u200d\ufe0f]|\u200d$/u;
const FORMAT_CHAR_RE = /\p{Cf}/u;

const utf8Encoder = new TextEncoder();
const graphemeSegmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });

function isValidCharacterValue(value) {
  if (typeof value !== 'string') return false;
  if (value !== value.normalize('NFC')) return false;
  if ([...value].length > 16) return false;
  if (utf8Encoder.encode(value).length > 64) return false;
  if ([...graphemeSegmenter.segment(value)].length !== 1) return false;
  if (!VISIBLE_CHAR_RE.test(value)) return false;
  if (FORBIDDEN_CHAR_RE.test(value)) return false;
  if (EDGE_JOINER_RE.test(value)) return false;
  if (FORMAT_CHAR_RE.test(value.replaceAll('\u200d', ''))) return false;
  return true;
}

/**
 * 严格校验写入端的图标偏好对象（仅接受 v=1 与白名单字段/值）。
 * @param {unknown} icon
 * @returns {boolean}
 */
export function validateSubscriptionIcon(icon) {
  if (!icon || typeof icon !== 'object' || Array.isArray(icon)) return false;
  if (icon.v !== ICON_CONTRACT_VERSION || !ALLOWED_MODES.has(icon.mode)) return false;
  if (Object.keys(icon).some((k) => !ALLOWED_KEYS.has(k))) return false;
  if (!Object.hasOwn(icon, 'color') || !(icon.color === null || COLOR_IDS.has(icon.color))) {
    return false;
  }
  if (!Object.hasOwn(icon, 'value')) return false;
  if (icon.mode === 'auto') return icon.value === null;
  if (icon.mode === 'symbol') return typeof icon.value === 'string' && SYMBOL_IDS.has(icon.value);
  return isValidCharacterValue(icon.value);
}

/**
 * 归一化读取端图标偏好：仅合法 v=1 返回克隆对象，否则返回 null。
 * @param {unknown} raw
 * @returns {{ v: 1, mode: 'auto'|'symbol'|'character', value: string|null, color: string|null } | null}
 */
export function normalizeSubscriptionIcon(raw) {
  if (!validateSubscriptionIcon(raw)) return null;
  return {
    v: ICON_CONTRACT_VERSION,
    mode: raw.mode,
    value: raw.value,
    color: raw.color,
  };
}

/**
 * 按 name -> customType -> category 自动匹配语义图标与颜色。
 * @param {Array<string|null|undefined>} fields
 * @returns {{ id: string, color: string }}
 */
export function matchAutoSubscriptionIcon(fields = []) {
  for (const field of fields) {
    const q = String(field ?? '').normalize('NFKC').toLowerCase().trim();
    if (!q) continue;
    for (const rule of ICON_CATALOG.rules) {
      const hit = rule.tokens.some((token) =>
        token === 'ai'
          ? q.split(/[^a-z0-9]+/u).includes('ai')
          : q.includes(token),
      );
      if (hit) {
        return { id: rule.id, color: rule.color };
      }
    }
  }
  return { id: ICON_CATALOG.fallback.id, color: ICON_CATALOG.fallback.color };
}

/**
 * 解析最终展示图标：未知版本（如 v>1）或非法读取值安全回退到自动匹配，不抛错。
 * @param {unknown} choice
 * @param {Array<string|null|undefined>} fields
 * @returns {{ mode: 'symbol'|'character', value: string, color: string }}
 */
export function resolveSubscriptionIcon(choice, fields = []) {
  const auto = matchAutoSubscriptionIcon(fields);
  const safe = normalizeSubscriptionIcon(choice) ?? DEFAULT_SUBSCRIPTION_ICON;
  return {
    mode: safe.mode === 'auto' ? 'symbol' : safe.mode,
    value: safe.value ?? auto.id,
    color: safe.color ?? auto.color,
  };
}

export function getSymbolById(id) {
  return ICON_CATALOG.symbols.find((item) => item.id === id) ?? null;
}

export function getColorById(id) {
  return ICON_CATALOG.colors.find((item) => item.id === id) ?? null;
}
