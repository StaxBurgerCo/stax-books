// The Books service: the dashboard, the owner sign-in, and the connect buttons for Xero and the two
// accounts mailboxes. The dashboard still works its numbers out from the made-up sample books; when the
// real links are trusted, only `loadBooks` changes.
//
// Hosted (BOOKS_PUBLIC_URL set, or running on Render) every page except /health needs the owner's
// sign-in, and stays shut until the owner password (BOOKS_OWNER_PASSWORD) and BOOKS_KEY are set. On a laptop with
// neither set it opens freely, with sample numbers only.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildSnapshot } from './snapshot.mjs';
import { loadSettings } from './guard.mjs';
import { openAudit } from './audit.mjs';
import { createOwnerAccess, hashPassword } from './owner-access.mjs';
import { sealedFile } from './sealed-file.mjs';
import { createXeroLink, openTokenStore, xeroSettings, STORES } from './xero-link.mjs';
import { createMailbox, storeMailboxes } from './mailbox.mjs';
import { openPayees } from './payees.mjs';
import { sampleBooks } from '../fixtures/sample.mjs';

const webDir = fileURLToPath(new URL('../web/', import.meta.url));
const STORE_NAME = { prospect: 'Prospect', grove: 'Golden Grove' };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Builds the Xero and mailbox connections from the settings. Either is null until its settings exist. */
export function createConnections({ env = process.env, fetcher = fetch, now = () => Date.now() } = {}) {
  const dataDir = env.BOOKS_DATA_DIR ?? './private';
  const publicUrl = (env.BOOKS_PUBLIC_URL ?? '').replace(/\/+$/, '');
  const key = env.BOOKS_KEY ?? '';
  let xero = null;
  let mail = null;
  if (key) {
    mkdirSync(dataDir, { recursive: true });
    const settings = xeroSettings({ ...env, ...(publicUrl && !env.BOOKS_XERO_REDIRECT_URI ? { BOOKS_XERO_REDIRECT_URI: `${publicUrl}/xero/callback` } : {}) });
    if (settings.clientId && settings.clientSecret) {
      xero = createXeroLink({ settings, tokens: openTokenStore({ path: env.BOOKS_XERO_DB ?? `${dataDir}/xero.sqlite`, key }), demoOnly: env.BOOKS_XERO_ALLOW_REAL !== 'yes', fetcher, now });
    }
    const config = { tenantId: (env.BOOKS_MAIL_TENANT_ID ?? '').trim(), clientId: (env.BOOKS_MAIL_CLIENT_ID ?? '').trim(), clientSecret: (env.BOOKS_MAIL_CLIENT_SECRET ?? '').trim(), redirectUri: `${publicUrl || 'http://localhost'}/mail/callback` };
    const boxes = storeMailboxes(env);
    if (config.tenantId && config.clientId && config.clientSecret && boxes.length) {
      mail = Object.fromEntries(boxes.map(({ store, mailbox }) => [store, createMailbox({ config, mailbox, store, shared: env.BOOKS_MAIL_SHARED === 'yes', allowSend: true, fetcher, now,
        tokens: sealedFile({ file: `${dataDir}/mail-${store}.sealed`, key }) })]));
    }
  }
  return { xero, mail };
}

export function createBooksServer({ env = process.env, loadBooks = () => sampleBooks(env.BOOKS_TODAY), audit = null, connections = null, fetcher = fetch, now = () => Date.now() } = {}) {
  const settings = loadSettings(env);
  const hosted = Boolean(env.BOOKS_PUBLIC_URL || env.RENDER);
  // The password can be given as a hash, or typed as it is into the host's secret settings (hashed here, never logged).
  const passwordHash = env.BOOKS_OWNER_PASSWORD_HASH || (env.BOOKS_OWNER_PASSWORD ? hashPassword(env.BOOKS_OWNER_PASSWORD) : '');
  const access = createOwnerAccess({ passwordHash, key: env.BOOKS_KEY, hosted, now });
  if (!audit) {
    if (hosted) mkdirSync(env.BOOKS_DATA_DIR ?? './private', { recursive: true });
    audit = openAudit(hosted ? `${env.BOOKS_DATA_DIR ?? './private'}/audit.sqlite` : ':memory:');
  }
  const { xero, mail } = connections ?? createConnections({ env, fetcher, now });
  const pendingMail = new Map(); // state → { store, verifier, expires }
  // The confirmed payee list needs the key (it is encrypted) and a real sign-in (the password is asked again).
  const payees = env.BOOKS_KEY && access.state === 'ready' ? openPayees({ file: `${env.BOOKS_DATA_DIR ?? './private'}/payees.sealed`, key: env.BOOKS_KEY }) : null;
  const addressOf = (req) => String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? 'unknown').split(',')[0].trim();

  const send = (res, status, body, type = 'application/json; charset=utf-8', headers = {}) => {
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', ...headers });
    res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
  };
  const page = (res, status, title, inner, headers) => send(res, status, shell(title, inner), 'text/html; charset=utf-8', headers);
  const redirect = (res, to, headers = {}) => { res.writeHead(303, { location: to, 'cache-control': 'no-store', ...headers }); res.end(); };
  const form = async (req) => {
    let text = '';
    for await (const chunk of req) { text += chunk; if (text.length > 4096) throw Object.assign(new Error('Too large'), { status: 413 }); }
    return new URLSearchParams(text);
  };
  // A form may only be posted from Books' own pages.
  const sameSite = (req) => {
    const origin = req.headers.origin;
    if (!origin) return req.headers['sec-fetch-site'] ? req.headers['sec-fetch-site'] === 'same-origin' : !hosted;
    try { return new URL(origin).host === req.headers.host; } catch { return false; }
  };

  function connectionsPage(note = '') {
    const row = (title, detail, connected, action) => `<div class="row"><div class="main"><b>${esc(title)}</b><span>${esc(detail)}</span></div>${connected ? '<span class="pill good">Connected</span>' : ''}${action}</div>`;
    const button = (href, label) => `<a class="btn" href="${href}">${label}</a>`;
    const off = (why) => `<div class="row"><div class="main"><span>${esc(why)}</span></div></div>`;
    const xeroRows = xero ? xero.status().stores.map((s) => row(`Xero · ${STORE_NAME[s.store]}`, s.connected ? `${s.organisation.name}${s.organisation.isDemo ? ' (demo company)' : ''}` : 'Not connected', s.connected, button(`xero/connect?store=${s.store}`, s.connected ? 'Reconnect' : 'Connect'))).join('')
      : off('Xero is not set up on the server yet (XERO_CLIENT_ID, XERO_CLIENT_SECRET, BOOKS_KEY).');
    const mailRows = mail ? Object.values(mail).map((m) => { const s = m.status(); return row(`Mailbox · ${STORE_NAME[m.store]}`, s.connected ? `${s.account ?? m.mailbox}` : `${m.mailbox} · not connected`, s.connected, button(`mail/connect?store=${m.store}`, s.connected ? 'Reconnect' : 'Connect')); }).join('')
      : off('The accounts mailboxes are not set up on the server yet (BOOKS_MAIL_CLIENT_ID, BOOKS_MAIL_TENANT_ID, BOOKS_MAIL_CLIENT_SECRET, BOOKS_MAIL_PROSPECT, BOOKS_MAIL_GROVE, BOOKS_KEY).');
    return `<h1>Connections</h1>${note ? `<p class="note">${esc(note)}</p>` : ''}
      <p class="sub">Mode: <b>${esc(settings.mode)}</b>. ${settings.mode === 'live' ? 'Books can write.' : 'Books only reads. Nothing is paid, posted or sent.'}</p>
      <div class="card">${xeroRows}</div><div class="card">${mailRows}</div>
      <p><a href="payees">Payees</a> · <a href="./">Back to the dashboard</a></p>`;
  }

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://books.local');
      const path = url.pathname.replace(/\/+$/, '') || '/';
      const get = req.method === 'GET';
      if (get && path === '/api/health' || get && path === '/health') return send(res, 200, { ok: true, mode: settings.mode });

      if (access.state === 'shut') return page(res, 503, 'Books is not set up', '<h1>Books is not set up yet</h1><p class="sub">The owner password and key have not been set on the server, so every page stays shut.</p>');
      if (path === '/login') {
        if (get) return page(res, 200, 'Sign in', loginForm());
        if (req.method === 'POST') {
          if (!sameSite(req)) return page(res, 403, 'Sign in', loginForm('That did not come from this page. Try again.'));
          const address = addressOf(req);
          let cookie = null;
          try { cookie = access.signIn((await form(req)).get('password') ?? '', address); }
          catch (error) { return page(res, error.status ?? 400, 'Sign in', loginForm(error.message)); }
          audit.record({ action: cookie ? 'owner-signed-in' : 'owner-sign-in-refused', mode: settings.mode, actor: 'owner' });
          return cookie ? redirect(res, './', { 'set-cookie': cookie }) : page(res, 401, 'Sign in', loginForm('That password is not right.'));
        }
      }
      if (!access.signedIn(req)) return get && !path.startsWith('/api/') ? redirect(res, `${'../'.repeat(path.split('/').length - 2)}login`) : send(res, 401, { error: 'Sign in first.' });
      if (req.method === 'POST' && path === '/logout') return sameSite(req) ? redirect(res, 'login', { 'set-cookie': access.signOut() }) : send(res, 403, { error: 'Not allowed.' });

      if (get && path === '/') return send(res, 200, await readFile(`${webDir}dashboard.html`, 'utf8'), 'text/html; charset=utf-8');
      if (get && path === '/api/dashboard') return send(res, 200, buildSnapshot(await loadBooks(), settings));
      if (req.method === 'POST' && path === '/api/pause') {
        // Without a sign-in (a laptop, sample numbers) the switch only works in test mode.
        if (!sameSite(req) || (access.state !== 'ready' && settings.mode !== 'test')) return send(res, 403, { error: 'Not allowed.' });
        settings.paused = !settings.paused;
        audit.record({ action: settings.paused ? 'paused' : 'resumed', mode: settings.mode, actor: 'owner' });
        return send(res, 200, { paused: settings.paused });
      }

      if (path === '/payees' || path === '/payees/remove') {
        if (!payees) return page(res, 503, 'Payees', '<h1>Payees</h1><p class="sub">The payee list needs the owner sign-in and key to be set up on the server.</p><p><a href="./">Back to the dashboard</a></p>');
        if (get && path === '/payees') return page(res, 200, 'Payees', payeesPage(payees.list(), url.searchParams.get('note') ?? ''));
        if (req.method === 'POST') {
          if (!sameSite(req)) return send(res, 403, { error: 'Not allowed.' });
          const body = await form(req);
          const done = (note) => redirect(res, `${path === '/payees' ? '' : '../'}payees?note=${encodeURIComponent(note)}`);
          let ok = false;
          try { ok = access.confirm(body.get('password') ?? '', addressOf(req)); } catch (error) { return done(error.message); }
          if (!ok) { audit.record({ action: 'payee-change-refused', mode: settings.mode, actor: 'owner' }); return done('That password is not right. Nothing was changed.'); }
          try {
            if (path === '/payees/remove') {
              const gone = payees.remove(body.get('supplierId') ?? '');
              if (gone) audit.record({ action: 'payee-removed', mode: settings.mode, actor: 'owner', detail: { supplier: gone.name, was: gone.was } });
              return done(gone ? `${gone.name} was removed. Books will not pay them.` : 'That supplier was not on the list.');
            }
            const saved = payees.confirm({ supplierId: body.get('supplierId'), name: body.get('name'), bsb: body.get('bsb'), accountNumber: body.get('accountNumber'), accountName: body.get('accountName') }, new Date(now()).toISOString());
            audit.record({ action: saved.added ? 'payee-added' : saved.changed ? 'payee-bank-changed' : 'payee-confirmed', mode: settings.mode, actor: 'owner', detail: { supplier: saved.name, was: saved.was, now: saved.now } });
            return done(`${saved.name} is confirmed, paying to ${saved.now}.`);
          } catch (error) { return done(error.message); }
        }
      }
      if (get && path === '/connections') return page(res, 200, 'Connections', connectionsPage(url.searchParams.get('note') ?? ''));
      const back = (note) => redirect(res, `../connections?note=${encodeURIComponent(note)}`);

      if (get && path === '/xero/connect') {
        if (!xero) return back('Xero is not set up on the server yet.');
        const store = url.searchParams.get('store');
        if (!STORES.includes(store)) return back('Choose Prospect or Golden Grove.');
        audit.record({ store, action: 'xero-connect-started', mode: settings.mode, actor: 'owner' });
        return redirect(res, xero.start(store).url);
      }
      if (get && path === '/xero/callback') {
        if (!xero) return back('Xero is not set up on the server yet.');
        if (url.searchParams.get('error')) return back(`Xero did not connect: ${url.searchParams.get('error')}.`);
        try {
          const done = await xero.finish({ state: url.searchParams.get('state'), code: url.searchParams.get('code') });
          audit.record({ store: done.store, action: 'xero-connected', mode: settings.mode, actor: 'owner', detail: { organisation: done.organisation.name, demo: done.organisation.isDemo } });
          return back(`${STORE_NAME[done.store]} is connected to "${done.organisation.name}"${done.organisation.isDemo ? ' (demo company)' : ''}.`);
        } catch (error) { return back(error.message); }
      }

      if (get && path === '/mail/connect') {
        const box = mail?.[url.searchParams.get('store')];
        if (!box) return back(mail ? 'Choose Prospect or Golden Grove.' : 'The accounts mailboxes are not set up on the server yet.');
        const start = box.signInUrl();
        for (const [state, p] of pendingMail) if (p.expires < now()) pendingMail.delete(state);
        pendingMail.set(start.state, { store: box.store, verifier: start.verifier, expires: now() + 600_000 });
        audit.record({ store: box.store, action: 'mailbox-connect-started', mode: settings.mode, actor: 'owner' });
        return redirect(res, start.url);
      }
      if (get && path === '/mail/callback') {
        if (url.searchParams.get('error')) return back('Microsoft did not connect the mailbox.');
        const pending = pendingMail.get(url.searchParams.get('state') ?? '');
        pendingMail.delete(url.searchParams.get('state') ?? '');
        if (!pending || pending.expires < now() || !mail?.[pending.store]) return back('This connection attempt ran out or was already used. Start again.');
        try {
          const done = await mail[pending.store].completeSignIn({ code: url.searchParams.get('code'), verifier: pending.verifier });
          audit.record({ store: pending.store, action: 'mailbox-connected', mode: settings.mode, actor: 'owner', detail: { account: done.account } });
          return back(`${STORE_NAME[pending.store]} mailbox is connected (${done.account}).`);
        } catch (error) { return back(error.message); }
      }
      return send(res, 404, { error: 'Not found' });
    } catch (error) {
      return send(res, error.status ?? 500, { error: 'Books could not work this out', detail: String(error?.message ?? error) });
    }
  });
}

const payeesPage = (list, note) => `<h1>Payees</h1>${note ? `<p class="note">${esc(note)}</p>` : ''}
  <p class="sub">Books pays a supplier only from this list. Nothing on an invoice or in an email can add to it or change it.</p>
  <div class="card">${list.map((p) => `<div class="row"><div class="main"><b>${esc(p.name)}</b><span>${esc(p.accountName)} · ${esc(p.bsb)} ${esc(p.accountEnding)}${p.changes ? ` · changed ${p.changes} time${p.changes === 1 ? '' : 's'}` : ''}</span></div>
    <form method="post" action="payees/remove" class="inline"><input type="hidden" name="supplierId" value="${esc(p.supplierId)}"><input name="password" type="password" placeholder="Password" autocomplete="current-password" required aria-label="Owner password"><button class="btn" type="submit">Remove</button></form></div>`).join('') || '<div class="row"><div class="main"><span>No suppliers confirmed yet.</span></div></div>'}</div>
  <form method="post" action="payees" class="card"><b>Add or change a supplier</b>
    <label for="sid">Supplier code (as in Workforce)</label><input id="sid" name="supplierId" required maxlength="80" autocapitalize="off">
    <label for="sn">Supplier name</label><input id="sn" name="name" required maxlength="120">
    <label for="an">Account name</label><input id="an" name="accountName" required maxlength="32">
    <label for="bsb">BSB</label><input id="bsb" name="bsb" required inputmode="numeric" maxlength="7" placeholder="000-000">
    <label for="acc">Account number</label><input id="acc" name="accountNumber" required inputmode="numeric" maxlength="11">
    <label for="pw">Your password again</label><input id="pw" name="password" type="password" autocomplete="current-password" required>
    <button class="btn primary" type="submit">Confirm payee</button></form>
  <p><a href="connections">Connections</a> · <a href="./">Back to the dashboard</a></p>`;

const loginForm = (problem = '') => `<h1>Stax Books</h1>${problem ? `<p class="note">${esc(problem)}</p>` : ''}
  <form method="post" action="login" class="card"><label for="p">Owner password</label><input id="p" name="password" type="password" autocomplete="current-password" required autofocus><button class="btn primary" type="submit">Sign in</button></form>`;

const shell = (title, inner) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)} · Stax Books</title><style>
  body { margin: 0; background: #0f0f0f; color: #f2f2f2; font: 16px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 560px; margin: 0 auto; padding: 24px 16px 48px; }
  h1 { font-size: 24px; margin: 8px 0 12px; } .sub { color: #a9a9a9; } a { color: #f0c330; }
  .card { background: #171717; border: 1px solid #2c2c2c; border-radius: 16px; padding: 4px 16px; margin: 14px 0; }
  form.card { padding: 16px; display: grid; gap: 10px; }
  .row { display: flex; align-items: center; gap: 12px; min-height: 60px; padding: 8px 0; border-top: 1px solid #262626; } .row:first-child { border-top: 0; }
  .main { flex: 1; min-width: 0; } .main b { display: block; } .main span { color: #a9a9a9; font-size: 14px; overflow-wrap: anywhere; }
  .pill { font-size: 11px; font-weight: 600; border-radius: 999px; padding: 2px 8px; border: 1px solid currentColor; } .good { color: #34b25f; }
  .btn { display: inline-block; min-height: 44px; line-height: 44px; padding: 0 16px; border-radius: 12px; border: 1px solid #3a3a3a; background: #1e1e1e; color: #f2f2f2; text-decoration: none; font: inherit; font-weight: 600; cursor: pointer; }
  .btn.primary { background: #f0c330; color: #111; border-color: #f0c330; }
  input { min-height: 44px; border-radius: 12px; border: 1px solid #3a3a3a; background: #101010; color: inherit; padding: 0 12px; font: inherit; }
  form.inline { display: flex; gap: 8px; flex: none; } form.inline input { width: 110px; } label { color: #a9a9a9; font-size: 14px; }
  .note { background: #1d1a10; border: 1px solid #5a4a12; border-radius: 12px; padding: 10px 12px; }
</style></head><body><main>${inner}</main></body></html>`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 8787);
  const host = process.env.BOOKS_BIND ?? (process.env.RENDER ? '0.0.0.0' : '127.0.0.1');
  createBooksServer().listen(port, host, () => console.log(`Stax Books on http://${host}:${port} (mode ${loadSettings().mode})`));
}
