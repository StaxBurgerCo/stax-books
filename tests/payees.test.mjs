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
