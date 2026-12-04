import test from 'node:test';
import assert from 'node:assert/strict';
import { moneyOut } from '../src/money-out.mjs';

const bill = (due, amount, extra = {}) => ({ Type: 'ACCPAY', Status: 'AUTHORISED', DateString: `${new Date().toISOString().slice(0, 10)}T00:00:00`, AmountDue: amount, ...(due ? { DueDateString: `${due}T00:00:00` } : {}), ...extra });

test('money out: known amounts by date from unpaid bills, the next pay run, super and the activity statement; nothing forecast', () => {
  const out = moneyOut({ today: '2026-12-02', superPaidTo: null,
    bills: [bill('2026-11-20', 100), bill('2026-11-28', 50.5), bill('2026-12-03', 200), bill('2026-12-04', 300), bill('2026-12-10', 400), bill(null, 70), bill('2026-12-05', 999, { Status: 'PAID' }), bill('2026-12-05', 999, { Type: 'ACCREC' }), bill('2026-12-05', 0)],
    payroll: { next: { payDay: '2026-12-08', netCents: 1500000, staff: 21 }, super: { runs: [
      { payDay: '2026-11-10', superCents: 180000, dueOn: '2026-11-19', sendBy: '2026-11-16', status: 'unseen' }, { payDay: '2026-12-01', superCents: 190000, dueOn: '2026-12-10', sendBy: '2026-12-07', status: 'waiting' },
      { payDay: '2026-11-03', superCents: 170000, dueOn: '2026-11-12', sendBy: '2026-11-09', status: 'paid' }] } },
    bas: [{ from: '2026-07-01', to: '2026-09-30', due: '2026-10-28', open: false, complete: true, figures: { net: 9000 } }, { from: '2026-10-01', to: '2026-12-31', due: '2027-03-01', open: true, complete: true, figures: { net: 6100 } }] });
  assert.deepEqual(out.items.map((i) => [i.date, i.kind, i.cents, i.overdue, i.firm]), [
    ['2026-12-02', 'super', 180000, true, true], ['2026-12-02', 'bills', 50000, false, true], ['2026-12-02', 'bills', 15050, true, true], ['2026-12-02', 'bills', 7000, false, true],
    ['2026-12-07', 'super', 190000, false, true], ['2026-12-07', 'bills', 40000, false, true], ['2026-12-08', 'pay', 1500000, false, false], ['2027-03-01', 'bas', 610000, false, false]]);
  assert.equal(out.items[1].what, '2 supplier bills due in the week of 2026-11-30');
  assert.deepEqual(out.weeks.slice(0, 2), [{ week: '2026-11-30', cents: 252050, items: 4 }, { week: '2026-12-07', cents: 1730000, items: 3 }]);
  assert.equal(out.weeks.length, 13);
  assert.deepEqual([out.laterCents, out.totalCents, out.overdueCents, out.missing], [610000, 2592050, 195050, []]);
  assert.deepEqual(moneyOut({ today: '2026-12-02' }).missing, ['the unpaid bills in Xero', 'the pay runs', 'the activity statement']);
});

test('server: the Due page lists known money out per store from look-only reads and names what it could not read', async () => {
  const { createBooksServer } = await import('../src/server.mjs');
  const { hashPassword } = await import('../src/owner-access.mjs');
  const { mkdtempSync } = await import('node:fs'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const PASSWORD = 'a made up owner password';
  const env = { BOOKS_PUBLIC_URL: 'https://books.example.com', BOOKS_OWNER_PASSWORD_HASH: hashPassword(PASSWORD), BOOKS_KEY: 'ab'.repeat(32), BOOKS_DATA_DIR: mkdtempSync(join(tmpdir(), 'books-')) };
  const calls = [];
  const soon = new Date(Date.now() + 4 * 86400000).toISOString().slice(0, 10);
  const fetcher = async (url, init = {}) => {
    const u = new URL(url);
    calls.push(`${init.method ?? 'GET'} ${u.pathname}`);
    const first = ['1', null].includes(u.searchParams.get('page'));
    if (u.pathname.endsWith('/Organisation')) return Response.json({ Organisations: [{ SalesTaxBasis: 'ACCRUALS', SalesTaxPeriod: 'QUARTERLY1' }] });
    if (u.pathname.endsWith('/Invoices')) return Response.json({ Invoices: first ? [bill(soon, 321.5, { InvoiceID: 'i-1', Contact: { ContactID: 'c-1', Name: 'Made Up Foods' } })] : [] });
    return Response.json({});
  };
  const xero = { status: () => ({ configured: true, readOnly: true, stores: [] }), linkFor: (store) => { if (store !== 'prospect') throw new Error('not connected'); return { store, tenantId: 't-p', expected: { legalName: 'Made Up Pty Ltd', abn: '11111111111' }, getAccessToken: async () => 'token' }; } };
  const server = createBooksServer({ env, fetcher, runs: { status: () => [], invoiceResults: () => [], liveData: async () => ({ payroll: null }) }, connections: { xero, mail: null } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/due`, { redirect: 'manual' })).status, 303);
    const signIn = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base }, body: new URLSearchParams({ password: PASSWORD }) });
    const cookie = signIn.headers.get('set-cookie').split(';')[0];
    const html = await (await fetch(`${base}/due`, { headers: { cookie } })).text();
    for (const text of ['Known to pay</div><div class="amt"><b>$321.50', '1 supplier bill due in the week of', 'could not read the pay runs', 'Xero is not connected for this store.', 'not a cash position']) assert.ok(html.includes(text), text);
    assert.ok(calls.every((c) => c.startsWith('GET ')));
  } finally { server.close(); }
});

test('money out: overdue tax office bills are one owing line outside the weeks, and super already paid is not money to send', () => {
  const b = (name, due, total) => ({ Type: 'ACCPAY', Status: 'AUTHORISED', AmountDue: total, DueDateString: `${due}T00:00:00`, Contact: { Name: name } });
  const out = moneyOut({ today: '2026-12-04', bills: [b('ATO', '2026-08-01', 5000), b('Australian Taxation Office', '2026-10-28', 7000), b('Sample Foods', '2026-11-01', 100)],
    payroll: { super: { runs: [{ payDay: '2026-11-10', superCents: 180000, dueOn: '2026-11-19', sendBy: '2026-11-16', status: 'unseen' }] } }, bas: [] });
  assert.deepEqual(out.items.map((i) => [i.kind, i.cents, i.overdue]), [['tax', 1200000, false], ['bills', 10000, true]]);
  assert.equal(out.weeks[0].cents, 10000);
  assert.equal(out.overdueCents, 10000);
});
