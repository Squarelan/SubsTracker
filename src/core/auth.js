const CryptoJS = {
  HmacSHA256: function(message, key) {
    const keyData = new TextEncoder().encode(key);
    const messageData = new TextEncoder().encode(message);

    return Promise.resolve().then(() => {
      return crypto.subtle.importKey(
        "raw",
        keyData,
        { name: "HMAC", hash: { name: "SHA-256" } },
        false,
        ["sign"]
      );
    }).then(cryptoKey => {
      return crypto.subtle.sign(
        "HMAC",
        cryptoKey,
        messageData
      );
    }).then(buffer => {
      const hashArray = Array.from(new Uint8Array(buffer));
      return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    });
  }
};

/**
 * 常量时间字符串比较（通过 SHA-256 归一化长度 + XOR，降低时序侧信道风险）。
 *
 * @param {string} a
 * @param {string} b
 * @returns {Promise<boolean>}
 */
async function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b))
  ]);
  const ba = new Uint8Array(ha);
  const bb = new Uint8Array(hb);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < ba.length; i++) {
    diff |= ba[i] ^ bb[i];
  }
  return diff === 0;
}

/** UTF-8 安全 Base64URL 编码（支持中文等非 Latin1 用户名） */
function utf8ToBase64Url(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 兼容标准 Base64 与 Base64URL 的 UTF-8 解码 */
function base64ToUtf8(input) {
  const normalized = String(input || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

const AUTH_TTL_SECONDS = 30 * 86400; // 30 天持久化登录
const AUTH_REFRESH_THRESHOLD_SECONDS = 15 * 86400; // 剩余不足 15 天时自动滑动续期

async function generateJWT(username, secret, ttlSeconds = AUTH_TTL_SECONDS) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload = { username, exp: Math.floor(Date.now() / 1000) + ttlSeconds };

  const base64Header = utf8ToBase64Url(JSON.stringify(header));
  const base64Payload = utf8ToBase64Url(JSON.stringify(payload));
  const signatureInput = base64Header + '.' + base64Payload;
  const signature = await CryptoJS.HmacSHA256(signatureInput, secret);

  return signatureInput + '.' + signature;
}

async function verifyJWT(token, secret) {
  try {
    if (!token || !secret) {
      return null;
    }

    const parts = token.split('.');
    if (parts.length !== 3) {
      return null;
    }

    const [headerBase64, payloadBase64, signature] = parts;
    const signatureInput = headerBase64 + '.' + payloadBase64;
    const expectedSignature = await CryptoJS.HmacSHA256(signatureInput, secret);

    if (!(await constantTimeEqual(signature, expectedSignature))) {
      return null;
    }

    const payload = JSON.parse(base64ToUtf8(payloadBase64));
    // 必须具备合法的 exp，避免永不过期的伪造/异常 token
    const exp = Number(payload && payload.exp);
    if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return payload;
  } catch (error) {
    console.error('[JWT] 验证过程出错:', error);
    return null;
  }
}


/**
 * 密码哈希：PBKDF2-SHA256。
 * 存储格式：pbkdf2$<iterations>$<saltB64>$<hashB64>
 * 登录时以此前缀区分哈希与历史明文，实现平滑迁移。
 */
const PBKDF2_ITERATIONS = 100000;

function toB64(buf) {
  const arr = new Uint8Array(buf);
  let s = '';
  for (const b of arr) s += String.fromCharCode(b);
  return btoa(s);
}

function fromB64(b64) {
  const s = atob(b64);
  const arr = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) arr[i] = s.charCodeAt(i);
  return arr;
}

async function derivePassword(password, salt, iterations) {
  const keyMaterial = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']
  );
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, keyMaterial, 256
  ));
}

async function hashPassword(password, salt) {
  const saltBytes = salt ? fromB64(salt) : crypto.getRandomValues(new Uint8Array(16));
  const bits = await derivePassword(password, saltBytes, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${toB64(saltBytes)}$${toB64(bits)}`;
}

async function verifyPassword(password, stored) {
  if (typeof password !== 'string' || typeof stored !== 'string' || stored.length > 128) return false;
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2' || !/^[1-9]\d{0,5}$/.test(parts[1])) return false;
  const iterations = Number(parts[1]);
  // 工作因子上限保持当前平台默认值；损坏记录不能触发无界计算。
  if (!Number.isInteger(iterations) || iterations > PBKDF2_ITERATIONS) return false;
  try {
    const salt = fromB64(parts[2]);
    const expected = fromB64(parts[3]);
    if (salt.length !== 16 || expected.length !== 32 ||
        toB64(salt) !== parts[2] || toB64(expected) !== parts[3]) return false;
    const actual = await derivePassword(password, salt, iterations);
    let diff = 0;
    for (let i = 0; i < expected.length; i++) diff |= actual[i] ^ expected[i];
    return diff === 0;
  } catch {
    // 非法 Base64、参数或不可用的记录均作为校验失败处理。
    return false;
  }
}

export {
  AUTH_TTL_SECONDS,
  AUTH_REFRESH_THRESHOLD_SECONDS,
  generateJWT,
  verifyJWT,
  constantTimeEqual,
  hashPassword,
  verifyPassword
};
