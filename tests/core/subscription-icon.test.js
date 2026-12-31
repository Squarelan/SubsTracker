import { describe, expect, it } from 'vitest';
import cases from '../../contracts/subscription-icons/v1/icon-cases.json' with { type: 'json' };
import {
  DEFAULT_SUBSCRIPTION_ICON,
  ICON_CATALOG,
  normalizeSubscriptionIcon,
  resolveSubscriptionIcon,
  validateSubscriptionIcon,
} from '../../src/core/subscription-icon.js';

describe('subscription icon contract v1', () => {
  it('freezes 36 unique symbols, 10 unique colors, and valid rules', () => {
    const symbolIds = new Set(ICON_CATALOG.symbols.map((s) => s.id));
    const colorIds = new Set(ICON_CATALOG.colors.map((c) => c.id));
    expect(symbolIds.size).toBe(36);
    expect(colorIds.size).toBe(10);
    for (const rule of [...ICON_CATALOG.rules, ICON_CATALOG.fallback]) {
      expect(symbolIds.has(rule.id)).toBe(true);
      expect(colorIds.has(rule.color)).toBe(true);
    }
  });

  it('passes all 24 shared contract test vectors', () => {
    expect(cases.length).toBe(24);
    for (const vector of cases) {
      expect(validateSubscriptionIcon(vector.choice), vector.name).toBe(vector.valid);
      if (vector.expected) {
        expect(resolveSubscriptionIcon(vector.choice, vector.fields), vector.name).toEqual(
          vector.expected,
        );
      }
    }
  });

  it('handles NFC/NFD combining marks, family ZWJ emoji, bidi, HTML, and unknown v2', () => {
    const nfc = 'é'.normalize('NFC');
    const nfd = 'é'.normalize('NFD');
    expect(validateSubscriptionIcon({ v: 1, mode: 'character', value: nfc, color: null })).toBe(true);
    expect(validateSubscriptionIcon({ v: 1, mode: 'character', value: nfd, color: null })).toBe(false);

    // Family ZWJ emoji fits within 16 scalars & 64 UTF-8 bytes as a single grapheme
    const family = '👨‍👩‍👧‍👦';
    expect(validateSubscriptionIcon({ v: 1, mode: 'character', value: family, color: 'pink' })).toBe(true);

    // Disallowed HTML/control/bidi/zero-width joiner edge cases
    for (const bad of ['<', '>', '\u202eA', '\u200b', '\u200dA', 'A\u200d', '\ufe0f', ' ']) {
      expect(validateSubscriptionIcon({ v: 1, mode: 'character', value: bad, color: null })).toBe(false);
    }

    // Unknown future version is rejected on write, degraded safely on read
    const future = { v: 2, mode: 'symbol', value: 'future-icon', color: 'neon' };
    expect(validateSubscriptionIcon(future)).toBe(false);
    expect(normalizeSubscriptionIcon(future)).toBeNull();
    expect(resolveSubscriptionIcon(future, ['GitHub Pro'])).toEqual({
      mode: 'symbol',
      value: 'code',
      color: 'black',
    });

    // Default icon is valid and frozen
    expect(validateSubscriptionIcon(DEFAULT_SUBSCRIPTION_ICON)).toBe(true);
    expect(Object.isFrozen(DEFAULT_SUBSCRIPTION_ICON)).toBe(true);
  });
});
