import { describe, expect, it } from 'vitest';
import app from '../../src/app.js';
import { adminPage, loginPage } from '../../src/views/pages.js';

describe('brand icon routes and templates', () => {
  it('serves PNG icon for /icon.png, /favicon.ico, and /apple-touch-icon.png', async () => {
    for (const path of ['/icon.png', '/favicon.ico', '/apple-touch-icon.png']) {
      const res = await app.request(path, {}, {});
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('image/png');
      const buf = new Uint8Array(await res.arrayBuffer());
      // PNG magic bytes: 0x89 0x50 0x4E 0x47
      expect(buf[0]).toBe(0x89);
      expect(buf[1]).toBe(0x50);
      expect(buf[2]).toBe(0x4e);
      expect(buf[3]).toBe(0x47);
    }
  });

  it('references /icon.png and /apple-touch-icon.png in loginPage and adminPage', () => {
    expect(loginPage).toContain('href="/icon.png"');
    expect(loginPage).toContain('href="/apple-touch-icon.png"');
    expect(loginPage).toContain('<img src="/icon.png"');
    expect(adminPage).toContain('href="/icon.png"');
    expect(adminPage).toContain('href="/apple-touch-icon.png"');
    expect(adminPage).toContain('<img src="/icon.png"');
  });
});
