// Connecting a store to its Xero organisation, and keeping the sign-in alive.
//
// One connection per store (Prospect and Golden Grove are separate organisations). The permissions
// asked for are look-only: with them Xero itself refuses any change, whatever Books sends.
// Sign-ins are kept encrypted (AES-256-GCM) in a small node:sqlite file; the key comes from the
// environment and is never stored beside them.
//
// Flow: start(store) gives an address to open; Xero sends the person back with a code;
// finish({ state, code }) swaps it for a sign-in, finds which organisation was just approved,
// and saves it for that store. accessToken(store) renews the sign-in when it is about to run out.

import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const AUTHORISE_URL = 'https://login.xero.com/identity/connect/authorize';
const TOKEN_URL = 'https://identity.xero.com/connect/token';
const CONNECTIONS_URL = 'https://api.xero.com/connections';
const ORGANISATION_URL = 'https://api.xero.com/api.xro/2.0/Organisation';

export const STORES = ['prospect', 'grove'];

// Look-only permissions for the setup audit. A Xero app made after 2 March 2026 is given each
// permission one by one (the old broad ones are refused), so these are the narrow names.
// BOOKS_XERO_SCOPES replaces the list without a code change if Xero renames one.
export const XERO_READ_SCOPES = [
  'offline_access',
  'accounting.settings.read',
  'accounting.contacts.read',
  'accounting.invoices.read',
  'accounting.payments.read',
  'accounting.banktransactions.read',
  'accounting.manualjournals.read',
  'accounting.reports.profitandloss.read',
  'accounting.reports.trialbalance.read',
  // Look-only payroll, for the pay run check, super due and leave owed (docs/payroll.md).
  'payroll.payruns.read',
  'payroll.payslip.read',
  'payroll.employees.read',
  'payroll.settings.read',
];

export function xeroSettings(env = process.env) {
  const scopes = (env.BOOKS_XERO_SCOPES ?? '').split(/[\s,]+/).filter(Boolean);
  const list = scopes.length ? scopes : XERO_READ_SCOPES;
  const writes = list.filter((s) => s !== 'offline_access' && !/^(openid|profile|email)$/.test(s) && !s.endsWith('.read'));
  if (writes.length && (env.BOOKS_MODE ?? 'test').toLowerCase() !== 'live') throw new Error(`Only look-only Xero permissions are allowed unless BOOKS_MODE is live: ${writes.join(', ')}`);
  return {
    clientId: (env.BOOKS_XERO_CLIENT_ID ?? env.XERO_CLIENT_ID ?? '').trim(),
    clientSecret: (env.BOOKS_XERO_CLIENT_SECRET ?? env.XERO_CLIENT_SECRET ?? '').trim(),
    redirectUri: (env.BOOKS_XERO_REDIRECT_URI ?? 'https://books.staxburger.co/xero/callback').trim(),
    scopes: list,
    readOnly: writes.length === 0,
  };
}

function keyBytes(key) {
  const text = String(key ?? '').trim();
  const bytes = /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, 'hex') : Buffer.from(text, 'base64');
  if (bytes.length !== 32) throw new Error('BOOKS_KEY must be 32 random bytes, written as 64 hex characters or as base64.');
  return bytes;
}

/** Where sign-ins are kept. `key` is BOOKS_KEY. Losing the key only means connecting Xero again. */
export function openTokenStore({ path = ':memory:', key }) {
  const secret = keyBytes(key);
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS xero_link (store TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, organisation TEXT NOT NULL, sealed TEXT NOT NULL, connected_at TEXT NOT NULL, renewed_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS xero_pending (state_hash TEXT PRIMARY KEY, store TEXT NOT NULL, expires INTEGER NOT NULL);
  `);
  const seal = (value) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', secret, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), body].map((b) => b.toString('base64')).join('.');
  };
  const open = (sealed) => {
    const [iv, tag, body] = String(sealed).split('.').map((s) => Buffer.from(s, 'base64'));
    const decipher = createDecipheriv('aes-256-gcm', secret, iv);
    decipher.setAuthTag(tag);
    try { return JSON.parse(Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')); } catch { throw new Error('The saved Xero sign-in cannot be opened with this BOOKS_KEY. Connect Xero again.'); }
  };
  const hash = (state) => createHash('sha256').update(state).digest('hex');
  return {
    db,
    get(store) {
      const row = db.prepare('SELECT * FROM xero_link WHERE store = ?').get(store);
      return row ? { store, tenantId: row.tenant_id, organisation: JSON.parse(row.organisation), tokens: open(row.sealed), connectedAt: row.connected_at, renewedAt: row.renewed_at } : null;
    },
    /** What is connected, with nothing secret in it. */
    list() {
      return db.prepare('SELECT store, tenant_id, organisation, connected_at, renewed_at FROM xero_link ORDER BY store').all()
        .map((r) => ({ store: r.store, tenantId: r.tenant_id, organisation: JSON.parse(r.organisation), connectedAt: r.connected_at, renewedAt: r.renewed_at }));
    },
    save({ store, tenantId, organisation, tokens, at }) {
      db.prepare(`INSERT INTO xero_link (store, tenant_id, organisation, sealed, connected_at, renewed_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(store) DO UPDATE SET tenant_id = excluded.tenant_id, organisation = excluded.organisation, sealed = excluded.sealed, connected_at = excluded.connected_at, renewed_at = excluded.renewed_at`)
        .run(store, tenantId, JSON.stringify(organisation), seal(tokens), at, at);
    },
    renew(store, tokens, at) { db.prepare('UPDATE xero_link SET sealed = ?, renewed_at = ? WHERE store = ?').run(seal(tokens), at, store); },
    forget(store) { db.prepare('DELETE FROM xero_link WHERE store = ?').run(store); },
    addPending(state, store, expires) { db.prepare('INSERT INTO xero_pending (state_hash, store, expires) VALUES (?, ?, ?)').run(hash(state), store, expires); },
    /** A state works once. */
    takePending(state, now) {
      const row = db.prepare('SELECT store, expires FROM xero_pending WHERE state_hash = ?').get(hash(state));
      db.prepare('DELETE FROM xero_pending WHERE state_hash = ? OR expires < ?').run(hash(state), now);
      return row && row.expires >= now ? row.store : null;
    },
  };
}

const claims = (jwt) => { try { return JSON.parse(Buffer.from(String(jwt).split('.')[1], 'base64url').toString('utf8')); } catch { return {}; } };
const sameAbn = (a, b) => String(a ?? '').replace(/\D/g, '') === String(b ?? '').replace(/\D/g, '');

/**
 * @param {object} o
 * @param {object} o.settings  from xeroSettings
 * @param {object} o.tokens    from openTokenStore
 * @param {object} [o.expected] { prospect: { legalName, abn }, grove: {...} } as Zaynn confirmed them; when given, a connection to any other organisation is refused
 * @param {boolean} [o.demoOnly] only Xero's demo company may be connected (the default until the real connection is approved)
 */
export function createXeroLink({ settings, tokens, expected = {}, demoOnly = true, fetcher = fetch, now = () => Date.now() }) {
  const configured = () => { if (!settings.clientId || !settings.clientSecret) throw new Error('The Xero app’s client ID and secret are not set (XERO_CLIENT_ID, XERO_CLIENT_SECRET).'); };
  const renewing = new Map();

  async function tokenRequest(params) {
    const response = await fetcher(TOKEN_URL, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { authorization: `Basic ${Buffer.from(`${settings.clientId}:${settings.clientSecret}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const why = { invalid_client: 'Xero rejected the client ID or secret.', invalid_grant: params.grant_type === 'refresh_token' ? 'The Xero sign-in has run out or was removed. Connect Xero again.' : 'The code from Xero ran out or was already used. Start the connection again.', invalid_scope: 'Xero rejected one of the permissions asked for.', unauthorized_client: 'The Xero app must be a Web app (auth code).' }[body?.error] ?? `Xero would not sign in (${response.status}).`;
      const error = new Error(why); error.code = body?.error ?? null; throw error;
    }
    if (!body.access_token || !body.refresh_token) throw new Error('Xero returned an incomplete sign-in.');
    return { accessToken: body.access_token, refreshToken: body.refresh_token, expiresAt: now() + (Number(body.expires_in) || 1800) * 1000, scope: typeof body.scope === 'string' ? body.scope : '' };
  }
  const apiGet = async (url, accessToken, tenantId) => {
    const response = await fetcher(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(30000), headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json', ...(tenantId ? { 'xero-tenant-id': tenantId } : {}) } });
    if (!response.ok) throw new Error(`Xero answered ${response.status} for ${new URL(url).pathname}.`);
    return response.json();
  };

  return {
    /** The address to open to approve the connection for one store. Good for 10 minutes unless told otherwise (a day at most). */
    start(store, { minutes = 10 } = {}) {
      configured();
      if (!STORES.includes(store)) throw new Error('Choose prospect or grove.');
      const state = randomBytes(24).toString('base64url');
      if (!(minutes >= 1 && minutes <= 1440)) throw new Error('A connect link lasts between 1 minute and a day.');
      tokens.addPending(state, store, now() + minutes * 60_000);
      const url = new URL(AUTHORISE_URL);
      url.search = new URLSearchParams({ response_type: 'code', client_id: settings.clientId, redirect_uri: settings.redirectUri, scope: settings.scopes.join(' '), state }).toString();
      return { url: url.href, state };
    },

    /**
     * Finish after Xero sends the person back. Give either { state, code } or the whole address
     * they landed on as `returned`. `tenantId` is only needed when more than one organisation
     * was approved in the same go.
     */
    async finish({ state, code, returned, tenantId = null }) {
      configured();
      if (returned) {
        const back = new URL(returned);
        if (back.searchParams.get('error')) throw new Error(`Xero did not connect: ${back.searchParams.get('error')}.`);
        state = back.searchParams.get('state'); code = back.searchParams.get('code');
      }
      if (!state || !code) throw new Error('The address from Xero is missing its code.');
      const store = tokens.takePending(state, now());
      if (!store) throw new Error('This connection attempt ran out or was already used. Start again.');

      const signIn = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: settings.redirectUri });
      const granted = new Set(signIn.scope.split(' ').filter(Boolean));
      const missing = signIn.scope ? settings.scopes.filter((s) => !granted.has(s)) : [];
      if (missing.length) throw new Error(`Xero did not grant: ${missing.join(', ')}.`);

      // Which organisation was approved just now: the ones stamped with this sign-in's event.
      const event = claims(signIn.accessToken).authentication_event_id ?? null;
      const connections = (await apiGet(CONNECTIONS_URL, signIn.accessToken)).filter((c) => c.tenantType === 'ORGANISATION');
      let fresh = connections.filter((c) => event && c.authEventId === event);
      if (tenantId) fresh = connections.filter((c) => c.tenantId === tenantId);
      const describe = async (c) => {
        const o = (await apiGet(ORGANISATION_URL, signIn.accessToken, c.tenantId))?.Organisations?.[0];
        return o ? { name: o.Name ?? c.tenantName ?? null, legalName: o.LegalName ?? null, abn: o.TaxNumber || o.RegistrationNumber || null, isDemo: Boolean(o.IsDemoCompany), country: o.CountryCode ?? null } : null;
      };
      let chosen = fresh.length === 1 ? fresh[0] : null;
      let organisation = chosen ? await describe(chosen) : null;
      if (!chosen) {
        // Organisations that were already connected to this app are not stamped again, and Xero ticks them all.
        // So work out which one is this store's: the demo company while only that is allowed, else the one
        // recorded for the store, else the only one whose name carries the store's name. Never a guess between two.
        const pool = [];
        for (const c of (fresh.length ? fresh : connections).slice(0, 10)) { const o = await describe(c); if (o) pool.push({ c, o }); }
        const want = expected[store];
        const words = { prospect: ['prospect'], grove: ['golden grove', 'grove'] }[store] ?? [store];
        const named = (o) => words.some((w) => `${o.name ?? ''} ${o.legalName ?? ''}`.toLowerCase().includes(w));
        const fits = demoOnly ? pool.filter((x) => x.o.isDemo)
          : want ? pool.filter((x) => String(want.legalName).trim().toLowerCase() === String(x.o.legalName).trim().toLowerCase() && sameAbn(want.abn, x.o.abn))
          : pool.filter((x) => !x.o.isDemo && named(x.o));
        if (fits.length !== 1) {
          const error = new Error(demoOnly && !fits.length ? "Only Xero's demo company may be connected until the real connection is approved, and it was not among the organisations ticked."
            : `Could not tell which Xero organisation is ${store === 'grove' ? 'Golden Grove' : store === 'prospect' ? 'Prospect' : store}. On Xero's screen, tick only that one.`);
          error.choices = pool.map((x) => ({ tenantId: x.c.tenantId, name: x.o.name }));
          throw error;
        }
        chosen = fits[0].c; organisation = fits[0].o;
      }
      if (!organisation) throw new Error('Xero did not say which organisation this is.');

      if (demoOnly && !organisation.isDemo) throw new Error(`"${organisation.name}" is a real organisation. Only Xero's demo company may be connected until the real connection is approved.`);
      const want = expected[store];
      if (!organisation.isDemo && want && !(String(want.legalName).trim().toLowerCase() === String(organisation.legalName).trim().toLowerCase() && sameAbn(want.abn, organisation.abn))) {
        throw new Error(`"${organisation.name}" is not the organisation recorded for ${store}.`);
      }
      const other = tokens.list().find((l) => l.store !== store && l.tenantId === chosen.tenantId);
      if (other && !organisation.isDemo) throw new Error(`"${organisation.name}" is already connected as ${other.store}. Each store has its own Xero organisation.`);

      tokens.save({ store, tenantId: chosen.tenantId, organisation, tokens: signIn, at: new Date(now()).toISOString() });
      return { store, tenantId: chosen.tenantId, organisation, scopes: [...granted] };
    },

    /** A working access token for a store, renewed when it has under a minute left. One renewal at a time per store. */
    async accessToken(store) {
      configured();
      if (renewing.has(store)) return renewing.get(store);
      const saved = tokens.get(store);
      if (!saved) throw new Error(`${store} is not connected to Xero.`);
      if (saved.tokens.expiresAt > now() + 60_000) return saved.tokens.accessToken;
      const job = (async () => {
        try {
          const next = await tokenRequest({ grant_type: 'refresh_token', refresh_token: saved.tokens.refreshToken });
          if (!next.scope) next.scope = saved.tokens.scope;
          tokens.renew(store, next, new Date(now()).toISOString()); // Xero replaces the refresh token each time: save before use
          return next.accessToken;
        } finally { renewing.delete(store); }
      })();
      renewing.set(store, job);
      return job;
    },

    /** For createXero: { store, tenantId, expected, getAccessToken }. */
    linkFor(store) {
      const saved = tokens.get(store);
      if (!saved) throw new Error(`${store} is not connected to Xero.`);
      return { store, tenantId: saved.tenantId, expected: { legalName: saved.organisation.legalName, abn: saved.organisation.abn }, getAccessToken: () => this.accessToken(store) };
    },

    status() {
      const linked = tokens.list();
      return { configured: Boolean(settings.clientId && settings.clientSecret), readOnly: settings.readOnly, redirectUri: settings.redirectUri, scopes: settings.scopes,
        stores: STORES.map((store) => { const l = linked.find((x) => x.store === store); return l ? { store, connected: true, organisation: l.organisation, connectedAt: l.connectedAt, renewedAt: l.renewedAt } : { store, connected: false }; }) };
    },
  };
}
