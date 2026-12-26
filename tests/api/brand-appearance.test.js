import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../../src/app.js';
import { getBrandIconResponse } from '../../src/views/brand-icon.js';

describe('brand icon appearance', () => {
  for (const path of ['/icon.png', '/favicon.ico', '/apple-touch-icon.png']) {
    it('selects and caches independently for ' + path, async () => {
      const light = await getBrandIconResponse(false).arrayBuffer();
      const dark = await getBrandIconResponse(true).arrayBuffer();
      expect(light.byteLength).not.toBe(dark.byteLength);
      for (const mode of ['dark', 'light', 'dark', 'unknown']) {
        const r = await app.request(path + '?v=2&theme=' + mode, {}, env);
        expect(r.status).toBe(200);
        expect(r.headers.get('Content-Type')).toBe('image/png');
        const body = await r.arrayBuffer();
        expect(new Uint8Array(body)).toEqual(new Uint8Array(mode === 'dark' ? dark : light));
      }
    });
  }
});
