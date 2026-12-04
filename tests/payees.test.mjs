import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openPayees } from '../src/payees.mjs';
import { planPaymentRun } from '../src/payment-run.mjs';

// Made-up supplier and bank details.
const KEY = 'ab'.repeat(32);
const entry = { supplierId: 'sup-1', name: 'Made Up Foods', bsb: '012345', accountNumber: '1234 5678', accountName: 'MADE UP FOODS PTY LTD' };

test('payees: only what the owner confirmed is on the list, encrypted on disk, masked on screen', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'books-')), 'payees.sealed');
  const payees = openPayees({ file, key: KEY });
  assert.deepEqual(payees.list(), []);
  assert.deepEqual(payees.forChecks(), {});

  const added = payees.confirm(entry, '2026-11-29T00:00:00Z');
  assert.deepEqual(added, { supplierId: 'sup-1', name: 'Made Up Foods', was: null, now: '012-345 …678', added: true, changed: false });
  assert.doesNotMatch(readFileSync(file, 'utf8'), /12345678|Made Up/);
  assert.deepEqual(payees.list(), [{ supplierId: 'sup-1', name: 'Made Up Foods', bsb: '012-345', accountEnding: '…678', accountName: 'MADE UP FOODS PTY LTD', confirmedAt: '2026-11-29T00:00:00Z', changes: 0 }]);
  assert.deepEqual(payees.forChecks()['sup-1'], { confirmed: true, bank: { bsb: '012-345', accountNumber: '12345678', accountName: 'MADE UP FOODS PTY LTD' } });

  const changed = openPayees({ file, key: KEY }).confirm({ ...entry, accountNumber: '87654321' });
  assert.equal(changed.changed, true);
  assert.equal(changed.was, '012-345 …678');
  assert.equal(payees.list()[0].changes, 1);
  assert.doesNotMatch(JSON.stringify([added, changed, payees.list()]), /12345678|87654321/);

  assert.deepEqual(payees.remove('sup-1'), { supplierId: 'sup-1', name: 'Made Up Foods', was: '012-345 …321' });
  assert.equal(payees.remove('sup-1'), null);
  assert.equal(payees.get('sup-1'), null);
});

test('payees: bad details are refused, and a supplier not on the list is never paid', () => {
  const payees = openPayees({ file: join(mkdtempSync(join(tmpdir(), 'books-')), 'payees.sealed'), key: KEY });
  for (const bad of [{ bsb: '12345' }, { accountNumber: '12' }, { accountNumber: '12345678901' }, { accountName: '' }, { accountName: 'x'.repeat(33) }, { name: '' }, { supplierId: 'has spaces' }]) assert.throws(() => payees.confirm({ ...entry, ...bad }));
  assert.deepEqual(payees.list(), []);

  payees.confirm(entry);
  const checks = payees.forChecks();
  const suppliers = { 'sup-1': { name: 'Made Up Foods', ...checks['sup-1'] }, 'sup-2': { name: 'Not Confirmed Co', confirmed: false, bank: null } };
  const bills = [{ id: 'b1', supplierId: 'sup-1', supplierName: 'Made Up Foods', number: 'A1', amountCents: 10000, dueDate: '2026-11-30', status: 'approved' }, { id: 'b2', supplierId: 'sup-2', supplierName: 'Not Confirmed Co', number: 'B1', amountCents: 20000, dueDate: '2026-11-30', status: 'approved' }];
  const plan = planPaymentRun({ bills, suppliers, today: '2026-11-29', payUpTo: '2026-12-06', bankBalanceCents: 10_000_000, limits: {} });
  assert.deepEqual(plan.payments.map((p) => p.supplierId), ['sup-1']);
  assert.deepEqual(plan.skipped.map((s) => s.reason), ['supplier is not on the confirmed payee list']);
});

test('payees from Xero: Workforce suppliers matched by ABN or name, nothing guessed, nothing overwritten', async () => {
  const { planPayeesFromXero, bankOfContact } = await import('../src/payees-from-xero.mjs');
  assert.deepEqual(bankOfContact({ Name: 'Made Up Foods', BankAccountDetails: '012-345 1234 5678' }), { bsb: '012-345', accountNumber: '12345678', accountName: 'Made Up Foods' });
  assert.equal(bankOfContact({ Name: 'Short', BankAccountDetails: '1234' }), null);
  assert.equal(bankOfContact({ Name: 'None' }), null);
  const suppliers = {
    foods: { name: 'Made Up Foods Pty Ltd', abn: '11 222 333 444' }, greens: { name: 'Sample Greens', abn: null }, meats: { name: 'Made Up Meats', abn: '55666777888' },
    paper: { name: 'Sample Paper', abn: null }, old: { name: 'Sample Old', abn: null }, gone: { name: 'Sample Gone', abn: null, active: false },
  };
  const xero = [
    { store: 'prospect', contacts: [
      { Name: 'MUF Trading', TaxNumber: '11222333444', BankAccountDetails: '01234512345678', BatchPayments: { BankAccountNumber: '01234512345678', BankAccountName: 'MADE UP FOODS' } },
      { Name: "Sample 'Greens' - South Australia Pty Ltd", BankAccountDetails: '065-000 111222' },
      { Name: 'Made Up Meats', TaxNumber: '55666777888', BankAccountDetails: '033000 4444555' },
      { Name: 'Sample Old', BankAccountDetails: '033000 999888', ContactStatus: 'ARCHIVED' },
      { Name: 'Sample Paper', BankAccountDetails: '' }] },
    { store: 'grove', contacts: [
      { Name: 'Made Up Foods', BankAccountDetails: '012345 12345678' },
      { Name: 'Made Up Meats', BankAccountDetails: '033000 4444556' },
      { Name: 'Sample Power', TaxNumber: '99 888 777 666', IsSupplier: true, BankAccountDetails: '082-001 5556667' },
      { Name: 'A Customer', TaxNumber: '12345678901', IsSupplier: false, BankAccountDetails: '082-001 1112223' }] },
  ];
  const plan = planPayeesFromXero({ xero, suppliers, existing: [{ supplierId: 'greens', bsb: '065-000', accountEnding: '…222' }] });
  assert.deepEqual(plan.add, [{ supplierId: 'foods', name: 'Made Up Foods Pty Ltd', bsb: '012-345', accountNumber: '12345678', accountName: 'MADE UP FOODS' },
    { supplierId: 'abn:99888777666', name: 'Sample Power', bsb: '082-001', accountNumber: '5556667', accountName: 'Sample Power' }]);
  assert.deepEqual(plan.same, ['Sample Greens']);
  assert.deepEqual(plan.skipped.map((x) => x.name), ['Made Up Meats', 'Sample Old', 'Sample Paper']);
  assert.match(plan.skipped[0].why, /different bank details/);
  const changed = planPayeesFromXero({ xero, suppliers, existing: [{ supplierId: 'greens', bsb: '065-000', accountEnding: '…999' }] });
  assert.ok(changed.skipped.some((x) => x.name === 'Sample Greens' && /already on the list/.test(x.why)));
});

test('server: Fill from Xero adds matched suppliers after the password, with look-only reads and no full account on the page', async () => {
  const { createBooksServer } = await import('../src/server.mjs');
  const { hashPassword } = await import('../src/owner-access.mjs');
  const PASSWORD = 'a made up owner password';
  const env = { BOOKS_PUBLIC_URL: 'https://books.example.com', BOOKS_OWNER_PASSWORD_HASH: hashPassword(PASSWORD), BOOKS_KEY: KEY, BOOKS_DATA_DIR: mkdtempSync(join(tmpdir(), 'books-')),
    BOOKS_WORKFORCE_URL: 'https://workforce.example', BOOKS_WORKFORCE_FEED_TOKEN: 'x'.repeat(40) };
  const calls = [];
  const fetcher = async (url, init = {}) => {
    calls.push(`${init.method ?? 'GET'} ${url}`);
    if (String(url).startsWith('https://workforce.example/')) return Response.json({ schema: 'stax-books-suppliers-orders', version: 1, suppliers: [{ id: 'foods', name: 'Made Up Foods', abn: '11222333444', active: true, products: [] }, { id: 'paper', name: 'Sample Paper', abn: '', active: true, products: [] }], orders: [] });
    const page = new URL(url).searchParams.get('page');
    return Response.json({ Contacts: page === '1' || page == null ? [{ Name: 'MUF Trading', TaxNumber: '11 222 333 444', ContactStatus: 'ACTIVE', BankAccountDetails: '012345 12345678' }] : [] });
  };
  const xero = { status: () => ({ configured: true, readOnly: true, stores: [] }), linkFor: (store) => { if (store !== 'prospect') throw new Error('not connected'); return { store, tenantId: 't-1', expected: { legalName: 'Made Up Pty Ltd', abn: '11111111111' }, getAccessToken: async () => 'token' }; } };
  const server = createBooksServer({ env, fetcher, runs: { status: () => [], invoiceResults: () => [] }, connections: { xero, mail: null } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const post = (path, fields, cookie) => fetch(`${base}${path}`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base, ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(fields) });
    const cookie = (await post('/login', { password: PASSWORD })).headers.get('set-cookie').split(';')[0];
    const wrong = await post('/payees/from-xero', { password: 'not the password at all' }, cookie);
    assert.match(decodeURIComponent(wrong.headers.get('location')), /not right/);
    assert.equal(calls.length, 0);
    const done = await post('/payees/from-xero', { password: PASSWORD }, cookie);
    const note = decodeURIComponent(done.headers.get('location'));
    assert.match(note, /1 supplier added from Xero: Made Up Foods/);
    assert.match(note, /Sample Paper \(no bank details in Xero/);
    assert.ok(calls.every((c) => c.startsWith('GET ')));
    const html = await (await fetch(`${base}/payees`, { headers: { cookie } })).text();
    assert.ok(html.includes('Made Up Foods') && html.includes('012-345') && html.includes('Fill from Xero'));
    assert.ok(!html.includes('12345678') && !note.includes('12345678'));
  } finally { server.close(); }
});

test('payments from Xero: unpaid bills paid only to a confirmed payee whose details Xero still holds, with reasons for the rest', async () => {
  const { planPaymentsFromXero, forScreen } = await import('../src/payments-from-xero.mjs');
  const payees = { foods: { confirmed: true, bank: { bsb: '012-345', accountNumber: '12345678', accountName: 'MADE UP FOODS' } }, 'abn:99888777666': { confirmed: true, bank: { bsb: '082-001', accountNumber: '5556667', accountName: 'Sample Power' } } };
  const contacts = [
    { ContactID: 'c-foods', Name: 'MUF Trading', BankAccountDetails: '012345 12345678' },
    { ContactID: 'c-power', Name: 'Sample Power', BankAccountDetails: '082-001 5556667' },
    { ContactID: 'c-moved', Name: 'Sample Moved', BankAccountDetails: '033-000 7778889' },
    { ContactID: 'c-none', Name: 'Sample None' }];
  const bill = (id, number, due, amount, extra = {}) => ({ Type: 'ACCPAY', Status: 'AUTHORISED', Contact: { ContactID: id, Name: contacts.find((c) => c.ContactID === id).Name }, InvoiceNumber: number, DueDateString: `${due}T00:00:00`, AmountDue: amount, ...extra });
  const plan = planPaymentsFromXero({ payees, contacts, names: { foods: 'Made Up Foods' }, today: '2026-12-02', payUpTo: '2026-12-09', perBillCents: 150000, bills: [
    bill('c-foods', 'F-1', '2026-11-30', 100.1), bill('c-foods', 'F-2', '2026-12-05', '250.00'), bill('c-foods', 'F-3', '2026-12-20', 10),
    bill('c-power', 'P-1', '2026-12-04', 1600), bill('c-power', 'P-2', '2026-12-04', 88.5),
    bill('c-moved', 'M-1', '2026-12-01', 50), bill('c-none', 'N-1', '2026-12-01', 60),
    bill('c-foods', 'F-PAID', '2026-12-01', 0, { Status: 'PAID' }), bill('c-foods', 'S-1', '2026-12-01', 500, { Type: 'ACCREC' })] });
  assert.equal(plan.totalCents, 10010 + 25000 + 8850);
  assert.equal(plan.billCount, 3);
  assert.deepEqual(plan.payments.map((p) => [p.supplierName, p.amountCents, p.reference, p.bank.accountNumber]), [['Made Up Foods', 35010, 'STAX 20261202', '12345678'], ['Sample Power', 8850, 'P-2', '5556667']]);
  assert.equal(plan.payments[0].bills[0].overdue, true);
  assert.deepEqual(plan.left.map((l) => [l.number, l.reason]), [['M-1', 'the bank details in Xero are not on the confirmed payee list'], ['N-1', 'no bank details for this supplier in Xero'], ['P-1', 'over the per-bill cap, needs you'], ['F-3', 'not due yet']]);
  assert.doesNotMatch(JSON.stringify(forScreen(plan)), /12345678|5556667/);
  assert.equal(forScreen(plan).payments[0].accountEnding, '…678');
});

test('server: the Payments page lists what would be paid from Xero bills, look-only, no full account numbers', async () => {
  const { createBooksServer } = await import('../src/server.mjs');
  const { hashPassword } = await import('../src/owner-access.mjs');
  const PASSWORD = 'a made up owner password';
  const dataDir = mkdtempSync(join(tmpdir(), 'books-'));
  const env = { BOOKS_PUBLIC_URL: 'https://books.example.com', BOOKS_OWNER_PASSWORD_HASH: hashPassword(PASSWORD), BOOKS_KEY: KEY, BOOKS_DATA_DIR: dataDir, BOOKS_TODAY: '2026-12-02' };
  openPayees({ file: join(dataDir, 'payees.sealed'), key: KEY }).confirm({ ...entry, supplierId: 'foods' });
  const calls = [];
  const far = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  const fetcher = async (url, init = {}) => {
    calls.push(`${init.method ?? 'GET'} ${new URL(url).pathname}`);
    const first = ['1', null].includes(new URL(url).searchParams.get('page'));
    if (String(url).includes('/Contacts')) return Response.json({ Contacts: first ? [{ ContactID: 'c-1', Name: 'Made Up Foods', BankAccountDetails: '012345 12345678' }, { ContactID: 'c-2', Name: 'Sample Moved', BankAccountDetails: '033000 7778889' }] : [] });
    if (String(url).includes('/History')) return Response.json({ HistoryRecords: [{ Changes: 'Approved', DateUTCString: '2026-12-01T03:00:00', User: 'Sample Keeper', Details: 'Received through the Xero API from Dext application' }] });
    return Response.json({ Invoices: first ? [
      { Type: 'ACCPAY', Status: 'AUTHORISED', InvoiceID: 'i-1', DateString: `${far}T00:00:00`, Total: 321.5, Contact: { ContactID: 'c-1', Name: 'Made Up Foods' }, InvoiceNumber: 'F-1', DueDateString: `${far}T00:00:00`, AmountDue: 321.5 },
      { Type: 'ACCPAY', Status: 'AUTHORISED', InvoiceID: 'i-2', DateString: `${far}T00:00:00`, Contact: { ContactID: 'c-2', Name: 'Sample Moved' }, InvoiceNumber: 'M-1', DueDateString: `${far}T00:00:00`, AmountDue: 50 }] : [] });
  };
  const xero = { status: () => ({ configured: true, readOnly: true, stores: [] }), linkFor: (store) => { if (store !== 'prospect') throw new Error('not connected'); return { store, tenantId: 't-1', expected: { legalName: 'Made Up Pty Ltd', abn: '11111111111' }, getAccessToken: async () => 'token' }; } };
  const server = createBooksServer({ env, fetcher, runs: { status: () => [], invoiceResults: () => [] }, connections: { xero, mail: null } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/payments`, { redirect: 'manual' })).status, 303);
    const signIn = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base }, body: new URLSearchParams({ password: PASSWORD }) });
    const cookie = signIn.headers.get('set-cookie').split(';')[0];
    const html = await (await fetch(`${base}/payments`, { headers: { cookie } })).text();
    for (const text of ['<b>$321.50</b><span class="mv">1 supplier · 1 bill</span>', 'Made Up Foods', 'F-1', '…678', '1 bill not in this list, $50.00', 'The bank details in Xero are not on the confirmed payee list · 1 · $50.00', 'Xero is not connected for this store.', 'Nothing is paid', 'How bills reach Xero today', 'entered with Dext (2)', 'approved by Sample Keeper (2)', '0 of 2 have the invoice attached']) assert.ok(html.includes(text), text);
    assert.ok(!html.includes('12345678') && !html.includes('7778889'));
    assert.ok(calls.length > 0 && calls.every((c) => c.startsWith('GET ')));
    const before = calls.length;
    await (await fetch(`${base}/payments`, { headers: { cookie } })).text();
    assert.equal(calls.length, before, 'kept for ten minutes');
  } finally { server.close(); }
});

test('server: a slow Xero never holds a page: it answers at once, reads behind, then shows the figures', async () => {
  const { createBooksServer } = await import('../src/server.mjs');
  const { hashPassword } = await import('../src/owner-access.mjs');
  const PASSWORD = 'a made up owner password';
  const dataDir = mkdtempSync(join(tmpdir(), 'books-'));
  const env = { BOOKS_PUBLIC_URL: 'https://books.example.com', BOOKS_OWNER_PASSWORD_HASH: hashPassword(PASSWORD), BOOKS_KEY: KEY, BOOKS_DATA_DIR: dataDir, BOOKS_TODAY: '2026-12-02', BOOKS_PAGE_WAIT_MS: '20' };
  openPayees({ file: join(dataDir, 'payees.sealed'), key: KEY }).confirm({ ...entry, supplierId: 'foods' });
  let open, calls = 0;
  const gate = new Promise((r) => { open = r; });
  const fetcher = async (url) => { calls += 1; await gate; return Response.json(String(url).includes('/Contacts') ? { Contacts: [] } : String(url).includes('/History') ? { HistoryRecords: [] } : { Invoices: [] }); };
  const xero = { status: () => ({ configured: true, readOnly: true, stores: [] }), linkFor: (store) => { if (store !== 'prospect') throw new Error('not connected'); return { store, tenantId: 't-1', expected: { legalName: 'Made Up Pty Ltd', abn: '11111111111' }, getAccessToken: async () => 'token' }; } };
  const server = createBooksServer({ env, fetcher, runs: { status: () => [], invoiceResults: () => [] }, connections: { xero, mail: null } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const signIn = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base }, body: new URLSearchParams({ password: PASSWORD }) });
    const cookie = signIn.headers.get('set-cookie').split(';')[0];
    for (const path of ['payments?fresh=1', 'due', 'payments']) {
      const waiting = await fetch(`${base}/${path}`, { headers: { cookie } });
      assert.equal(waiting.status, 200);
      assert.equal(waiting.headers.get('refresh'), `8; url=${path.split('?')[0]}`, 'the page comes back by itself, without asking for another fresh read');
      assert.match(await waiting.text(), /Reading this from Xero now/);
    }
    assert.equal(calls, 1, 'one read at a time per store, however often the page is opened');
    open();
    await new Promise((r) => setTimeout(r, 60));
    const done = await fetch(`${base}/payments`, { headers: { cookie } });
    assert.equal(done.headers.get('refresh'), null);
    assert.match(await done.text(), /Nothing to pay this week/);
  } finally { open(); server.close(); }
});
