import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBooksServer } from '../src/server.mjs';
import { createOwnerAccess, hashPassword, passwordMatches } from '../src/owner-access.mjs';
import { sealedFile } from '../src/sealed-file.mjs';

// Made-up password, key, ids and addresses.
const PASSWORD = 'a made up owner password';
const KEY = 'ab'.repeat(32);
const HASH = hashPassword(PASSWORD);
const hostedEnv = () => ({ BOOKS_TODAY: '2026-11-28', BOOKS_PUBLIC_URL: 'https://books.example', BOOKS_OWNER_PASSWORD_HASH: HASH, BOOKS_KEY: KEY, BOOKS_DATA_DIR: mkdtempSync(join(tmpdir(), 'books-')),
  XERO_CLIENT_ID: 'xero-client', XERO_CLIENT_SECRET: 'xero-secret', BOOKS_MAIL_TENANT_ID: '11111111-1111-1111-1111-111111111111', BOOKS_MAIL_CLIENT_ID: '22222222-2222-2222-2222-222222222222', BOOKS_MAIL_CLIENT_SECRET: 'mail-secret-value-1234', BOOKS_MAIL_PROSPECT: 'prospect.accounts@example.com', BOOKS_MAIL_GROVE: 'gg.accounts@example.com' });
async function running(options, run) {
  const server = createBooksServer(options);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await run(base); } finally { server.close(); }
}
const signIn = async (base, password = PASSWORD) => fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base }, body: new URLSearchParams({ password }) });
const cookieOf = (response) => response.headers.get('set-cookie').split(';')[0];

test('owner access: the password is kept only as a hash, and a session cannot be forged', () => {
  assert.match(HASH, /^scrypt:[0-9a-f]{32}:[0-9a-f]{64}$/);
  assert.equal(passwordMatches(PASSWORD, HASH), true);
  assert.equal(passwordMatches('wrong', HASH), false);
  assert.throws(() => hashPassword('short'));
  let clock = 1_000_000;
  const access = createOwnerAccess({ passwordHash: HASH, key: KEY, hosted: true, now: () => clock });
  const cookie = access.signIn(PASSWORD).split(';')[0];
  assert.equal(access.signedIn({ headers: { cookie } }), true);
  assert.equal(access.signedIn({ headers: { cookie: `${cookie}x` } }), false);
  assert.equal(access.signedIn({ headers: {} }), false);
  assert.equal(createOwnerAccess({ passwordHash: HASH, key: 'cd'.repeat(32), hosted: true }).signedIn({ headers: { cookie } }), false);
  clock += 31 * 24 * 3600_000;
  assert.equal(access.signedIn({ headers: { cookie } }), false); // ran out
  for (let i = 0; i < 5; i++) assert.equal(access.signIn('wrong', '1.2.3.4'), null);
  assert.throws(() => access.signIn(PASSWORD, '1.2.3.4'), (e) => e.status === 429);
  assert.equal(createOwnerAccess({ hosted: true }).state, 'shut');
  assert.equal(createOwnerAccess({ hosted: false }).state, 'open');
});

test('sealed file: a sign-in is unreadable on disk and without the key', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'books-')), 'x.sealed');
  const box = sealedFile({ file, key: KEY });
  assert.equal(box.load(), null);
  box.save({ refreshToken: 'made-up-refresh' });
  assert.deepEqual(box.load(), { refreshToken: 'made-up-refresh' });
  assert.throws(() => sealedFile({ file, key: 'cd'.repeat(32) }).load(), /Connect it again/);
  box.save(null);
  assert.equal(box.load(), null);
  assert.throws(() => sealedFile({ file, key: 'short' }));
});

test('server: hosted without a password every page is shut, only the health check answers', async () => {
  await running({ env: { BOOKS_PUBLIC_URL: 'https://books.example' } }, async (base) => {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    for (const path of ['/', '/api/dashboard', '/connections', '/login', '/xero/callback?code=x&state=y']) assert.equal((await fetch(`${base}${path}`)).status, 503, path);
  });
});

test('server: hosted, nothing opens without the owner sign-in', async () => {
  await running({ env: hostedEnv() }, async (base) => {
    assert.equal((await fetch(`${base}/api/dashboard`)).status, 401);
    const bounced = await fetch(`${base}/`, { redirect: 'manual' });
    assert.equal(bounced.status, 303);
    assert.equal(bounced.headers.get('location'), 'login');
    assert.equal((await fetch(`${base}/xero/connect?store=prospect`, { redirect: 'manual' })).headers.get('location'), '../login');
    assert.equal((await signIn(base, 'not the password')).status, 401);
    assert.equal((await fetch(`${base}/login`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://elsewhere.example' }, body: new URLSearchParams({ password: PASSWORD }) })).status, 403);

    // A real browser can send "Origin: null" on a form post; its own Sec-Fetch-Site then decides.
    const form = (extra) => fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'null', ...extra }, body: new URLSearchParams({ password: PASSWORD }) });
    assert.equal((await form({ 'sec-fetch-site': 'same-origin' })).status, 303);
    assert.equal((await form({ 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await form({})).status, 403);
    assert.equal((await fetch(`${base}/login`)).headers.get('referrer-policy'), 'same-origin');

    const ok = await signIn(base);
    assert.equal(ok.status, 303);
    assert.match(ok.headers.get('set-cookie'), /HttpOnly; SameSite=Lax; Max-Age=2592000; Secure$/);
    const cookie = cookieOf(ok);
    assert.equal((await fetch(`${base}/api/dashboard`, { headers: { cookie } })).status, 200);
    assert.equal((await fetch(`${base}/api/pause`, { method: 'POST', headers: { cookie, origin: 'https://elsewhere.example' } })).status, 403);
    assert.equal((await (await fetch(`${base}/api/pause`, { method: 'POST', headers: { cookie, origin: base } })).json()).paused, true);
  });
});

test('server: the connect buttons send the owner to Xero and Microsoft, and a made-up return is refused', async () => {
  const calls = [];
  const fetcher = async (url, init) => { calls.push([init?.method ?? 'GET', String(url)]); return Response.json({ error: 'invalid_grant' }, { status: 400 }); };
  await running({ env: hostedEnv(), fetcher }, async (base) => {
    const cookie = cookieOf(await signIn(base));
    const page = await (await fetch(`${base}/connections`, { headers: { cookie } })).text();
    for (const text of ['Xero', 'Accounts mailboxes', 'Golden Grove', 'Not connected', 'gg.accounts@example.com', 'Books only reads']) assert.ok(page.includes(text), text);

    const toXero = new URL((await fetch(`${base}/xero/connect?store=grove`, { headers: { cookie }, redirect: 'manual' })).headers.get('location'));
    assert.equal(toXero.origin, 'https://login.xero.com');
    assert.equal(toXero.searchParams.get('redirect_uri'), 'https://books.example/xero/callback');
    assert.ok(toXero.searchParams.get('scope').split(' ').every((s) => s === 'offline_access' || s.endsWith('.read')));

    const toMicrosoft = new URL((await fetch(`${base}/mail/connect?store=prospect`, { headers: { cookie }, redirect: 'manual' })).headers.get('location'));
    assert.equal(toMicrosoft.origin, 'https://login.microsoftonline.com');
    assert.equal(toMicrosoft.searchParams.get('redirect_uri'), 'https://books.example/mail/callback');
    assert.equal(toMicrosoft.searchParams.get('login_hint'), 'prospect.accounts@example.com');
    assert.match(toMicrosoft.searchParams.get('scope'), /Mail\.Read/);
    assert.match(toMicrosoft.searchParams.get('scope'), /Mail\.Send/);
    assert.doesNotMatch(toMicrosoft.searchParams.get('scope'), /ReadWrite/);

    // A return nobody started, and one with a real state but a code Microsoft or Xero rejects.
    const note = async (path) => decodeURIComponent(new URL((await fetch(`${base}${path}`, { headers: { cookie }, redirect: 'manual' })).headers.get('location'), base).searchParams.get('note'));
    assert.match(await note('/mail/callback?code=x&state=made-up'), /ran out or was already used/);
    assert.match(await note('/xero/callback?code=x&state=made-up'), /ran out or was already used/);
    assert.equal(calls.length, 0);
    assert.match(await note(`/mail/callback?code=x&state=${toMicrosoft.searchParams.get('state')}`), /did not complete/);
    assert.match(await note(`/mail/callback?code=x&state=${toMicrosoft.searchParams.get('state')}`), /ran out or was already used/); // a state works once
    assert.ok(calls.every(([, url]) => url.startsWith('https://login.microsoftonline.com/')));
  });
});

test('server: a password typed into the host settings works the same as a hash', async () => {
  const env = { ...hostedEnv(), BOOKS_OWNER_PASSWORD_HASH: '', BOOKS_OWNER_PASSWORD: PASSWORD };
  await running({ env }, async (base) => {
    assert.equal((await signIn(base, 'not the password')).status, 401);
    assert.equal((await signIn(base)).status, 303);
  });
  assert.throws(() => createBooksServer({ env: { ...env, BOOKS_OWNER_PASSWORD: 'short' } }), /12 or more/);
});

test('server: a payee is added or removed only by the signed-in owner giving the password again', async () => {
  await running({ env: hostedEnv() }, async (base) => {
    const post = (path, fields, headers = {}) => fetch(`${base}${path}`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base, ...headers }, body: new URLSearchParams(fields) });
    const payee = { supplierId: 'sup-1', name: 'Made Up Foods', accountName: 'MADE UP FOODS', bsb: '012-345', accountNumber: '12345678' };
    assert.equal((await post('/payees', { ...payee, password: PASSWORD })).status, 401); // not signed in
    const cookie = cookieOf(await signIn(base));
    const note = (r) => decodeURIComponent(new URL(r.headers.get('location'), base).searchParams.get('note'));
    assert.match(note(await post('/payees', { ...payee, password: 'wrong' }, { cookie })), /Nothing was changed/);
    assert.equal((await post('/payees', { ...payee, password: PASSWORD }, { cookie, origin: 'https://elsewhere.example' })).status, 403);
    assert.match(note(await post('/payees', { ...payee, bsb: '12', password: PASSWORD }, { cookie })), /BSB/);
    assert.match(note(await post('/payees', { ...payee, password: PASSWORD }, { cookie })), /Made Up Foods is confirmed, paying to 012-345 …678/);
    const page = await (await fetch(`${base}/payees`, { headers: { cookie } })).text();
    assert.ok(page.includes('Made Up Foods') && page.includes('…678'));
    assert.ok(!page.includes('12345678'));
    assert.match(note(await post('/payees/remove', { supplierId: 'sup-1', password: PASSWORD }, { cookie })), /was removed/);
  });
});

// ---- found in the audit of 29 Nov 2026 ----
import { createOwnerAccess as ownerAccess, hashPassword as hashOwner } from '../src/owner-access.mjs';
import { mkdtempSync as tempDir, readFileSync as readText } from 'node:fs';
import { tmpdir as osTemp } from 'node:os';
import { redact as hide } from '../src/audit.mjs';

test('sign-in: a guesser who gives a new address each try is still locked out, and the lock lifts after 15 minutes', () => {
  let clock = 1_000_000;
  const access = ownerAccess({ passwordHash: hashOwner('correct horse battery'), key: 'k'.repeat(64), hosted: true, now: () => clock });
  for (let i = 0; i < 30; i += 1) assert.equal(access.signIn('wrong password here', `10.0.0.${i}`), null);
  // The 31st try, from an address never seen, is refused before the password is even looked at: the right one too.
  assert.throws(() => access.signIn('wrong password here', '10.9.9.9'), /Too many tries/);
  assert.throws(() => access.signIn('correct horse battery', '10.9.9.8'), /Too many tries/);
  assert.throws(() => access.confirm('correct horse battery', '10.9.9.7'), /Too many tries/);
  clock += 15 * 60_000 + 1;
  assert.match(access.signIn('correct horse battery', '10.9.9.8'), /^books_session=/);
});

test('sign-in: five wrong tries still lock one address, and a right password clears its count', () => {
  let clock = 5_000_000;
  const access = ownerAccess({ passwordHash: hashOwner('correct horse battery'), key: 'k'.repeat(64), hosted: true, now: () => clock });
  for (let i = 0; i < 5; i += 1) assert.equal(access.signIn('nope nope nope nope', 'a'), null);
  assert.throws(() => access.signIn('correct horse battery', 'a'), /Too many tries/);
  assert.match(access.signIn('correct horse battery', 'b'), /^books_session=/);
});

test('hosted: the off switch survives a restart, and every page carries the safety headers', async () => {
  const dir = tempDir(`${osTemp()}/books-pause-`);
  const env = { BOOKS_PUBLIC_URL: 'https://books.example', BOOKS_DATA_DIR: dir, BOOKS_KEY: 'ab'.repeat(32), BOOKS_OWNER_PASSWORD: 'correct horse battery', BOOKS_MODE: 'test' };
  const boot = async () => { const server = createBooksServer({ env }); await new Promise((r) => server.listen(0, '127.0.0.1', r)); return { server, base: `http://127.0.0.1:${server.address().port}` }; };
  const signIn = async (base) => (await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { origin: base, 'content-type': 'application/x-www-form-urlencoded' }, body: 'password=correct+horse+battery' })).headers.get('set-cookie').split(';')[0];
  let { server, base } = await boot();
  try {
    const page = await fetch(`${base}/login`);
    assert.match(page.headers.get('content-security-policy'), /default-src 'none'.*frame-ancestors 'none'/);
    assert.match(page.headers.get('strict-transport-security'), /max-age=\d+/);
    const cookie = await signIn(base);
    assert.equal((await (await fetch(`${base}/api/pause`, { method: 'POST', headers: { cookie, origin: base } })).json()).paused, true);
    assert.equal(JSON.parse(readText(`${dir}/paused.json`, 'utf8')).paused, true);
  } finally { await new Promise((r) => server.close(r)); }
  // A new release starts the service again: it must come back switched off, not on.
  ({ server, base } = await boot());
  try {
    const cookie = await signIn(base);
    assert.equal((await (await fetch(`${base}/api/dashboard`, { headers: { cookie } })).json()).paused, true);
    assert.equal((await (await fetch(`${base}/api/pause`, { method: 'POST', headers: { cookie, origin: base } })).json()).paused, false);
  } finally { await new Promise((r) => server.close(r)); }
  ({ server, base } = await boot());
  try { assert.equal((await (await fetch(`${base}/api/dashboard`, { headers: { cookie: await signIn(base) } })).json()).paused, false); }
  finally { await new Promise((r) => server.close(r)); }
});

test('log: keys, cookies and sign-in codes are hidden by name', () => {
  assert.deepEqual(hide({ apiKey: 'x', 'x-api-key': 'x', cookie: 'x', code_verifier: 'x', device_code: 'x', supplier: 'Sample Greens' }),
    { apiKey: '[hidden]', 'x-api-key': '[hidden]', cookie: '[hidden]', code_verifier: '[hidden]', device_code: '[hidden]', supplier: 'Sample Greens' });
});

test('the Stax icon is served for the browser tab without signing in', async () => {
  const { createBooksServer } = await import('../src/server.mjs');
  const server = createBooksServer({ env: { BOOKS_TODAY: '2026-12-04' } });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const path of ['/favicon.ico', '/favicon.png', '/apple-touch-icon.png']) {
      const r = await fetch(base + path);
      assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'image/png');
      assert.deepEqual([...new Uint8Array(await r.arrayBuffer()).slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    }
  } finally { await new Promise((done) => server.close(done)); }
});
