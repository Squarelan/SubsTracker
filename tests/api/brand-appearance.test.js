import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';

describe('Web icon assets', () => {
  it('keeps the Web logo transparent for old theme URLs', async () => {
    const expected = await env.ASSETS.fetch('https://test.invalid/icon.png?v=3');
    expect(expected.status).toBe(200);
    const bytes = new Uint8Array(await expected.arrayBuffer());
    expect(bytes[25]).toBe(6); // PNG with alpha channel
    for (const theme of ['light', 'dark']) {
      const response = await env.ASSETS.fetch('https://test.invalid/icon.png?v=2&theme=' + theme);
      expect(response.headers.get('Content-Type')).toBe('image/png');
      const actual = new Uint8Array(await response.arrayBuffer());
      expect(actual.length).toBe(bytes.length);
      expect(actual.every((v, i) => v === bytes[i])).toBe(true);
    }
  });

  it('serves a dedicated opaque 180x180 Apple touch icon', async () => {
    const response = await env.ASSETS.fetch('https://test.invalid/apple-touch-icon.png?v=4');
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('image/png');
    const png = new DataView(await response.arrayBuffer());
    expect(png.getUint32(0)).toBe(0x89504e47);
    expect(png.getUint32(16)).toBe(180);
    expect(png.getUint32(20)).toBe(180);
    expect(png.getUint8(25)).toBe(2); // RGB without alpha
  });

  it('declares correctly sized Android home screen icons and a separate maskable icon', async () => {
    const url = 'https://test.invalid/manifest.webmanifest';
    const response = await env.ASSETS.fetch(url);
    expect(response.status).toBe(200);
    const manifest = await response.json();
    expect(manifest).toMatchObject({
      name: 'SubsTracker', short_name: 'SubsTracker', start_url: '/', scope: '/', display: 'standalone'
    });
    for (const [size, purpose] of [[192, 'any'], [512, 'any'], [512, 'maskable']]) {
      const icon = manifest.icons.find(i => i.sizes === size + 'x' + size && i.purpose === purpose);
      expect(icon?.type).toBe('image/png');
      const asset = await env.ASSETS.fetch(new URL(icon.src, url));
      expect(asset.status).toBe(200);
      expect(asset.headers.get('Content-Type')).toBe('image/png');
      const png = new DataView(await asset.arrayBuffer());
      expect(png.getUint32(0)).toBe(0x89504e47);
      expect(png.getUint32(16)).toBe(size);
      expect(png.getUint32(20)).toBe(size);
      expect(png.getUint8(25)).toBe(purpose === 'maskable' ? 2 : 6);
    }
    expect(new Set(manifest.icons.map(i => i.src)).size).toBe(3);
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
