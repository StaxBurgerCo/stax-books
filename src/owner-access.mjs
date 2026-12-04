// Who may open Books. One owner password (kept only as a scrypt hash in BOOKS_OWNER_PASSWORD_HASH) and a
// signed session cookie. Books holds payroll and bank figures, so when it is hosted and this is not set
// up, every page stays shut. A sign-in through Workforce can replace this later without changing callers.

import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

// Zaynn, 4 Dec 2026: stay signed in for 30 days, and each day of use starts the 30 days again. Bank details still ask for the password.
const SESSION_HOURS = 30 * 24, RENEW_AFTER_HOURS = 24;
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
  // The address comes from a header the caller can set, so a guesser could give a new one each try and never be
  // locked. Wrong tries are therefore also counted across every address: past ALL_TRIES in 15 minutes, sign-in is
  // shut for everyone until the window passes. Checked before the password is hashed, so a flood costs nothing.
  let everyone = [];
  const WINDOW = 15 * 60_000, TRIES = 5, ALL_TRIES = 30, MAX_ADDRESSES = 5000;
  const tooMany = () => { const error = new Error('Too many tries. Wait 15 minutes.'); error.status = 429; return error; };
  /** Throws when this address, or everyone together, has used up the tries. Returns the address's recent wrong tries. */
  const allowed = (address) => {
    const since = now() - WINDOW;
    everyone = everyone.filter((t) => t > since);
    const recent = (attempts.get(address) ?? []).filter((t) => t > since);
    if (recent.length >= TRIES || everyone.length >= ALL_TRIES) throw tooMany();
    return recent;
  };
  const wrong = (address, recent) => {
    everyone.push(now());
    if (attempts.size >= MAX_ADDRESSES) { const since = now() - WINDOW; for (const [a, times] of attempts) if (!times.some((t) => t > since)) attempts.delete(a); if (attempts.size >= MAX_ADDRESSES) attempts.clear(); }
    attempts.set(address, [...recent, now()]);
  };

  const cookieFor = () => {
    const body = Buffer.from(JSON.stringify({ exp: now() + SESSION_HOURS * 3600_000 })).toString('base64url');
    return `${COOKIE}=${body}.${sign(body)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_HOURS * 3600}${hosted ? '; Secure' : ''}`;
  };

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
    /** A fresh Set-Cookie for a signed-in request whose session is more than a day old, else null. */
    renew(request) {
      if (!ready || !this.signedIn(request)) return null;
      const raw = (request.headers.cookie ?? '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`)).slice(COOKIE.length + 1);
      const { exp } = JSON.parse(Buffer.from(raw.split('.')[0], 'base64url').toString('utf8'));
      return exp - now() < (SESSION_HOURS - RENEW_AFTER_HOURS) * 3600_000 ? cookieFor() : null;
    },
    /** Returns the Set-Cookie value, or null. Five wrong tries from one address lock it for 15 minutes, and 30 from anywhere lock sign-in for everyone. */
    signIn(password, address = 'unknown') {
      if (!ready) return null;
      const recent = allowed(address);
      if (!passwordMatches(password, passwordHash)) { wrong(address, recent); return null; }
      attempts.delete(address);
      return cookieFor();
    },
    /** Asked again before anything sensitive (bank details). Counts against the same five-tries lock. */
    confirm(password, address = 'unknown') {
      if (!ready) return false;
      const recent = allowed(address);
      if (passwordMatches(password, passwordHash)) return true;
      wrong(address, recent);
      return false;
    },
    signOut: () => `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${hosted ? '; Secure' : ''}`,
  };
}
