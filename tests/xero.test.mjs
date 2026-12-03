import test from 'node:test';
import assert from 'node:assert/strict';
import { createXero, refreshAccessToken, reportRows } from '../src/xero.mjs';
import { auditSetup } from '../src/xero-audit.mjs';
import { fetchTillClose } from '../src/kitchen-feed.mjs';
import { loadSettings } from '../src/guard.mjs';

// Made-up organisation, names and numbers.
const TENANT = '11111111-2222-3333-4444-555555555555';
const expected = { legalName: 'Example Burgers Pty Ltd', abn: '11 222 333 444' };
const memoryAudit = () => { const rows = []; return { rows, record: (r) => { rows.push(r); return { seq: rows.length }; } }; };
function fakeXero({ org = { LegalName: 'Example Burgers Pty Ltd', TaxNumber: '11222333444', Name: 'Example' }, connections = [{ tenantId: TENANT }] } = {}) {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ method: init.method, url, headers: init.headers, body: init.body });
    const path = new URL(url).pathname;
    if (path === '/connections') return Response.json(connections);
    if (path.endsWith('/Organisation')) return Response.json({ Organisations: [org] });
    if (path.endsWith('/Accounts')) return Response.json({ Accounts: [{ AccountID: 'a1', Name: 'Sales' }] });
    if (path.endsWith('/Invoices')) { const page = Number(new URL(url).searchParams.get('page')); return Response.json({ Invoices: Array.from({ length: page === 1 ? 100 : 3 }, (_, i) => ({ InvoiceID: `${page}-${i}` })) }); }
    if (path.includes('/PayRuns/')) return Response.json({ PayRuns: [{ PayRunID: 'p1', PayRunStatus: init.method === 'POST' ? 'POSTED' : 'DRAFT' }] });
    return new Response('', { status: 404 });
  };
  return { calls, fetcher };
}
const link = (fake, mode, audit = memoryAudit(), readOnly = false) => ({ audit, xero: createXero({ store: 'prospect', tenantId: TENANT, expected, getAccessToken: async () => 'access', settings: loadSettings({ BOOKS_MODE: mode }), audit, readOnly, fetcher: fake.fetcher, sleep: async () => {} }) });

test('xero: reads carry the store’s organisation id and page through long lists', async () => {
  const fake = fakeXero();
  const { xero } = link(fake, 'shadow');
  assert.deepEqual(await xero.accounts(), [{ AccountID: 'a1', Name: 'Sales' }]);
  assert.equal((await xero.bills()).length, 103);
  assert.ok(fake.calls.every((c) => c.method === 'GET' && c.headers['xero-tenant-id'] === TENANT && c.headers.authorization === 'Bearer access'));
  assert.match(fake.calls[1].url, /Invoices\?where=Type%3D%3D%22ACCPAY%22&pageSize=1000&page=1$/);
});

test('xero: nothing is written in test or shadow mode, and the audit log says what it would have done', async () => {
  for (const mode of ['test', 'shadow']) {
    const fake = fakeXero();
    const { xero, audit } = link(fake, mode);
    const r = await xero.postPayRun('p1');
    assert.equal(r.done, false);
    assert.ok(fake.calls.every((c) => c.method === 'GET'));
    assert.equal(audit.rows.at(-1).action, 'would:post-pay-run');
  }
});

test('xero: live writes only when the organisation is proven to be the store’s own', async () => {
  const good = fakeXero();
  const ok = await link(good, 'live').xero.postPayRun('p1');
  assert.equal(ok.done, true);
  const post = good.calls.find((c) => c.method === 'POST');
  assert.equal(post.url, 'https://api.xero.com/payroll.xro/1.0/PayRuns/p1');
  assert.equal(post.body, JSON.stringify([{ PayRunStatus: 'POSTED' }]));

  for (const fake of [fakeXero({ org: { LegalName: 'Other Burgers Pty Ltd', TaxNumber: '11222333444' } }), fakeXero({ org: { LegalName: 'Example Burgers Pty Ltd', TaxNumber: '99999999999' } }), fakeXero({ connections: [{ tenantId: 'someone-else' }] })]) {
    const r = await link(fake, 'live').xero.postPayRun('p1');
    assert.equal(r.done, false);
    assert.ok(fake.calls.every((c) => c.method === 'GET'));
  }
  await assert.rejects(link(fakeXero(), 'live').xero.write({ action: 'x', api: 'accounting', method: 'DELETE', path: 'Invoices/1' }));
});

test('xero: waits when Xero says slow down, and renewing the sign-in keeps the new refresh token', async () => {
  let n = 0; const waits = [];
  const xero = createXero({ store: 'grove', tenantId: TENANT, expected, getAccessToken: async () => 'access', settings: loadSettings({}), audit: memoryAudit(), sleep: async (ms) => waits.push(ms),
    fetcher: async () => (++n === 1 ? new Response('', { status: 429, headers: { 'retry-after': '2' } }) : Response.json({ Accounts: [] })) });
  assert.deepEqual(await xero.accounts(), []);
  assert.deepEqual(waits, [2000]);

  const seen = [];
  const token = await refreshAccessToken({ clientId: 'id', clientSecret: 'secret', refreshToken: 'old', now: 1000, fetcher: async (url, init) => { seen.push([url, init.body]); return Response.json({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 1800 }); } });
  assert.deepEqual(token, { accessToken: 'new-access', refreshToken: 'new-refresh', expiresAt: 1801000 });
  assert.deepEqual(seen, [['https://identity.xero.com/connect/token', 'grant_type=refresh_token&refresh_token=old']]);
  await assert.rejects(refreshAccessToken({ clientId: 'id', clientSecret: 'secret', refreshToken: 'old', fetcher: async () => new Response('', { status: 400 }) }));
});

test('xero: a profit and loss report flattens to account rows in cents', () => {
  const rows = reportRows({ Reports: [{ Rows: [
    { RowType: 'Header', Cells: [{ Value: '' }, { Value: '30 Nov 26' }] },
    { RowType: 'Section', Title: 'Income', Rows: [{ RowType: 'Row', Cells: [{ Value: 'Sales', Attributes: [{ Id: 'account', Value: 'a1' }] }, { Value: '12,345.67' }] }, { RowType: 'SummaryRow', Cells: [{ Value: 'Total Income' }, { Value: '12345.67' }] }] },
    { RowType: 'Section', Title: 'Less Operating Expenses', Rows: [{ RowType: 'Row', Cells: [{ Value: 'Rent', Attributes: [{ Id: 'account', Value: 'a2' }] }, { Value: '2000.00' }] }] },
  ] }] });
  assert.deepEqual(rows, [{ section: 'Income', name: 'Sales', accountId: 'a1', cents: 1234567 }, { section: 'Less Operating Expenses', name: 'Rent', accountId: 'a2', cents: 200000 }]);
});

const acct = (AccountID, Code, Name, Type, TaxType) => ({ AccountID, Code, Name, Type, TaxType, Status: 'ACTIVE' });
test('xero audit: a muddled chart gets a list of fixes, worst first', () => {
  const accounts = [
    acct('s1', '200', 'Sales', 'REVENUE', 'BASEXCLUDED'),
    acct('e1', '400', 'Food Purchases', 'EXPENSE', 'INPUT'),
    acct('e2', '477', 'Wages and Salaries', 'EXPENSE', 'INPUT'),
    acct('e3', '429', 'General Expenses', 'EXPENSE', 'INPUT'),
    acct('e4', '430', 'General Expense', 'EXPENSE', 'INPUT'),
    acct('e5', '', 'Rent', 'OVERHEADS', 'INPUT'),
    acct('e6', '499', 'Old Marketing', 'EXPENSE', 'INPUT'),
    { ...acct('x1', '999', 'Archived thing', 'EXPENSE', 'INPUT'), Status: 'ARCHIVED' },
  ];
  const pnl = [['s1', 10000000], ['e1', 3000000], ['e2', 2800000], ['e3', 900000], ['e4', 1000], ['e5', 800000]].map(([accountId, cents]) => ({ accountId, cents }));
  const r = auditSetup({ store: 'prospect', accounts, pnl, otherAccounts: accounts.filter((a) => a.AccountID !== 'e6') });
  const codes = r.findings.map((f) => f.code);
  for (const code of ['no-direct-costs', 'food-below-line', 'wages-tax', 'sales-tax', 'catch-all', 'drinks-missing', 'packaging-missing', 'super-missing', 'sales-not-split', 'delivery-fees-missing', 'merchant-fees-missing', 'duplicates', 'stores-differ', 'unused', 'no-code']) assert.ok(codes.includes(code), code);
  assert.deepEqual(r.findings.find((f) => f.code === 'catch-all').accounts, ['429 General Expenses']);
  assert.deepEqual(r.findings.find((f) => f.code === 'stores-differ').accounts, ['499 Old Marketing']);
  assert.deepEqual(r.findings.find((f) => f.code === 'unused').accounts, ['499 Old Marketing']);
  assert.ok(r.findings.findIndex((f) => f.level === 'note') > r.findings.findLastIndex((f) => f.level === 'fix'));
  assert.equal(r.counts.fix, 5);
});

test('xero audit: a clean chart has nothing to fix', () => {
  const accounts = [
    acct('s1', '200', 'Sales - In store', 'REVENUE', 'OUTPUT'), acct('s2', '201', 'Sales - Uber Eats', 'REVENUE', 'OUTPUT'),
    acct('c1', '300', 'Food', 'DIRECTCOSTS', 'INPUT'), acct('c2', '301', 'Drinks', 'DIRECTCOSTS', 'INPUT'), acct('c3', '302', 'Packaging', 'DIRECTCOSTS', 'INPUT'),
    acct('c4', '310', 'Delivery app commission', 'DIRECTCOSTS', 'INPUT'), acct('e1', '404', 'Merchant and bank fees', 'EXPENSE', 'INPUT'),
    acct('e2', '477', 'Wages', 'EXPENSE', 'BASEXCLUDED'), acct('e3', '478', 'Superannuation', 'EXPENSE', 'BASEXCLUDED'), acct('e4', '469', 'Rent', 'OVERHEADS', 'INPUT'),
  ];
  const pnl = accounts.map((a) => ({ accountId: a.AccountID, cents: 100000 }));
  assert.deepEqual(auditSetup({ store: 'grove', accounts, pnl, otherAccounts: accounts }).findings, []);
});

test('kitchen feed: Books asks for one store and day with GET, and refuses a mismatched answer', async () => {
  const token = 'made-up-books-feed-key-0123456789abcdef';
  const feed = { schema: 'stax-books-close', version: 1, site: 'grove', date: '2026-11-27', closed: true, reconciliations: [{ payments: [{ name: 'Cash', sales: { recordedCents: 5000, countedCents: 5000 } }] }] };
  const calls = [];
  const r = await fetchTillClose({ baseUrl: 'https://kitchen.example', token, site: 'grove', date: '2026-11-27', fetcher: async (url, init) => { calls.push([init.method, url, init.headers.authorization]); return Response.json(feed); } });
  assert.deepEqual(r.pos, [{ date: '2026-11-27', tender: 'cash', grossCents: 5000 }]);
  assert.deepEqual(calls, [['GET', 'https://kitchen.example/api/lightspeed/books-feed?site=grove&date=2026-11-27', `Bearer ${token}`]]);
  await assert.rejects(fetchTillClose({ baseUrl: 'https://kitchen.example', token, site: 'prospect', date: '2026-11-27', fetcher: async () => Response.json(feed) }), /different store/);
  await assert.rejects(fetchTillClose({ baseUrl: 'http://kitchen.example', token, site: 'grove', date: '2026-11-27' }), /https/);
  await assert.rejects(fetchTillClose({ baseUrl: 'https://kitchen.example', token, site: 'grove', date: '2026-11-27', fetcher: async () => new Response('', { status: 503 }) }), (e) => e.status === 503);
});
