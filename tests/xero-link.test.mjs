import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createXero, lastWholeMonths, monthRange, figureCents, xeroDay } from '../src/xero.mjs';
import { createXeroLink, openTokenStore, xeroSettings, XERO_READ_SCOPES } from '../src/xero-link.mjs';
import { accountsFromCsv, auditCoding, clearPnl, compareCharts, documentLines, unreconciledSummary, clearingBalances } from '../src/xero-audit.mjs';
import { runSetupAudit, auditReport } from '../src/xero-setup-audit.mjs';
import { loadSettings } from '../src/guard.mjs';

// Made-up organisations, names and numbers throughout.
const KEY = randomBytes(32).toString('hex');
const DEMO = 'aaaaaaaa-0000-4000-8000-000000000001';
const REAL = 'bbbbbbbb-0000-4000-8000-000000000002';
const jwt = (event) => `x.${Buffer.from(JSON.stringify({ authentication_event_id: event })).toString('base64url')}.y`;
const env = { XERO_CLIENT_ID: 'client', XERO_CLIENT_SECRET: 'hush' };

function fakeIdentity({ orgs = { [DEMO]: { Name: 'Demo Company (AU)', LegalName: 'Demo Company (AU)', TaxNumber: '11111111138', IsDemoCompany: true } }, connections = [{ tenantId: DEMO, tenantType: 'ORGANISATION', tenantName: 'Demo Company (AU)', authEventId: 'event-1' }], event = 'event-1', tokenStatus = 200, tokenError = null } = {}) {
  const calls = []; let issued = 0;
  const fetcher = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    const path = new URL(url).pathname;
    if (path === '/connect/token') {
      if (tokenStatus !== 200) return Response.json({ error: tokenError }, { status: tokenStatus });
      issued += 1;
      return Response.json({ access_token: jwt(event) + issued, refresh_token: `refresh-${issued}`, expires_in: 1800, scope: XERO_READ_SCOPES.join(' ') });
    }
    if (path === '/connections') return Response.json(connections);
    if (path.endsWith('/Organisation')) return Response.json({ Organisations: [orgs[init.headers['xero-tenant-id']]] });
    return new Response('', { status: 404 });
  };
  return { calls, fetcher };
}
const setUp = (fake, options = {}) => { let clock = 1_800_000_000_000; const tokens = openTokenStore({ key: KEY }); const link = createXeroLink({ settings: xeroSettings(env), tokens, fetcher: fake.fetcher, now: () => clock, ...options }); return { tokens, link, tick: (ms) => { clock += ms; } }; };

test('xero link: only look-only permissions are asked for, and write permissions are refused outside live mode', () => {
  assert.ok(XERO_READ_SCOPES.every((s) => s === 'offline_access' || s.endsWith('.read')));
  assert.equal(xeroSettings(env).readOnly, true);
  assert.equal(xeroSettings(env).redirectUri, 'https://books.staxburger.co/xero/callback');
  assert.throws(() => xeroSettings({ ...env, BOOKS_XERO_SCOPES: 'offline_access accounting.invoices' }), /look-only/);
  assert.equal(xeroSettings({ ...env, BOOKS_MODE: 'live', BOOKS_XERO_SCOPES: 'offline_access payroll.payruns' }).readOnly, false);
});

test('xero link: connecting a store saves the organisation approved in that sign-in, encrypted', async () => {
  const fake = fakeIdentity();
  const { link, tokens } = setUp(fake);
  const { url, state } = link.start('prospect');
  const asked = new URL(url);
  assert.equal(asked.origin + asked.pathname, 'https://login.xero.com/identity/connect/authorize');
  assert.equal(asked.searchParams.get('scope'), XERO_READ_SCOPES.join(' '));
  assert.equal(asked.searchParams.get('redirect_uri'), 'https://books.staxburger.co/xero/callback');

  const done = await link.finish({ returned: `https://books.staxburger.co/xero/callback?code=abc&state=${state}` });
  assert.deepEqual([done.store, done.tenantId, done.organisation.isDemo], ['prospect', DEMO, true]);
  assert.match(fake.calls[0].headers.authorization, /^Basic /);
  assert.equal(link.status().stores.find((s) => s.store === 'prospect').connected, true);
  assert.equal(link.status().stores.find((s) => s.store === 'grove').connected, false);

  const raw = JSON.stringify(tokens.db.prepare('SELECT * FROM xero_link').all());
  assert.ok(!raw.includes('refresh-1') && !raw.includes('hush'), 'no sign-in is stored in the clear');
  assert.throws(() => openTokenStore({ key: 'short' }), /BOOKS_KEY/);
  await assert.rejects(link.finish({ state, code: 'abc' }), /ran out or was already used/); // a state works once
});

test('xero link: a real organisation is refused until it is allowed, and must be the one recorded for the store', async () => {
  const orgs = { [REAL]: { Name: 'Example Burgers', LegalName: 'Example Burgers Pty Ltd', TaxNumber: '11 222 333 444', IsDemoCompany: false } };
  const connections = [{ tenantId: REAL, tenantType: 'ORGANISATION', tenantName: 'Example Burgers', authEventId: 'event-1' }];
  const demoOnly = setUp(fakeIdentity({ orgs, connections }));
  await assert.rejects(demoOnly.link.finish({ state: demoOnly.link.start('prospect').state, code: 'c' }), /real organisation/);
  assert.equal(demoOnly.tokens.list().length, 0);

  const wrong = setUp(fakeIdentity({ orgs, connections }), { demoOnly: false, expected: { prospect: { legalName: 'Other Burgers Pty Ltd', abn: '11222333444' } } });
  await assert.rejects(wrong.link.finish({ state: wrong.link.start('prospect').state, code: 'c' }), /not the organisation recorded for prospect/);

  const right = setUp(fakeIdentity({ orgs, connections }), { demoOnly: false, expected: { prospect: { legalName: 'example burgers pty ltd', abn: '11222333444' } } });
  await right.link.finish({ state: right.link.start('prospect').state, code: 'c' });
  await assert.rejects(right.link.finish({ state: right.link.start('grove').state, code: 'c' }), /already connected as prospect/);
});

test('xero link: with two organisations ticked the demo company is taken while only it is allowed; an old connection is not picked up by mistake', async () => {
  const connections = [{ tenantId: DEMO, tenantType: 'ORGANISATION', tenantName: 'Demo Company (AU)', authEventId: 'event-1' }, { tenantId: REAL, tenantType: 'ORGANISATION', tenantName: 'Old one', authEventId: 'event-0' }];
  const one = setUp(fakeIdentity({ connections }));
  assert.equal((await one.link.finish({ state: one.link.start('grove').state, code: 'c' })).tenantId, DEMO);
  const both = setUp(fakeIdentity({ connections: connections.map((c) => ({ ...c, authEventId: 'event-1' })) }));
  // Both ticked at once (Xero ticks every organisation already connected): while only the demo company is allowed, it is the one taken.
  assert.equal((await both.link.finish({ state: both.link.start('grove').state, code: 'c' })).tenantId, DEMO);
});

test('xero link: the sign-in is renewed once when it is about to run out, and the new one is saved', async () => {
  const fake = fakeIdentity();
  const { link, tokens, tick } = setUp(fake);
  await link.finish({ state: link.start('prospect').state, code: 'c' });
  const first = await link.accessToken('prospect');
  assert.equal(fake.calls.filter((c) => c.url.endsWith('/connect/token')).length, 1);
  tick(1_780_000);
  const [a, b] = await Promise.all([link.accessToken('prospect'), link.accessToken('prospect')]);
  assert.equal(a, b); assert.notEqual(a, first);
  assert.equal(fake.calls.filter((c) => c.url.endsWith('/connect/token')).length, 2);
  assert.equal(tokens.get('prospect').tokens.refreshToken, 'refresh-2');
  assert.match(fake.calls.at(-1).body, /refresh_token=refresh-1/);
  await assert.rejects(link.accessToken('grove'), /not connected/);

  // A connect link lasts 10 minutes unless a longer life is asked for.
  const short = link.start('grove').state; const long = link.start('grove', { minutes: 600 }).state;
  tick(11 * 60_000);
  await assert.rejects(link.finish({ state: short, code: 'c' }), /ran out/);
  assert.equal((await link.finish({ state: long, code: 'c' })).store, 'grove');
  assert.throws(() => link.start('grove', { minutes: 5000 }), /between 1 minute and a day/);

  const dead = fakeIdentity({ tokenStatus: 400, tokenError: 'invalid_grant' });
  const again = createXeroLink({ settings: xeroSettings(env), tokens, fetcher: dead.fetcher, now: () => 1_900_000_000_000 });
  await assert.rejects(again.accessToken('prospect'), /Connect Xero again/);
});

test('xero: a read-only link sends nothing but GET', async () => {
  const calls = [];
  const fetcher = async (url, init) => { calls.push(init.method); return Response.json(new URL(url).pathname === '/connections' ? [{ tenantId: DEMO }] : { Organisations: [{ LegalName: 'Example Burgers Pty Ltd', TaxNumber: '11222333444' }] }); };
  const rows = [];
  const xero = createXero({ store: 'prospect', tenantId: DEMO, expected: { legalName: 'Example Burgers Pty Ltd', abn: '11222333444' }, getAccessToken: async () => 't', settings: loadSettings({ BOOKS_MODE: 'live' }), audit: { record: (r) => { rows.push(r); return { seq: rows.length }; } }, fetcher });
  const r = await xero.postPayRun('p1');
  assert.equal(r.done, false);
  assert.match(r.reason, /read-only/);
  assert.equal(rows.at(-1).action, 'would:post-pay-run');
  assert.ok(calls.every((m) => m === 'GET'));
});

test('xero: the ABN is read from the registration number when Xero leaves the tax number blank', async () => {
  const fetcher = async (url) => Response.json(new URL(url).pathname === '/connections' ? [{ tenantId: DEMO }] : { Organisations: [{ LegalName: 'EXAMPLE BURGERS PTY LTD', TaxNumber: '', RegistrationNumber: '11222333444' }] });
  const xero = createXero({ store: 'prospect', tenantId: DEMO, getAccessToken: async () => 't', settings: loadSettings({}), audit: { record: () => ({ seq: 1 }) }, fetcher });
  assert.equal((await xero.identify()).abn, '11222333444');
});

test('xero: months, dates and report figures are read exactly', () => {
  assert.deepEqual(monthRange('2026-02'), { from: '2026-02-01', to: '2026-02-28' });
  assert.deepEqual(monthRange('2024-02'), { from: '2024-02-01', to: '2024-02-29' });
  assert.deepEqual(lastWholeMonths('2026-11-28', 3), ['2026-08', '2026-09', '2026-10']);
  assert.deepEqual(lastWholeMonths('2026-01-05', 2), ['2025-11', '2025-12']);
  assert.equal(xeroDay('/Date(1764288000000+0000)/'), '2025-11-28');
  assert.equal(xeroDay('2026-11-03T00:00:00'), '2026-11-03');
  assert.deepEqual(['1,234.50', '(12.00)', '-0.07', '19.9', 4.35, '', 'n/a'].map(figureCents), [123450, -1200, -7, 1990, 435, null, null]);
});

// ---- the audit -------------------------------------------------------------------------------
const acct = (Code, Name, Type, TaxType, extra = {}) => ({ AccountID: `id-${Code}`, Code, Name, Type, TaxType, Status: 'ACTIVE', ...extra });
const chart = [
  acct('200', 'Sales', 'REVENUE', 'OUTPUT'), acct('205', 'Uber Eats Sales', 'REVENUE', 'OUTPUT'),
  acct('310', 'Food Purchases', 'DIRECTCOSTS', 'INPUT'), acct('477', 'Wages and Salaries', 'EXPENSE', 'BASEXCLUDED'), acct('478', 'Superannuation', 'EXPENSE', 'BASEXCLUDED'),
  acct('469', 'Rent', 'EXPENSE', 'INPUT'), acct('429', 'General Expenses', 'EXPENSE', 'INPUT'), acct('499', 'Old Account', 'EXPENSE', 'INPUT', { Status: 'ARCHIVED' }),
  acct('090', 'Business Bank', 'BANK', 'BASEXCLUDED'), acct('860', 'Rounding', 'CURRLIAB', 'BASEXCLUDED'),
];

test('audit: the two stores’ charts are lined up account by account', () => {
  const other = [acct('200', 'Sales', 'REVENUE', 'OUTPUT'), acct('205', 'Uber Sales', 'REVENUE', 'OUTPUT'), acct('310', 'Food Purchases', 'EXPENSE', 'INPUT'), acct('477', 'Wages and Salaries', 'EXPENSE', 'INPUT'),
    acct('479', 'Superannuation', 'EXPENSE', 'BASEXCLUDED'), acct('469', 'Rent', 'EXPENSE', 'INPUT'), acct('090', 'Business Bank', 'BANK', 'BASEXCLUDED'), acct('860', 'Rounding', 'CURRLIAB', 'BASEXCLUDED'), acct('433', 'Gas', 'EXPENSE', 'INPUT')];
  const r = compareCharts(chart, other);
  assert.equal(r.same, 4);
  assert.deepEqual(r.differences.map((d) => `${d.kind}:${d.a?.code ?? d.b.code}`).sort(), ['code:478', 'name:205', 'only-a:429', 'only-b:433', 'tax:477', 'type:310']);
});

test('audit: a Chart of Accounts export reads into the same shape, and an unknown type is refused', () => {
  const csv = '*Code,*Name,*Type,*Tax Code,Description\r\n200,Sales,Revenue,GST on Income,"Burgers, sides"\r\n310,Food Purchases,Direct Costs,GST Free Expenses,\r\n477,Wages,Expense,BAS Excluded,\r\n';
  assert.deepEqual(accountsFromCsv(csv).map((a) => [a.Code, a.Type, a.TaxType]), [['200', 'REVENUE', 'OUTPUT'], ['310', 'DIRECTCOSTS', 'EXEMPTEXPENSES'], ['477', 'EXPENSE', 'BASEXCLUDED']]);
  assert.equal(accountsFromCsv(csv)[0].Description, 'Burgers, sides');
  assert.throws(() => accountsFromCsv('*Code,*Name,*Type\n1,Thing,Mystery\n'), /Unknown account type "Mystery"/);
});

const bill = (n, Contact, lines, extra = {}) => ({ Type: 'ACCPAY', InvoiceID: `b${n}`, InvoiceNumber: `INV-${n}`, Status: 'PAID', DateString: '2026-10-05T00:00:00', LineAmountTypes: 'Exclusive', Contact: { Name: Contact }, LineItems: lines, ...extra });
const line = (AccountCode, LineAmount, TaxType, TaxAmount) => ({ AccountCode, LineAmount, TaxType, TaxAmount });

test('audit: coding mistakes are found with exact counts and totals', () => {
  const invoices = [
    ...[1, 2, 3, 4, 5].map((n) => bill(n, 'Fresh Veg Co', [line('310', 100, 'INPUT', 10)])),
    bill(6, 'Fresh Veg Co', [line('469', 55.5, 'INPUT', 5.55)]),              // usually food, once rent
    bill(7, 'Temp Staff Co', [line('477', 200, 'INPUT', 20)]),                 // GST on wages
    bill(8, 'Mystery Shop', [line('429', 44, 'INPUT', 4.4), line('499', 10, 'INPUT', 1), line('999', 5, 'INPUT', 0.5)]),
    bill(9, 'Gas Co', [line('469', 110, 'INPUT', 10)], { LineAmountTypes: 'Inclusive' }), // 100 net, 10 GST: fine
    bill(10, 'Gas Co', [line('469', 100, 'INPUT', 7)]),                         // GST typed over
    bill(11, 'Void Co', [line('429', 999, 'INPUT', 99.9)], { Status: 'VOIDED' }),
  ];
  const moneyInAndOut = [{ Type: 'RECEIVE', BankTransactionID: 't1', Status: 'AUTHORISED', DateString: '2026-10-06T00:00:00', LineAmountTypes: 'Exclusive', Contact: { Name: 'Till' }, LineItems: [line('200', 500, 'EXEMPTOUTPUT', 0)] }];
  const creditNotes = [{ Type: 'ACCPAYCREDIT', CreditNoteID: 'c1', CreditNoteNumber: 'CN-1', Status: 'AUTHORISED', DateString: '2026-10-08T00:00:00', LineAmountTypes: 'Inclusive', Contact: { Name: 'Gas Co' }, LineItems: [line('469', 22, 'INPUT', 2)] }, { Type: 'ACCPAYCREDIT', CreditNoteID: 'c2', Status: 'VOIDED', LineItems: [line('469', 5, 'INPUT', 0.5)] }];
  const lines = documentLines({ invoices, moneyInAndOut, creditNotes });
  assert.equal(lines.length, 14);
  assert.deepEqual([lines.find((l) => l.id === 'c1').source, lines.find((l) => l.id === 'c1').netCents, lines.find((l) => l.id === 'c1').taxCents], ['supplier credit note', -2000, -200]);
  assert.equal(lines.find((l) => l.id === 'b9').netCents, 10000);
  assert.deepEqual(['b9', 't1', 'c1'].map((id) => lines.find((l) => l.id === id).debitCents), [10000, -50000, -2000]); // a bill adds to a cost, money received adds to income, a supplier credit takes from the cost
  const r = auditCoding({ accounts: chart, lines });
  const by = Object.fromEntries(r.findings.map((f) => [f.code, f]));
  assert.deepEqual(by['coded-to-missing-account'].items.map((i) => [i.account, i.lines, i.netCents]), [['499 Old Account', 1, 1000], ['999', 1, 500]]);
  assert.deepEqual(by['gst-on-wages'].items.map((i) => [i.account, i.netCents, i.taxCents]), [['477 Wages and Salaries', 20000, 2000]]);
  assert.deepEqual(by['sales-without-gst'].items.map((i) => [i.account, i.taxType, i.netCents]), [['200 Sales', 'EXEMPTOUTPUT', 50000]]);
  assert.deepEqual(by['gst-not-ten-percent'].items.map((i) => [i.account, i.lines]), [['469 Rent', 1]]);
  assert.deepEqual(by['coded-to-catch-all'].items.map((i) => [i.account, i.contact, i.netCents]), [['429 General Expenses', 'Mystery Shop', 4400]]);
  assert.deepEqual(by['supplier-coded-two-ways'].items.map((i) => [i.contact, i.usual.account, i.unusual[0].account, i.unusual[0].netCents]), [['Fresh Veg Co', '310 Food Purchases', '469 Rent', 5550]]);
  assert.equal(r.findings[0].level, 'fix');
});

test('audit: unreconciled items are counted per bank account with money in and out apart', () => {
  const bank = { AccountID: 'id-090' };
  const r = unreconciledSummary({ today: '2026-11-28', accounts: chart, unreconciled: {
    moneyInAndOut: [{ Type: 'SPEND', Total: 120.5, DateString: '2026-07-01T00:00:00', BankAccount: bank, Contact: { Name: 'Gas Co' } }, { Type: 'RECEIVE', Total: 300, DateString: '2026-11-20T00:00:00', BankAccount: bank }],
    payments: [{ PaymentType: 'ACCPAYPAYMENT', Amount: 80, Date: '/Date(1793491200000+0000)/', Account: bank, Invoice: { InvoiceNumber: 'INV-1', Contact: { Name: 'Fresh Veg Co' } } }],
    transfers: [{ Amount: 1000, DateString: '2026-11-25T00:00:00', FromBankAccount: bank, ToBankAccount: { AccountID: 'elsewhere' }, FromIsReconciled: false, ToIsReconciled: true }],
  } });
  assert.equal(r.count, 4);
  assert.equal(r.statementLinesRead, false);
  const b = r.banks[0];
  assert.equal(b.isBank, true);
  assert.deepEqual([b.bank, b.count, b.moneyInCents, b.moneyOutCents, b.oldest, b.over30Days, b.over90Days], ['090 Business Bank', 4, 30000, -120050, '2026-07-01', 1, 1]);
});

const report = (rows, net) => ({ Reports: [{ Rows: [
  { RowType: 'Header', Cells: [{ Value: '' }, { Value: 'Oct 2026' }] },
  { RowType: 'Section', Title: 'Income', Rows: rows.filter((r) => r[2] === 'in').map(([id, v]) => ({ RowType: 'Row', Cells: [{ Value: id, Attributes: [{ Id: 'account', Value: `id-${id}` }] }, { Value: v }] })) },
  { RowType: 'Section', Title: 'Less Operating Expenses', Rows: rows.filter((r) => r[2] !== 'in').map(([id, v]) => ({ RowType: 'Row', Cells: [{ Value: id, Attributes: [{ Id: 'account', Value: `id-${id}` }] }, { Value: v }] })) },
  { RowType: 'Section', Title: '', Rows: [{ RowType: 'Row', Cells: [{ Value: 'Net Profit' }, { Value: net }] }] },
] }] });

test('audit: the clear profit and loss is Xero’s own rows re-ordered, checked back to Xero’s net profit to the cent', async () => {
  const { reportRows, reportTotals } = await import('../src/xero.mjs');
  const good = report([['200', '50,000.00', 'in'], ['205', '9,000.10', 'in'], ['310', '17,000.05'], ['477', '15,000.00'], ['478', '1,800.00'], ['469', '4,000.00']], '21,200.05');
  const bad = report([['200', '100.00', 'in'], ['310', '40.00']], '59.99');
  const lost = report([['200', '100.00', 'in'], ['777', '40.00']], '60.00');
  const months = [['2026-08', good], ['2026-09', bad], ['2026-10', lost]].map(([month, body]) => ({ month, rows: reportRows(body), totals: reportTotals(body) }));
  const r = clearPnl({ accounts: chart, months });
  const [a, b, c] = r.months;
  assert.deepEqual([a.salesCents, a.foodCostCents, a.labourCents, a.runningCostsCents, a.netCents, a.agreesWithXero], [5900010, 1700005, 1680000, 400000, 2120005, true]);
  assert.deepEqual(a.salesByChannel, { 'In store': 5000000, 'Uber Eats': 900010 });
  assert.deepEqual([b.agreesWithXero, b.netCents, b.xeroNetCents], [false, null, 5999]);      // does not add up: no result shown
  assert.deepEqual([c.agreesWithXero, c.netCents, c.unplacedCents], [null, null, 4000]);        // an account not in the chart: not placed, no result
  assert.equal(r.allAgree, false);
  assert.equal(r.lines.find((l) => l.account === '205 Uber Eats Sales').channel, 'Uber Eats');
  assert.deepEqual(r.negative, []);
});

test('audit: the whole run reads both stores with GET only, reports what Xero would not let it read, and compares the stores', async () => {
  const methods = [];
  const fakeStore = (accounts, { refuseJournals = false } = {}) => createXero({ store: 's', tenantId: DEMO, getAccessToken: async () => 't', settings: loadSettings({}), audit: { record: () => ({ seq: 1 }) }, sleep: async () => {},
    fetcher: async (url, init) => {
      methods.push(init.method);
      const u = new URL(url); const path = u.pathname.split('/api.xro/2.0/')[1];
      if (path === 'Organisation') return Response.json({ Organisations: [{ Name: 'Demo Company (AU)', IsDemoCompany: true, SalesTaxBasis: 'ACCRUALS' }] });
      if (path === 'Accounts') return Response.json({ Accounts: accounts });
      if (path === 'TaxRates') return Response.json({ TaxRates: [{ Name: 'GST on Income', TaxType: 'OUTPUT', Status: 'ACTIVE', EffectiveRate: 10 }] });
      if (path === 'TrackingCategories') return Response.json({ TrackingCategories: [] });
      if (path === 'Reports/ProfitAndLoss') { assert.match(u.searchParams.get('fromDate'), /-01$/); return Response.json(report([['200', '1,000.00', 'in'], ['310', '300.00'], ['477', '350.00']], '350.00')); }
      if (path === 'Reports/TrialBalance') return Response.json({ Reports: [{ Rows: [{ RowType: 'Section', Title: 'Liabilities', Rows: [{ RowType: 'Row', Cells: [{ Value: 'Rounding (860)', Attributes: [{ Id: 'account', Value: 'id-860' }] }, { Value: '' }, { Value: '' }, { Value: '0.03' }, { Value: '' }] }] }] }] });
      if (path === 'Invoices') return Response.json({ Invoices: [bill(7, 'Temp Staff Co', [line('477', 200, 'INPUT', 20)])] });
      if (path === 'BankTransactions') return Response.json({ BankTransactions: u.searchParams.get('where')?.includes('IsReconciled') ? [{ Type: 'SPEND', Total: 12, DateString: '2026-11-01T00:00:00', BankAccount: { AccountID: 'id-090' } }] : [] });
      if (path === 'ManualJournals') return refuseJournals ? new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer error="insufficient_scope"' } }) : Response.json({ ManualJournals: [] });
      if (path === 'CreditNotes') return Response.json({ CreditNotes: [{ Type: 'ACCPAYCREDIT', CreditNoteID: 'c1', CreditNoteNumber: 'CN-1', Status: 'PAID', DateString: '2026-10-07T00:00:00', LineAmountTypes: 'Exclusive', Contact: { Name: 'Temp Staff Co' }, LineItems: [line('469', 30, 'INPUT', 3)] }] });
      if (path === 'Payments') return Response.json({ Payments: [] });
      if (path === 'BankTransfers') return Response.json({ BankTransfers: [] });
      return new Response('', { status: 404 });
    } });
  const result = await runSetupAudit({ today: '2026-11-28', links: { prospect: fakeStore(chart), grove: fakeStore(chart.filter((a) => a.Code !== '205'), { refuseJournals: true }) } });
  assert.ok(methods.length > 30 && methods.every((m) => m === 'GET'));
  assert.equal(result.months.length, 12);
  assert.equal(result.stores.prospect.pnl.allAgree, true);
  assert.equal(result.stores.prospect.pnl.months[0].netCents, 35000);
  assert.deepEqual(result.stores.prospect.clearing, [{ account: '860 Rounding', balanceCents: 3 }]);
  assert.equal(result.stores.prospect.unreconciled.count, 1);
  assert.deepEqual(result.stores.grove.notRead.map((n) => n.what), ['manual journals']);
  assert.equal(result.stores.grove.coding.read.journals, false);
  assert.deepEqual(result.match.differences.map((d) => d.kind), ['only-a']);
  const text = auditReport(result);
  assert.match(text, /## Prospect: Demo Company \(AU\) \(Xero demo company\)/);
  assert.match(text, /\| 2025-11 \| \$1,000\.00 \| \$300\.00 \| \$350\.00 \| \$0\.00 \| \$0\.00 \| \$350\.00 \| yes \|/);
  assert.match(text, /GST claimed on wages or super/);
  assert.match(text, /manual journals: Xero answered 401/);
  assert.match(text, /Only in Prospect \(1\)/);
  assert.match(text, /\*\*Bank accounts\*\*\n- 090 Business Bank/);
  assert.ok(!/STAX/.test(text));
});
