import test from 'node:test';
import assert from 'node:assert/strict';
import { basWorking, taxSetup, statementPeriods } from '../src/bas-working.mjs';

const taxRates = [{ TaxType: 'OUTPUT', ReportTaxType: 'OUTPUT' }, { TaxType: 'INPUT', ReportTaxType: 'INPUT' }, { TaxType: 'CAPEXINPUT', ReportTaxType: 'CAPEXINPUT' }, { TaxType: 'EXEMPTEXPENSES', ReportTaxType: 'EXEMPTEXPENSES' },
  { TaxType: 'EXEMPTOUTPUT', ReportTaxType: 'EXEMPTOUTPUT' }, { TaxType: 'BASEXCLUDED', ReportTaxType: 'BASEXCLUDED' }, { TaxType: 'TAX001', ReportTaxType: 'INPUT' }];
const line = (code, amount, tax, type) => ({ AccountCode: code, LineAmount: amount, TaxAmount: tax, TaxType: type });
const bill = (id, date, lines, extra = {}) => ({ InvoiceID: id, InvoiceNumber: id.toUpperCase(), Type: 'ACCPAY', Status: 'PAID', DateString: `${date}T00:00:00`, LineAmountTypes: 'Inclusive', Total: lines.reduce((t, l) => t + l.LineAmount, 0), LineItems: lines, ...extra });
const bank = (id, type, date, lines) => ({ BankTransactionID: id, Type: type, Status: 'AUTHORISED', DateString: `${date}T00:00:00`, LineAmountTypes: 'Inclusive', LineItems: lines });
const docs = {
  taxRates,
  moneyInAndOut: [bank('r1', 'RECEIVE', '2026-10-05', [line('211', 11000, 1000, 'OUTPUT')]), bank('r2', 'RECEIVE', '2026-10-06', [line('260', 500, 0, 'EXEMPTOUTPUT')]), bank('r3', 'RECEIVE', '2026-09-30', [line('211', 9999, 909, 'OUTPUT')]),
    bank('s1', 'SPEND', '2026-10-07', [line('404', 55, 5, 'INPUT'), line('800', 300, 0, 'BASEXCLUDED')]), bank('s2', 'SPEND', '2026-10-08', [line('211', 22, 2, 'OUTPUT')])],
  invoices: [bill('b1', '2026-10-10', [line('310', 2200, 200, 'INPUT'), line('310', 100, 0, 'EXEMPTEXPENSES')]), bill('b2', '2026-09-20', [line('710', 3300, 300, 'CAPEXINPUT')]), bill('b3', '2026-10-12', [line('310', 110, 10, 'TAX001')], { Status: 'AUTHORISED' }),
    bill('b4', '2026-10-13', [line('310', 999, 0, 'DRAFTONLY')], { Status: 'DRAFT' })],
  creditNotes: [{ CreditNoteID: 'c1', CreditNoteNumber: 'C-1', Type: 'ACCPAYCREDIT', Status: 'PAID', DateString: '2026-10-15T00:00:00', LineAmountTypes: 'Inclusive', Total: 220, LineItems: [line('310', 220, 20, 'INPUT')],
    Allocations: [{ Amount: 220, DateString: '2026-10-16T00:00:00', Invoice: { InvoiceID: 'b1', InvoiceNumber: 'B1' } }] }],
  manualJournals: [],
  payRuns: [{ PayRunStatus: 'POSTED', PaymentDate: '2026-10-13T00:00:00', Wages: 10000.5, Tax: 2000.9 }, { PayRunStatus: 'POSTED', PaymentDate: '2026-11-10T00:00:00', Wages: 9000, Tax: 1800 }, { PayRunStatus: 'DRAFT', PaymentDate: '2026-11-17T00:00:00', Wages: 1, Tax: 1 },
    { PayRunStatus: 'POSTED', PaymentDate: '2026-09-29T00:00:00', Wages: 7, Tax: 7 }],
};

test('BAS working, accruals: every line is placed by its tax class on its own date', () => {
  const w = basWorking({ basis: 'accruals', from: '2026-10-01', to: '2026-12-31', ...docs });
  // Sales: 11000 + 500 less the 22 refund. Purchases: 55 + 2200 + 100 + 110 less the 220 credit; September's capital bill is outside.
  assert.deepEqual(w.figures.labels, { G1: 11478, G3: 500, G10: 0, G11: 2245, '1A': 998, '1B': 195, W1: 19000, W2: 3800 });
  assert.deepEqual([w.figures['8A'], w.figures['8B'], w.figures.net, w.figures.direction], [4798, 195, 4603, 'pay']);
  assert.deepEqual(w.months.map((m) => [m.month, m.grossCents, m.withheldCents, m.payRuns]), [['2026-10', 1000050, 200090, 1], ['2026-11', 900000, 180000, 1]]);
  assert.equal(w.complete, true);
});

test('BAS working, cash: a bill counts when it is paid, for the part paid; an unread bill or an unknown tax rate makes it incomplete', () => {
  const payments = [
    { Status: 'AUTHORISED', DateString: '2026-10-20T00:00:00', Amount: 1150, Invoice: { InvoiceID: 'b1', InvoiceNumber: 'B1' } },
    { Status: 'AUTHORISED', DateString: '2026-10-21T00:00:00', Amount: 3300, Invoice: { InvoiceID: 'b2', InvoiceNumber: 'B2' } },
    { Status: 'AUTHORISED', DateString: '2026-10-22T00:00:00', Amount: 80, Invoice: { InvoiceID: 'old', InvoiceNumber: 'OLD-1' } },
    { Status: 'DELETED', DateString: '2026-10-22T00:00:00', Amount: 110, Invoice: { InvoiceID: 'b3' } },
    { Status: 'AUTHORISED', DateString: '2027-01-02T00:00:00', Amount: 110, Invoice: { InvoiceID: 'b3' } }];
  const w = basWorking({ basis: 'cash', from: '2026-10-01', to: '2026-12-31', ...docs, payments });
  // b1: half paid in cash (1100 + 50, GST 100) and 220 of it settled by the credit (which nets to nothing). b2, dated September, is paid in October: capital 3300, GST 300. The part shares round to the cent per line.
  assert.deepEqual(w.figures.labels, { G1: 11478, G3: 500, G10: 3300, G11: 1205, '1A': 998, '1B': 404, W1: 19000, W2: 3800 });
  assert.equal(w.complete, false);
  assert.deepEqual(w.notCounted, [{ what: 'A payment of OLD-1 that Books has not read', cents: 8000 }]);
  const odd = basWorking({ basis: 'accruals', from: '2026-10-01', to: '2026-12-31', ...docs, moneyInAndOut: [bank('x', 'SPEND', '2026-10-09', [line('404', 10, 1, 'MYSTERY')])] });
  assert.deepEqual(odd.notPlaced, [{ taxType: 'MYSTERY', lines: 1, grossCents: 1000 }]);
  assert.throws(() => basWorking({ basis: null, from: '2026-10-01', to: '2026-12-31' }), /cash or accruals/);
});

test('tax set-up and periods come from what Xero says', () => {
  assert.deepEqual(taxSetup({ SalesTaxBasis: 'CASH', SalesTaxPeriod: 'QUARTERLY1' }), { basis: 'cash', basisInXero: 'CASH', cycle: 'quarterly', periodInXero: 'QUARTERLY1' });
  assert.deepEqual(taxSetup({ SalesTaxBasis: 'ACCRUALS', SalesTaxPeriod: 'MONTHLY' }).cycle, 'monthly');
  assert.deepEqual(taxSetup({}), { basis: null, basisInXero: null, cycle: null, periodInXero: null });
  assert.deepEqual(statementPeriods('quarterly', '2026-12-02'), { current: { from: '2026-10-01', to: '2026-12-31' }, last: { from: '2026-07-01', to: '2026-09-30' } });
  assert.deepEqual(statementPeriods('monthly', '2026-01-15'), { current: { from: '2026-01-01', to: '2026-01-31' }, last: { from: '2025-12-01', to: '2025-12-31' } });
  assert.deepEqual(statementPeriods('quarterly', '2026-02-10').last, { from: '2025-10-01', to: '2025-12-31' });
});

test('server: the BAS page works each store out on the basis Xero holds, look-only, and refuses to guess one', async () => {
  const { createBooksServer } = await import('../src/server.mjs');
  const { hashPassword } = await import('../src/owner-access.mjs');
  const { mkdtempSync } = await import('node:fs'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const PASSWORD = 'a made up owner password';
  const env = { BOOKS_PUBLIC_URL: 'https://books.example.com', BOOKS_OWNER_PASSWORD_HASH: hashPassword(PASSWORD), BOOKS_KEY: 'ab'.repeat(32), BOOKS_DATA_DIR: mkdtempSync(join(tmpdir(), 'books-')) };
  const calls = [];
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Adelaide' }).format(new Date());
  const fetcher = async (url, init = {}) => {
    const u = new URL(url), tenant = init.headers['xero-tenant-id'];
    calls.push(`${init.method ?? 'GET'} ${u.pathname}`);
    const first = ['1', null].includes(u.searchParams.get('page'));
    if (u.pathname.endsWith('/Organisation')) return Response.json({ Organisations: [tenant === 't-p' ? { SalesTaxBasis: 'ACCRUALS', SalesTaxPeriod: 'QUARTERLY1' } : { SalesTaxBasis: 'NONE' }] });
    if (u.pathname.endsWith('/Accounts')) return Response.json({ Accounts: [{ AccountID: 'gst', Name: 'GST', SystemAccount: 'GST', Type: 'CURRLIAB' }, { AccountID: 'loan', Name: tenant === 't-p' ? 'Loan - Stax Golden Grove' : 'Loan - Prospect', Type: 'CURRLIAB' }] });
    if (u.pathname.endsWith('/Reports/TrialBalance')) return Response.json({ Reports: [{ Rows: [{ RowType: 'Section', Title: 'Liabilities', Rows: [
      { RowType: 'Row', Cells: [{ Value: 'GST', Attributes: [{ Id: 'account', Value: 'gst' }] }, { Value: '' }, { Value: '' }, { Value: '' }, { Value: '1000.00' }] },
      { RowType: 'Row', Cells: [{ Value: 'Loan', Attributes: [{ Id: 'account', Value: 'loan' }] }, { Value: '' }, { Value: '' }, { Value: tenant === 't-p' ? '250.00' : '' }, { Value: tenant === 't-p' ? '' : '200.00' }] }] }] }] });
    if (u.pathname.endsWith('/TaxRates')) return Response.json({ TaxRates: taxRates });
    if (u.pathname.endsWith('/BankTransactions')) return Response.json({ BankTransactions: first ? [bank('r1', 'RECEIVE', today, [line('211', 11000, 1000, 'OUTPUT')])] : [] });
    return Response.json({});
  };
  const xero = { status: () => ({ configured: true, readOnly: true, stores: [] }), linkFor: (store) => ({ store, tenantId: store === 'prospect' ? 't-p' : 't-g', expected: { legalName: 'Made Up Pty Ltd', abn: '11111111111' }, getAccessToken: async () => 'token' }) };
  const server = createBooksServer({ env, fetcher, runs: { status: () => [], invoiceResults: () => [] }, connections: { xero, mail: null } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/bas`, { redirect: 'manual' })).status, 303);
    const signIn = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base }, body: new URLSearchParams({ password: PASSWORD }) });
    const cookie = signIn.headers.get('set-cookie').split(';')[0];
    const html = await (await fetch(`${base}/bas`, { headers: { cookie } })).text();
    for (const text of ['Prospect · GST on an accruals basis, reported quarterly', '$11,000', 'To pay so far', '$1,000', 'No GST basis or period is set in Xero', 'Books lodges nothing', 'Balances in Xero today', 'GST owed <span class="pill">Agrees</span>', 'Loan between the two companies', '$50.00 apart']) assert.ok(html.includes(text), text);
    assert.ok(calls.every((c) => c.startsWith('GET ')));
  } finally { server.close(); }
});

test('how the owner lodges wins over the period Xero holds, and the difference is kept to show', () => {
  assert.deepEqual([taxSetup({ SalesTaxBasis: 'CASH', SalesTaxPeriod: 'MONTHLY' }, { cycle: 'quarterly' })].map((s) => [s.cycle, s.cycleInXero]), [['quarterly', 'monthly']]);
  assert.equal(taxSetup({ SalesTaxBasis: 'CASH', SalesTaxPeriod: 'QUARTERLY1' }, { cycle: 'quarterly' }).cycleInXero, undefined);
  assert.equal(taxSetup({ SalesTaxBasis: 'CASH', SalesTaxPeriod: 'MONTHLY' }).cycle, 'monthly');
});

test('payees with one bank account are one row, and an account that names a person shows only what it is', async () => {
  const { sameAccount, plainAccount } = await import('../src/server.mjs');
  const rows = sameAccount([{ supplierId: 'a', name: 'Sample Produce', bsb: '000-000', accountEnding: '123', accountName: 'Sample' }, { supplierId: 'b', name: 'Sample Produce SA Pty Ltd', bsb: '000-000', accountEnding: '123', accountName: 'Sample' }, { supplierId: 'c', name: 'Other', bsb: '000-001', accountEnding: '123', accountName: 'Other' }]);
  assert.deepEqual(rows.map((r) => [r.name, r.also]), [['Sample Produce', ['Sample Produce SA']], ['Other', []]]);
  assert.equal(plainAccount('Loan - Made Up Person'), 'Loan');
  assert.equal(plainAccount('Made Up Person Drawings'), 'Drawings');
  assert.equal(plainAccount('Loan - Prospect'), 'Loan - Prospect');
  assert.equal(plainAccount('Loan - Stax Holdings Pty Ltd'), 'Loan - Stax Holdings Pty Ltd');
  assert.equal(plainAccount('Cost of Goods Sold'), 'Cost of Goods Sold');
});
