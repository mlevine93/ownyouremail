import crypto from 'node:crypto';

export const rand = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');
export const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

// Passwords: scrypt at the OWASP cost (N=2^17, r=8, p=1), run off the main thread so a sign-in never stalls sending.
// Stored as scrypt$<logN>$<r>$<p>$<salt>$<hash>. The older form scrypt$<salt>$<hash> (Node's default N=2^14) still
// verifies, and needsRehash() tells sign-in to upgrade it.
const LOG_N = 17, R = 8, P = 1;
const scryptAsync = (pw, salt, len, o) => new Promise((ok, no) => crypto.scrypt(pw, salt, len, o, (e, k) => (e ? no(e) : ok(k))));
const opts = (logN, r, p) => ({ N: 2 ** logN, r, p, maxmem: 256 * 2 ** logN * r + 2 ** 20 });

function parse(stored) {
  const parts = String(stored || '').split('$');
  if (parts[0] !== 'scrypt') return null;
  if (parts.length === 3) return { logN: 14, r: 8, p: 1, salt: parts[1], hash: parts[2] };
  if (parts.length !== 6) return null;
  const [logN, r, p] = parts.slice(1, 4).map(Number);
  if (![logN, r, p].every(Number.isInteger) || logN < 10 || logN > 20 || r < 1 || r > 32 || p < 1 || p > 4) return null;
  return { logN, r, p, salt: parts[4], hash: parts[5] };
}

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scryptAsync(String(password), salt, 64, opts(LOG_N, R, P));
  return `scrypt$${LOG_N}$${R}$${P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const s = parse(stored);
  if (!s || !s.salt || !s.hash) return false;
  const want = Buffer.from(s.hash, 'base64');
  if (want.length < 16) return false;
  const got = await scryptAsync(String(password), Buffer.from(s.salt, 'base64'), want.length, opts(s.logN, s.r, s.p));
  return crypto.timingSafeEqual(want, got);
}

export const needsRehash = (stored) => { const s = parse(stored); return !s || s.logN < LOG_N || s.r < R || s.p < P; };

// A real-cost hash of a throwaway password, so a sign-in for an unknown email takes as long as one for a real account.
let dummy;
export const dummyHash = () => (dummy ??= hashPassword(crypto.randomBytes(18).toString('base64')));

// Everything derived from the one app secret: link signatures and at-rest encryption of provider keys.
export function makeSecrets(secret) {
  const key = crypto.createHash('sha256').update('mailroom:' + secret).digest();
  const sign = (s) => crypto.createHmac('sha256', key).update(String(s)).digest('base64url').slice(0, 27);
  return {
    sign,
    verify(s, sig) {
      const want = Buffer.from(sign(s));
      const got = Buffer.from(String(sig || ''));
      return want.length === got.length && crypto.timingSafeEqual(want, got);
    },
    encrypt(obj) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
      return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), body.toString('base64')].join('.');
    },
    // True when this key opens the sealed value (even one holding {}); false when it was sealed with another key.
    opens(str) {
      try {
        const [v, iv, tag, body] = String(str).split('.');
        if (v !== 'v1') return false;
        const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
        d.setAuthTag(Buffer.from(tag, 'base64'));
        Buffer.concat([d.update(Buffer.from(body, 'base64')), d.final()]);
        return true;
      } catch { return false; }
    },
    decrypt(str) {
      if (!str) return {};
      try {
        const [v, iv, tag, body] = String(str).split('.');
        if (v !== 'v1') return {};
        const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
        d.setAuthTag(Buffer.from(tag, 'base64'));
        return JSON.parse(Buffer.concat([d.update(Buffer.from(body, 'base64')), d.final()]).toString('utf8'));
      } catch {
        return {};
      }
    },
  };
}
