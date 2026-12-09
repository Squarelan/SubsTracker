import { describe, it, expect } from 'vitest';
import { hashPassword, verifyPassword } from '../../src/core/auth.js';

function toBase64(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

async function referenceHash(password, iterations) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const material = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, material, 256
  );
  return `pbkdf2$${iterations}$${toBase64(salt)}$${toBase64(bits)}`;
}

describe('PBKDF2 records', () => {
  it('keeps the existing 100000-iteration format compatible', async () => {
    const stored = await hashPassword('test-password');
    expect(await verifyPassword('test-password', stored)).toBe(true);
    expect(await verifyPassword('wrong-password', stored)).toBe(false);
  });

  it('uses a valid stored iteration count rather than the current default', async () => {
    const stored = await referenceHash('test-password', 10000);
    expect(await verifyPassword('test-password', stored)).toBe(true);
  });

  it.each(['not-a-number', '0', '-1', '1.5', '1000001'])('rejects invalid iterations %s', async iterations => {
    const parts = (await hashPassword('test-password')).split('$');
    parts[1] = iterations;
    expect(await verifyPassword('test-password', parts.join('$'))).toBe(false);
  });

  it('treats a malformed salt as a failed verification, not an exception', async () => {
    const parts = (await hashPassword('test-password')).split('$');
    parts[2] = '!invalid-base64!';
    await expect(verifyPassword('test-password', parts.join('$'))).resolves.toBe(false);
  });

  it('rejects an empty salt without generating a replacement', async () => {
    const parts = (await hashPassword('test-password')).split('$');
    parts[2] = '';
    expect(await verifyPassword('test-password', parts.join('$'))).toBe(false);
  });

  it('rejects a salt or digest with the wrong decoded length', async () => {
    const parts = (await hashPassword('test-password')).split('$');
    parts[2] = toBase64(new Uint8Array(1));
    expect(await verifyPassword('test-password', parts.join('$'))).toBe(false);
    parts[2] = toBase64(new Uint8Array(16));
    parts[3] = toBase64(new Uint8Array(1));
    expect(await verifyPassword('test-password', parts.join('$'))).toBe(false);
  });
});
