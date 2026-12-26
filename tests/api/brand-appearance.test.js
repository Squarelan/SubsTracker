import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../../src/app.js';

describe('transparent Web assets', () => {
  it('uses the same RGBA image for old theme URLs and the Apple alias', async () => {
    const expected = await env.ASSETS.fetch('https://test.invalid/icon.png?v=3');
    expect(expected.status).toBe(200);
    const bytes = new Uint8Array(await expected.arrayBuffer());
    expect(bytes[25]).toBe(6); // PNG with alpha channel
    for (const theme of ['light', 'dark']) {
      const responses = [
        await env.ASSETS.fetch('https://test.invalid/icon.png?v=2&theme=' + theme),
        await app.request('/apple-touch-icon.png?theme=' + theme, {}, env)
      ];
      for (const response of responses) {
        expect(response.headers.get('Content-Type')).toBe('image/png');
        const actual = new Uint8Array(await response.arrayBuffer());
        expect(actual.length).toBe(bytes.length);
        expect(actual.every((v, i) => v === bytes[i])).toBe(true);
      }
    }
  });

  it('provides transparent PNG frames for standard favicon sizes', async () => {
    const response = await env.ASSETS.fetch('https://test.invalid/favicon.ico?v=3');
    expect(response.status).toBe(200);
    const ico = new DataView(await response.arrayBuffer());
    expect(ico.getUint16(2, true)).toBe(1); // ICONDIR
    const sizes = [16, 32, 48, 64];
    expect(ico.getUint16(4, true)).toBe(sizes.length);
    sizes.forEach((size, i) => {
      const entry = 6 + i * 16;
      const offset = ico.getUint32(entry + 12, true);
      expect(ico.getUint8(entry)).toBe(size);
      expect(ico.getUint8(entry + 1)).toBe(size);
      expect(ico.getUint32(offset)).toBe(0x89504e47);
      expect(ico.getUint8(offset + 25)).toBe(6);
    });
  });
});
