import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuns } from '../src/runs.mjs';

const settings = { mode: 'test', paused: false };
const audit = { rows: [], record(row) { this.rows.push(row); } };
const dir = () => mkdtempSync(join(tmpdir(), 'books-runs-'));

test('runs: with nothing set up, both jobs wait and say why, and nothing is fetched', async () => {
  let calls = 0;
  const runs = createRuns({ env: { BOOKS_DATA_DIR: dir() }, audit, settings, fetcher: async () => { calls += 1; throw new Error('no network in tests'); } });
  const [invoices, closes] = runs.status();
  assert.equal(invoices.state, 'waiting');
  assert.match(invoices.detail, /mailboxes are not set up/);
  assert.equal(closes.state, 'waiting');
  assert.deepEqual(await runs.closes.runOnce(), { skipped: 'the Kitchen feed is not set up' });
  runs.start()();
  assert.equal(calls, 0);
});

test('runs: the invoice run waits for a connected mailbox, then the reader, and marks nothing seen', async () => {
  const mailbox = (connected) => ({ store: 'prospect', mailbox: 'accounts@example.com', status: () => ({ connected }) });
  const off = createRuns({ env: { BOOKS_DATA_DIR: dir(), BOOKS_INVOICE_DB: ':memory:' }, mail: { prospect: mailbox(false) }, audit, settings, fetcher: async () => { throw new Error('no network in tests'); } });
  assert.match(off.status()[0].detail, /No mailbox is connected/);
  const on = createRuns({ env: { BOOKS_DATA_DIR: dir(), BOOKS_INVOICE_DB: ':memory:' }, mail: { prospect: mailbox(true) }, audit, settings, fetcher: async () => { throw new Error('no network in tests'); } });
  assert.match(on.status()[0].detail, /Invoice reading is not set up/);
  assert.deepEqual(await on.invoices.runOnce(), { skipped: 'invoice reading is not set up' });
});

test('runs: the till close pull only reads (GET), keeps what it read and reports failures plainly', async () => {
  const asked = [];
  const fetcher = async (url, init = {}) => {
    asked.push({ url: String(url), method: init.method ?? 'GET' });
    return new Response(JSON.stringify({ error: 'off' }), { status: 503, headers: { 'content-type': 'application/json' } });
  };
  const runs = createRuns({ env: { BOOKS_DATA_DIR: dir(), BOOKS_TODAY: '2026-11-28', BOOKS_CLOSE_DAYS: '2', BOOKS_KITCHEN_URL: 'https://kitchen.example.com', BOOKS_FEED_TOKEN: 'k'.repeat(40) }, audit, settings, fetcher });
  const out = await runs.closes.runOnce();
  assert.ok(asked.length > 0 && asked.every((a) => a.method === 'GET'));
  assert.equal(out.read, 0);
  assert.ok(out.failed > 0);
  assert.equal(runs.status()[1].state, 'failed');
});

test('server: the Invoices read page lists stored results with reasons and never a bank detail', async () => {
  const { createBooksServer } = await import('../src/server.mjs');
  const { hashPassword } = await import('../src/owner-access.mjs');
  const PASSWORD = 'a made up owner password';
  const env = { BOOKS_PUBLIC_URL: 'https://books.example.com', BOOKS_OWNER_PASSWORD_HASH: hashPassword(PASSWORD), BOOKS_KEY: 'ab'.repeat(32), BOOKS_DATA_DIR: dir() };
  const runs = { status: () => [{ name: 'Supplier invoices', every: 'Every 15 minutes', state: 'running', detail: 'Last read found 2 invoices.' }],
    invoiceResults: () => [
      { at: '2026-11-28T01:00:00Z', kind: 'invoice', store: 'prospect', supplier: { id: 'm', name: 'Made Up Meats', matchedBy: 'abn' }, message: { from: 'billing@example.com', subject: 'Invoice INV-1' }, file: { name: 'inv-1.pdf' },
        invoice: { number: 'INV-1', date: '2026-11-27', totalCents: 123456, bank: '[printed on the invoice]', lines: [{ byWeight: true }] }, order: null, bill: { status: 'held', heldFor: ['no-order'] }, check: { issues: [{ code: 'no-order', message: 'No Workforce order matches this invoice.' }] }, flags: [] },
      { at: '2026-11-28T00:00:00Z', kind: 'statement', store: 'grove', supplier: null, issuer: { name: 'Made Up Produce', abn: '00000000000' }, invoice: null, statement: { date: '2026-11-27', owingCents: 50000, rows: [] }, decision: { action: 'ask-owner', ready: false, urgent: true, why: 'A made up reason to look.' }, flags: [] },
      { at: '2026-11-27T22:00:00Z', kind: 'statement', store: 'grove', supplier: null, issuer: { name: 'Made Up Produce', abn: '00000000000' }, invoice: null, statement: { date: '2026-11-27', owingCents: 50000, rows: [] }, decision: { action: 'ask-owner', ready: false, urgent: true, why: 'A made up reason to look.' }, flags: [] },
      { at: '2026-11-28T01:00:00Z', kind: 'unreadable', store: 'grove', supplier: null, invoice: null, summary: 'The total could not be read exactly.', flags: [] },
    ] };
  const server = createBooksServer({ env, runs, connections: { xero: null, mail: null } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/invoices`, { redirect: 'manual' })).status, 303);
    const signIn = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base }, body: new URLSearchParams({ password: PASSWORD }) });
    const cookie = signIn.headers.get('set-cookie').split(';')[0];
    const html = await (await fetch(`${base}/invoices`, { headers: { cookie } })).text();
    for (const text of ['Made Up Meats', 'INV-1', '$1,234.56', 'No Workforce order matches this invoice.', 'Unreadable', 'The total could not be read exactly.', '4 read · 3 need you', 'emailed 2 times', 'Needs you · 3<', 'Recognised by its ABN', 'billing@example.com', 'inv-1.pdf', '1 line by weight', 'Held for: 1 no Workforce order', 'Made Up Produce', 'Statement', 'A made up reason to look.', '>Urgent<', '$500.00', 'Next steps: 2 Needs you']) assert.ok(html.includes(text), text);
    assert.ok(html.indexOf('Made Up Produce') < html.indexOf('Made Up Meats'), 'urgent first');
    assert.equal(html.split('A made up reason to look.').length, 2, 'the same statement emailed twice is one line');
    assert.ok(!html.includes('printed on the invoice'));
  } finally { server.close(); }
});

test('live snapshot: built only from what was read, nothing estimated, urgent first, no weeks invented', async () => {
  const { buildLiveSnapshot } = await import('../src/live-snapshot.mjs');
  const { sampleBooks } = await import('../fixtures/sample.mjs');
  const books = sampleBooks('2026-11-28');
  const snap = buildLiveSnapshot({ today: '2026-11-28', closes: { prospect: books.stores.prospect.closes, grove: [] },
    invoiceResults: [
      { at: '2026-11-28T02:00:00Z', kind: 'invoice', store: 'prospect', supplier: { name: 'Made Up Meats' }, invoice: { number: 'INV-1', totalCents: 123456 }, bill: { status: 'held' }, decision: { action: 'ask-owner', ready: false, urgent: true, why: 'A made up reason.' } },
      { at: '2026-11-28T01:00:00Z', kind: 'invoice', store: 'prospect', supplier: { name: 'Made Up Meats' }, invoice: { number: 'INV-1', totalCents: 123456 }, bill: { status: 'held' }, decision: { action: 'ask-owner', ready: false, why: 'An older read.' } },
      { at: '2026-11-27T01:00:00Z', kind: 'invoice', store: 'grove', supplier: { name: 'Sample Greens' }, invoice: { number: 'G-2', totalCents: 5000 }, bill: { status: 'ready', lines: [{ sku: 'g-lett', qty: 6, unitCents: 3400 }] }, priceChanges: [{ sku: 'g-lett', name: 'Lettuce Iceberg', direction: 'up', fromCents: 3200, toCents: 3400, percent: 6.3 }], decision: { action: 'enter-bill', ready: true, why: 'Matches its order.' } },
      { at: '2026-11-27T01:00:00Z', kind: 'ignored', store: 'grove' },
    ], payroll: null, settings: { mode: 'test', paused: false } });
  assert.equal(snap.sample, false);
  assert.equal(snap.live, true);
  assert.deepEqual(snap.both.weeks, []);
  assert.equal(snap.stores.prospect.takings, null);
  assert.equal(snap.stores.prospect.nightly.totalNights, 7);
  assert.deepEqual(snap.stores.prospect.invoices, { paid: 0, queued: 0, held: 1 });
  assert.deepEqual(snap.stores.grove.invoices, { paid: 0, queued: 1, held: 0 });
  assert.equal(snap.holds[0].level, 'crit');
  assert.equal(snap.holds.filter((h) => h.who === 'Made Up Meats').length, 1);
  assert.equal(snap.holds[0].detail, 'A made up reason.');
  assert.equal(snap.activity.length, 2);
  assert.equal(snap.payroll, null);
  const { invoicedPrices } = await import('../src/live-snapshot.mjs');
  assert.deepEqual(invoicedPrices([{ kind: 'invoice', supplier: { name: 'Sample Greens' }, bill: { supplierId: 'greens', number: 'G-2', date: '2026-11-27', pricesIncludeGst: false, lines: [{ sku: 'g-lett', code: 'LET01', description: 'Lettuce Iceberg', unitCents: 3400 }, { sku: 'EXTRA:1', unitCents: 500 }] } },
    { kind: 'invoice', supplier: { name: 'Sample Greens' }, bill: { supplierId: 'greens', number: 'G-1', date: '2026-11-20', lines: [{ sku: 'g-lett', description: 'Lettuce Iceberg', unitCents: 3200 }] } }]),
    [{ supplierName: 'Sample Greens', items: [{ sku: 'g-lett', code: 'LET01', item: 'Lettuce Iceberg', unitCents: 3400, incGst: false, number: 'G-2', date: '2026-11-27' }] }]);
  assert.deepEqual(snap.prices, [{ sku: 'g-lett', item: 'Lettuce Iceberg', supplierName: 'Sample Greens', direction: 'up', percent: 6.3, fromCents: 3200, toCents: 3400, lastSeen: '2026-11-27', likelyPermanent: false, lastCents: 1200 }]);
});

test('approvals: the owner can approve or set aside a held invoice, never one about bank details, and only when signed in', async () => {
  const { buildLiveSnapshot } = await import('../src/live-snapshot.mjs');
  const { approvalKey } = await import('../src/approvals.mjs');
  const { createBooksServer } = await import('../src/server.mjs');
  const { hashPassword } = await import('../src/owner-access.mjs');
  const held = (number, extra = {}) => ({ at: '2026-11-28T02:00:00Z', kind: 'invoice', store: 'prospect', supplier: { name: 'Made Up Meats' }, invoice: { number, totalCents: 10000 }, bill: { status: 'held' }, decision: { action: 'ask-owner', ready: false, why: 'No order matches.' }, ...extra });
  const results = [held('INV-1'), held('INV-2'), held('INV-3', { decision: { action: 'ask-owner', ready: false, urgent: true, why: 'Bank details differ.' }, flags: [{ code: 'bank-details-changed' }] })];
  const key = (n) => approvalKey({ store: 'prospect', who: 'Made Up Meats', number: n });
  const before = buildLiveSnapshot({ today: '2026-11-28', invoiceResults: results });
  assert.deepEqual(before.holds.filter((h) => h.area === 'invoices').map((h) => h.approveKey), [undefined, key('INV-1'), key('INV-2')]);
  const after = buildLiveSnapshot({ today: '2026-11-28', invoiceResults: results, approvals: { [key('INV-1')]: { decision: 'approved' }, [key('INV-2')]: { decision: 'set-aside' }, [key('INV-3')]: { decision: 'approved' } } });
  assert.deepEqual(after.holds.filter((h) => h.area === 'invoices').map((h) => h.ref), ['INV-3']);
  assert.deepEqual(after.stores.prospect.invoices, { paid: 0, queued: 1, held: 1 });

  const PASSWORD = 'a made up owner password';
  const env = { BOOKS_PUBLIC_URL: 'https://books.example.com', BOOKS_OWNER_PASSWORD_HASH: hashPassword(PASSWORD), BOOKS_KEY: 'ab'.repeat(32), BOOKS_DATA_DIR: dir() };
  const runs = { status: () => [], invoiceResults: () => results, liveData: async () => ({ today: '2026-11-28', closes: {}, invoiceResults: results, payroll: null }) };
  const server = createBooksServer({ env, runs, connections: { xero: null, mail: null } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const post = (path, fields, cookie, origin = base) => fetch(`${base}${path}`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin, ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(fields) });
    assert.notEqual((await post('/api/decide', { key: key('INV-1'), decision: 'approved' })).status, 200);
    const cookie = (await post('/login', { password: PASSWORD })).headers.get('set-cookie').split(';')[0];
    assert.equal((await post('/api/decide', { key: key('INV-1'), decision: 'approved' }, cookie, 'https://elsewhere.example')).status, 403);
    assert.equal((await post('/api/decide', { key: 'nonsense', decision: 'approved' }, cookie)).status, 400);
    assert.equal((await post('/api/decide', { key: key('INV-1'), decision: 'pay-now' }, cookie)).status, 400);
    assert.equal((await post('/api/decide', { key: key('INV-1'), decision: 'approved' }, cookie)).status, 200);
    const snap = await (await fetch(`${base}/api/dashboard`, { headers: { cookie } })).json();
    assert.deepEqual(snap.holds.filter((h) => h.area === 'invoices').map((h) => h.ref), ['INV-3', 'INV-2']);
    assert.equal((await post('/api/decide', { key: key('INV-1'), decision: 'undo' }, cookie)).status, 200);
    assert.equal((await (await fetch(`${base}/api/dashboard`, { headers: { cookie } })).json()).holds.filter((h) => h.area === 'invoices').length, 3);
  } finally { server.close(); }
});

test('live snapshot: Needs you says the reason on each line, merges repeats and shows super as one line per store', async () => {
  const { buildLiveSnapshot } = await import('../src/live-snapshot.mjs');
  const bank = (number, cents) => ({ at: '2026-11-28T02:00:00Z', kind: 'invoice', store: 'grove', supplier: { name: 'Sample Paper' }, invoice: { number, totalCents: cents }, bill: { status: 'held' }, flags: [{ code: 'bank-change-notice' }],
    decision: { action: 'ask-owner', ready: false, urgent: true, why: 'Sample Paper says their bank details have changed. Nothing is changed and payments to them are frozen until you confirm by phone.' } });
  const run = (n) => ({ id: `r${n}`, status: 'POSTED', paymentDate: `2026-10-${String(n).padStart(2, '0')}`, periodStart: '2026-10-01', periodEnd: '2026-10-07', totals: { headCount: 1, grossCents: 0, taxCents: 0, superCents: 0, netCents: 0 } });
  const alerts = [6, 13, 20, 27].map((n) => ({ code: 'super-late', level: 'crit', runId: `r${n}`, cents: 100000, message: `Super for the 2026-10-${n} pay run was due in the funds by 2026-10-30 and no payment has been seen.` }));
  const payroll = { version: 1, stores: { grove: { runs: Object.fromEntries([6, 13].map((n) => [`r${n}`, run(n)])), super: { alerts, runs: [], unmatchedPayments: [], owingCents: 0, nextDue: null, accountFound: true }, flags: [], leave: null } } };
  const snap = buildLiveSnapshot({ today: '2026-11-28', invoiceResults: [bank('P-1', 5000), bank('P-2', 7000)], payroll });
  const paper = snap.holds.filter((h) => h.who.startsWith('Sample Paper'));
  assert.equal(paper.length, 1);
  assert.equal(paper[0].who, 'Sample Paper · 2 invoices');
  assert.equal(paper[0].kind, 'Bank details to confirm');
  assert.equal(paper[0].cents, 12000);
  assert.match(paper[0].detail, /P-1, P-2/);
  const sup = snap.holds.filter((h) => h.who === 'Super');
  assert.equal(sup.length, 1);
  assert.equal(sup[0].kind, 'Paid, to match in Xero');
  assert.equal(sup[0].level, 'warn');
  assert.equal(sup[0].cents, 400000);
});

test('pay weeks: till sales and the posted pay run for the same days, final only when every night was closed', async () => {
  const { payWeeks, buildLiveSnapshot } = await import('../src/live-snapshot.mjs');
  const feed = (date, cents) => ({ schema: 'stax-books-close', version: 1, site: 'prospect', date, closed: cents != null, pulledAt: `${date}T22:00:00Z`,
    reconciliations: cents == null ? [] : [{ id: `c-${date}`, level: 'site', createdAt: `${date}T12:45:00Z`, payments: [{ name: 'EFTPOS', sales: { recordedCents: cents, countedCents: cents } }] }] });
  const days = (from, n) => Array.from({ length: n }, (_, i) => new Date(Date.parse(`${from}T00:00:00Z`) + i * 86400000).toISOString().slice(0, 10));
  const feeds = [...days('2026-11-09', 7).map((d) => feed(d, 110000)), ...days('2026-11-16', 7).map((d, i) => feed(d, i === 3 ? null : 110000))];
  const run = (id, start, end, gross, sup, status = 'POSTED') => ({ id, status, periodStart: start, periodEnd: end, paymentDate: end, superCents: sup, totals: { headCount: 9, grossCents: gross, superCents: sup, netCents: gross } });
  const payrollState = { runs: { a: run('a', '2026-11-09', '2026-11-15', 200000, 24000), b: run('b', '2026-11-16', '2026-11-22', 210000, 25200), c: run('c', '2026-11-23', '2026-11-29', 1, 1, 'DRAFT') } };
  const weeks = payWeeks({ feeds, payrollState, today: '2026-11-28' });
  assert.deepEqual(weeks.map((w) => [w.weekStart, w.final, w.nightsClosed, w.salesIncCents, w.salesCents, w.labourCents, w.labourPct]), [
    ['2026-11-09', true, 7, 770000, 700000, 224000, 32], ['2026-11-16', true, 6, 660000, 600000, 235200, 39.2]]);
  assert.deepEqual(payWeeks({ feeds: [], payrollState, today: '2026-11-28' }).map((w) => w.final), [false, false]);
  const snap = buildLiveSnapshot({ today: '2026-11-28', closes: { prospect: feeds }, payroll: { version: 1, stores: { prospect: { ...payrollState, super: null, flags: [], leave: null } } } });
  assert.equal(snap.stores.prospect.payWeeks.length, 2);
  assert.deepEqual(snap.stores.grove.payWeeks, []);
});

test('runs: the sales deposits read is look-only, keeps no account details and feeds the dashboard data', async () => {
  const calls = [];
  const fetcher = async (url, init = {}) => {
    calls.push(`${init.method ?? 'GET'} ${new URL(url).pathname}`);
    const first = ['1', null].includes(new URL(url).searchParams.get('page'));
    if (String(url).includes('/Accounts')) return Response.json({ Accounts: [{ Code: '211', Name: 'Sales - Tyro', BankAccountNumber: '012345 99887766' }] });
    if (String(url).includes('/BankTransactions')) return Response.json({ BankTransactions: first ? [{ BankTransactionID: 'b-1', Type: 'RECEIVE', Status: 'AUTHORISED', DateString: '2026-11-30T00:00:00', LineAmountTypes: 'Inclusive', IsReconciled: true,
      BankAccount: { Code: '090', Name: 'Made Up Operating', BankAccountNumber: '012345 99887766' }, LineItems: [{ AccountCode: '211', LineAmount: 3553, TaxAmount: 323 }] }] : [] });
    return Response.json({});
  };
  const xero = { status: () => ({ readOnly: true }), linkFor: (store) => { if (store !== 'prospect') throw new Error('not connected'); return { store, tenantId: 't-1', expected: { legalName: 'Made Up Pty Ltd', abn: '11111111111' }, getAccessToken: async () => 'token' }; } };
  const runs = createRuns({ env: { BOOKS_DATA_DIR: dir(), BOOKS_TODAY: '2026-12-02' }, xero, audit, settings, fetcher });
  const out = await runs.deposits.runOnce();
  assert.deepEqual(out.counts, { prospect: 1 });
  assert.match(out.failed[0], /^grove: not connected/);
  assert.ok(calls.length > 0 && calls.every((c) => c.startsWith('GET ')));
  const data = await runs.liveData();
  assert.deepEqual(data.deposits.prospect.deposits, [{ id: 'b-1#0', date: '2026-11-30', tender: 'eftpos', amountCents: 355300, reconciled: true }]);
  assert.doesNotMatch(JSON.stringify(data.deposits), /99887766/);
  assert.equal(runs.status().find((s) => s.name === 'Sales money in the bank').state, 'failed');
});

test('runs: when the year of bank lines cannot be read, the last 75 days still fill the week and what was read is kept', async () => {
  const fetcher = async (url) => {
    const u = new URL(url), where = u.searchParams.get('where') ?? '';
    if (u.pathname.endsWith('/Accounts')) return Response.json({ Accounts: [{ Code: '211', Name: 'Sales - Tyro', Type: 'REVENUE' }, { Code: '420', Name: 'Rent', Type: 'OVERHEADS' }] });
    if (u.pathname.endsWith('/BankTransactions')) {
      if (!where || /2025/.test(where)) return new Response('', { status: 500 });
      return Response.json({ BankTransactions: where.includes('IsReconciled') ? [] : ['2026-10-05', '2026-10-12', '2026-10-19', '2026-11-02'].map((d, i) => ({ BankTransactionID: `s-${i}`, Type: 'SPEND', Status: 'AUTHORISED', DateString: `${d}T00:00:00`, LineAmountTypes: 'Exclusive', Contact: { ContactID: 'c-1', Name: 'Made Up Landlord' }, LineItems: [{ AccountCode: '420', LineAmount: 100, TaxAmount: 10 }] })) });
    }
    return Response.json({});
  };
  const xero = { status: () => ({ readOnly: true }), linkFor: (store) => { if (store !== 'prospect') throw new Error('not connected'); return { store, tenantId: 't-fallback', expected: {}, getAccessToken: async () => 'token' }; } };
  const runs = createRuns({ env: { BOOKS_DATA_DIR: dir(), BOOKS_TODAY: '2026-12-02' }, xero, audit, settings, fetcher, now: () => Date.parse('2026-12-02T02:00:00Z') });
  const out = await runs.deposits.runOnce();
  assert.ok(out.failed.some((f) => /year of bank lines/.test(f)));
  const kept = (await runs.liveData()).deposits.prospect;
  assert.equal(kept.payees.length, 4);
  assert.deepEqual(kept.regular, ['made up landlord']);
  assert.equal(kept.regularFrom, 'recent');
  assert.equal(kept.allocation, undefined);
});

test('pay weeks: fixed costs take an even share of the weeks read, with what was paid in the week kept beside it', async () => {
  const { payWeeks } = await import('../src/live-snapshot.mjs');
  const feed = (date) => ({ schema: 'stax-books-close', version: 1, site: 'prospect', date, closed: true, pulledAt: `${date}T22:00:00Z`, reconciliations: [{ id: `c-${date}`, level: 'site', createdAt: `${date}T12:45:00Z`, payments: [{ name: 'EFTPOS', sales: { recordedCents: 110000, countedCents: 110000 } }] }] });
  const days = (from, n) => Array.from({ length: n }, (_, i) => new Date(Date.parse(`${from}T00:00:00Z`) + i * 86400000).toISOString().slice(0, 10));
  const starts = ['2026-10-26', '2026-11-02', '2026-11-09', '2026-11-16'];
  const runs = Object.fromEntries(starts.map((s, i) => [`r${i}`, { id: `r${i}`, status: 'POSTED', periodStart: s, periodEnd: days(s, 7)[6], paymentDate: days(s, 7)[6], superCents: 0, totals: { grossCents: 100000, superCents: 0, taxCents: 0 } }]));
  // The landlord is paid once, in the first week: $4,000.
  const payees = [{ date: '2026-10-27', group: 'other', who: 'Made Up Landlord', netCents: 400000 }];
  const weeks = payWeeks({ feeds: starts.flatMap((s) => days(s, 7).map(feed)), payrollState: { runs }, today: '2026-11-28', costs: [{ date: '2026-10-27', group: 'other', netCents: 400000 }], costsFrom: '2026-10-01', bankOut: [], payees, regular: ['made up landlord'] });
  assert.deepEqual(weeks.map((w) => [w.piles.fixedCents, w.piles.fixedPaidCents]), [[100000, 400000], [100000, 0], [100000, 0], [100000, 0]]);
  assert.deepEqual(weeks.map((w) => w.trueCents), [500000, 500000, 500000, 500000]);
});

test('an invoice read under an old rule gets today\'s answer: by-weight lines and copies are not supplier queries', async () => {
  const { rejudge } = await import('../src/live-snapshot.mjs');
  const base = (issues, lines = []) => ({ kind: 'invoice', invoice: { number: 'A-10', lines }, check: { issues }, decision: { action: 'query-supplier', ready: true, why: 'old', reasons: issues.map((i) => i.code) } });
  const weight = base([{ code: 'line-sum', to: 'supplier', sku: 'CH1', message: '"Sample chicken R.W": 1 at 1200 cents is not 63601 cents.' }], [{ sku: 'CH1', qty: 1, unitCents: 1200, lineCents: 63601 }]);
  assert.equal(rejudge(weight).decision.action, 'enter-bill');
  assert.match(rejudge(weight).decision.why, /by weight/);
  assert.match(rejudge(base([{ code: 'duplicate', to: 'supplier', message: 'Looks like a copy of invoice A-10, already entered.' }])).decision.why, /second copy/);
  assert.equal(rejudge(base([{ code: 'duplicate', to: 'supplier', message: 'Looks like a copy of invoice A-08, already entered.' }])).decision.action, 'enter-bill');
  // A real sum error and a real short delivery still go to the supplier.
  const wrong = base([{ code: 'line-sum', to: 'supplier', sku: 'B1', message: '"Sample buns": 4 at 500 cents is not 2500 cents.' }], [{ sku: 'B1', qty: 4, unitCents: 500, lineCents: 2500 }]);
  assert.equal(rejudge(wrong).decision.action, 'query-supplier');
});

test('the week in progress: seven rows with the closed nights beside what Workforce planned, before GST', async () => {
  const { openWeek } = await import('../src/live-snapshot.mjs');
  const plan = { week: '2026-11-30', at: '2026-12-04T00:00:00Z', days: [{ site: 'grove', date: '2026-11-30', forecastIncCents: 550000, wagesCents: 100000, superCents: 12000 }, { site: 'grove', date: '2026-12-05', forecastIncCents: 770000, wagesCents: 150000, superCents: 18000 }, { site: 'prospect', date: '2026-11-30', forecastIncCents: 1, wagesCents: 1, superCents: 0 }] };
  const out = openWeek({ feeds: [], today: '2026-12-04', site: 'grove', plan });
  assert.deepEqual([out.weekStart, out.weekEnd, out.days.length], ['2026-11-30', '2026-12-06', 7]);
  assert.deepEqual(out.days[0], { date: '2026-11-30', closed: false, salesCents: null, forecastCents: 500000, wagesCents: 112000, wagesBasis: 'rostered', rosteredWagesCents: 112000, workedMinutes: null, notClocked: 0, asRostered: 0, rosteredMinutes: null, purchasesCents: null });
  // A finished day Workforce has costed from the clock: the clocked cost is the day's wages, and the roster figure is kept beside it.
  const clocked = openWeek({ feeds: [], today: '2026-12-04', site: 'grove', plan: { ...plan, days: [{ ...plan.days[0], minutes: 2400, workedWagesCents: 110000, workedSuperCents: 13200, workedMinutes: 2640, notClocked: 1 }] } }).days[0];
  assert.deepEqual([clocked.wagesCents, clocked.wagesBasis, clocked.rosteredWagesCents, clocked.rosteredMinutes, clocked.workedMinutes, clocked.notClocked], [123200, 'worked', 112000, 2400, 2640, 1]);
  assert.deepEqual([out.days[5].forecastCents, out.days[6].forecastCents], [700000, null]);
  assert.equal(openWeek({ feeds: [], today: '2026-12-04', site: 'grove', plan: { ...plan, week: '2026-11-23' } }), null);
});

test('an invoice a statement names that never arrived goes to Needs you, and drops off when the copy arrives', async () => {
  const { buildLiveSnapshot } = await import('../src/live-snapshot.mjs');
  const statement = { kind: 'statement', store: 'grove', at: '2026-12-04T01:00:00Z', supplier: { id: 's', name: 'Sample Wholesalers' }, statement: { date: '2026-12-01', owingCents: 374234 }, summary: 'x',
    reconcile: { matched: 3, missing: [{ reference: 'F-100', date: '2026-11-20', amountCents: 256716 }, { reference: 'F-200', date: '2026-11-23', amountCents: 117518 }], differs: [], paidButListed: [], comparedFrom: '2026-10-01' },
    decision: { action: 'query-supplier', ready: true, why: 'x' }, check: { issues: [] }, flags: [] };
  const hold = buildLiveSnapshot({ today: '2026-12-05', invoiceResults: [statement] }).holds.find((h) => h.paper === 'missing-invoice');
  assert.deepEqual([hold.store, hold.who, hold.kind, hold.cents], ['grove', 'Sample Wholesalers', '2 invoices never received', 374234]);
  assert.match(hold.detail, /F-100 \(2026-11-20\) \$2,567\.16, F-200/);
  const arrived = { kind: 'invoice', store: 'grove', at: '2026-12-05T01:00:00Z', supplier: { id: 's', name: 'Sample Wholesalers' }, invoice: { number: 'F100', date: '2026-11-20', totalCents: 256716, gstCents: 0 }, bill: { status: 'ready' }, check: { issues: [] }, flags: [] };
  const left = buildLiveSnapshot({ today: '2026-12-05', invoiceResults: [arrived, statement] }).holds.find((h) => h.paper === 'missing-invoice');
  assert.deepEqual([left.kind, left.cents], ['Invoice never received', 117518]);
});
