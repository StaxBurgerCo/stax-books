// Who may open Books. One owner password (kept only as a scrypt hash in BOOKS_OWNER_PASSWORD_HASH) and a
// signed session cookie. Books holds payroll and bank figures, so when it is hosted and this is not set
// up, every page stays shut. A sign-in through Workforce can replace this later without changing callers.

import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const SESSION_HOURS = 12;
const COOKIE = 'books_session';

/** For scripts/hash-password.mjs: the value to store in BOOKS_OWNER_PASSWORD_HASH. */
export function hashPassword(password, salt = randomBytes(16)) {
  if (typeof password !== 'string' || password.length < 12) throw new Error('Use a password of 12 or more characters.');
  return `scrypt:${salt.toString('hex')}:${scryptSync(password, salt, 32).toString('hex')}`;
}

export function passwordMatches(password, stored) {
  const [kind, salt, hash] = String(stored ?? '').split(':');
  if (kind !== 'scrypt' || !/^[0-9a-f]{32}$/.test(salt ?? '') || !/^[0-9a-f]{64}$/.test(hash ?? '') || typeof password !== 'string' || password.length > 500) return false;
  return timingSafeEqual(scryptSync(password, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'));
}

/**
 * @param {object} o
 * @param {string} [o.passwordHash]  BOOKS_OWNER_PASSWORD_HASH
 * @param {string} [o.key]           BOOKS_KEY (signs the session)
 * @param {boolean} o.hosted         true when Books is reachable from the internet
 */
export function createOwnerAccess({ passwordHash = '', key = '', hosted, now = () => Date.now() }) {
  const ready = Boolean(passwordHash && key);
  const secret = ready ? createHmac('sha256', key).update('books-session').digest() : null;
  const sign = (body) => createHmac('sha256', secret).update(body).digest('base64url');
  const attempts = new Map(); // address → [times]

  return {
    /** 'open' (local sample only), 'ready' (sign-in required) or 'shut' (hosted without a password or key). */
    state: ready ? 'ready' : hosted ? 'shut' : 'open',
    signedIn(request) {
      if (!ready) return !hosted;
      const raw = (request.headers.cookie ?? '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) ?? '';
      const [body, mac] = raw.split('.');
      if (!body || !mac) return false;
      const want = sign(body);
      if (mac.length !== want.length || !timingSafeEqual(Buffer.from(mac), Buffer.from(want))) return false;
      try { return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')).exp > now(); } catch { return false; }
    },
    /** Returns the Set-Cookie value, or null. Five wrong tries from one address lock it for 15 minutes. */
    signIn(password, address = 'unknown') {
      if (!ready) return null;
      const recent = (attempts.get(address) ?? []).filter((t) => t > now() - 15 * 60_000);
      if (recent.length >= 5) { const error = new Error('Too many tries. Wait 15 minutes.'); error.status = 429; throw error; }
      if (!passwordMatches(password, passwordHash)) { attempts.set(address, [...recent, now()]); return null; }
      attempts.delete(address);
      const body = Buffer.from(JSON.stringify({ exp: now() + SESSION_HOURS * 3600_000 })).toString('base64url');
      return `${COOKIE}=${body}.${sign(body)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_HOURS * 3600}${hosted ? '; Secure' : ''}`;
    },
    /** Asked again before anything sensitive (bank details). Counts against the same five-tries lock. */
    confirm(password, address = 'unknown') {
      if (!ready) return false;
      const recent = (attempts.get(address) ?? []).filter((t) => t > now() - 15 * 60_000);
      if (recent.length >= 5) { const error = new Error('Too many tries. Wait 15 minutes.'); error.status = 429; throw error; }
      if (passwordMatches(password, passwordHash)) return true;
      attempts.set(address, [...recent, now()]);
      return false;
    },
    signOut: () => `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${hosted ? '; Secure' : ''}`,
  };
}
