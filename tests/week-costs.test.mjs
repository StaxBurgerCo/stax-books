import test from 'node:test';
import assert from 'node:assert/strict';
import { dailyCosts } from '../src/week-costs.mjs';
import { payWeeks } from '../src/live-snapshot.mjs';

const accounts = [{ Code: '310', Name: 'Food', Type: 'DIRECTCOSTS' }, { Code: '445', Name: 'Electricity', Type: 'EXPENSE' }, { Code: '477', Name: 'Wages and Salaries', Type: 'EXPENSE' }, { Code: '826', Name: 'Superannuation Payable', Type: 'CURRLIAB' }, { Code: '211', Name: 'Sales - Tyro', Type: 'REVENUE' }];
const line = (code, amount, tax) => ({ AccountCode: code, LineAmount: amount, TaxAmount: tax, TaxType: 'INPUT' });

test('daily costs: bills, credits and bank spending by day before GST; wages, liabilities and sales left out', () => {
  const costs = dailyCosts({ accounts,
    invoices: [{ InvoiceID: 'b1', Type: 'ACCPAY', Status: 'AUTHORISED', DateString: '2026-11-17T00:00:00', LineAmountTypes: 'Inclusive', LineItems: [line('310', 1100, 100), line('445', 220, 20)] },
      { InvoiceID: 'b2', Type: 'ACCPAY', Status: 'DRAFT', DateString: '2026-11-17T00:00:00', LineAmountTypes: 'Inclusive', LineItems: [line('310', 999, 0)] }],
    creditNotes: [{ CreditNoteID: 'c1', Type: 'ACCPAYCREDIT', Status: 'PAID', DateString: '2026-11-18T00:00:00', LineAmountTypes: 'Exclusive', LineItems: [line('310', 50, 5)] }],
    moneyInAndOut: [{ BankTransactionID: 's1', Type: 'SPEND', Status: 'AUTHORISED', DateString: '2026-11-17T00:00:00', LineAmountTypes: 'Inclusive', LineItems: [line('310', 55, 5), line('477', 5000, 0), line('826', 700, 0)] },
      { BankTransactionID: 'r1', Type: 'RECEIVE', Status: 'AUTHORISED', DateString: '2026-11-17T00:00:00', LineAmountTypes: 'Inclusive', LineItems: [line('211', 3300, 300)] }] });
  assert.deepEqual(costs, [{ date: '2026-11-17', group: 'cos', netCents: 105000 }, { date: '2026-11-17', group: 'other', netCents: 20000 }, { date: '2026-11-18', group: 'cos', netCents: -5000 }]);

  const feed = (date) => ({ schema: 'stax-books-close', version: 1, site: 'prospect', date, closed: true, pulledAt: `${date}T22:00:00Z`, reconciliations: [{ id: `c-${date}`, level: 'site', createdAt: `${date}T12:45:00Z`, payments: [{ name: 'Tyro', sales: { recordedCents: 110000, countedCents: 110000 } }] }] });
  const feeds = ['16', '17', '18', '19', '20', '21', '22'].map((d) => feed(`2026-11-${d}`));
  const payrollState = { runs: { a: { id: 'a', status: 'POSTED', periodStart: '2026-11-16', periodEnd: '2026-11-22', paymentDate: '2026-11-24', totals: { grossCents: 150000, superCents: 18000 } } } };
  const [week] = payWeeks({ feeds, payrollState, today: '2026-12-02', costs, costsFrom: '2026-09-18' });
  // Sales 7 x 1100 = 7700 with GST, 7000 before. Food 1050 - 50, other 200, wages and super 1680.
  assert.deepEqual([week.salesCents, week.cosCents, week.otherCents, week.labourCents, week.resultCents, week.cosPct], [700000, 100000, 20000, 168000, 412000, 14.3]);
  // The read does not reach back to the start of the week, or was never made: no result is shown.
  assert.equal(payWeeks({ feeds, payrollState, today: '2026-12-02', costs, costsFrom: '2026-11-18' })[0].resultCents, null);
  assert.equal(payWeeks({ feeds, payrollState, today: '2026-12-02' })[0].resultCents, null);
});

test('live snapshot: till count faults are one line per store and kind, with the nights inside', async () => {
  const { buildLiveSnapshot } = await import('../src/live-snapshot.mjs');
  const night = (date, counted, float) => ({ schema: 'stax-books-close', version: 1, site: 'prospect', date, closed: true, pulledAt: `${date}T22:00:00Z`, reconciliations: [{ id: `c-${date}`, level: 'site', createdAt: `${date}T12:45:00Z`,
    payments: [{ name: 'Cash', sales: { recordedCents: 50000, countedCents: counted }, moneyInCents: float, moneyOutCents: null }] }] });
  const feeds = [night('2026-11-25', 105000, null), night('2026-11-26', 105000, null), night('2026-11-27', 105000, null), night('2026-11-28', 78000, 30000), night('2026-11-29', 79000, 30000), night('2026-11-30', 80000, 30000), night('2026-12-01', 80000, 30000)];
  const holds = buildLiveSnapshot({ today: '2026-12-02', closes: { prospect: feeds } }).holds.filter((h) => h.area === 'close');
  // Nights with no float entered are measured against the standing $550 float; these three match to the cent.
  assert.deepEqual(holds.map((h) => [h.who, h.kind]), [['Till count · 2 nights', 'Cash did not match the till at close']]);
  assert.match(holds.find((h) => /match/.test(h.kind)).detail, /Sat, 28 Nov: \$20\.00 short at close\. Sun, 29 Nov: \$10\.00 short at close/);
});

test('true profit: the week less loan repayments and other payments that are not costs; tax, super and wage payments are never counted twice', async () => {
  const { dailyBankOut } = await import('../src/week-costs.mjs');
  const { payWeeks } = await import('../src/live-snapshot.mjs');
  const chart = [...accounts, { Code: '900', Name: 'Loan - Made Up Finance', Type: 'TERMLIAB' }, { Code: '820', Name: 'GST', Type: 'CURRLIAB' }, { Code: '825', Name: 'PAYG Withholdings Payable', Type: 'CURRLIAB' }, { Code: '901', Name: 'Loan - Stax Golden Grove', Type: 'CURRLIAB' }, { Code: '710', Name: 'Kitchen Equipment', Type: 'FIXED' }];
  const spend = (date, lines, type = 'SPEND') => ({ Type: type, Status: 'AUTHORISED', DateString: `${date}T00:00:00`, LineAmountTypes: 'Exclusive', LineItems: lines });
  const out = dailyBankOut({ accounts: chart, moneyInAndOut: [spend('2026-11-17', [line('900', 994.69, 0)]), spend('2026-11-17', [line('820', 5000, 0), line('825', 3000, 0), line('826', 2000, 0), line('901', 700, 0)]), spend('2026-11-18', [line('710', 1000, 100), line('445', 200, 20)]), spend('2026-11-18', [line('900', 5000, 0)], 'RECEIVE')],
    invoices: [{ Type: 'ACCPAY', Status: 'AUTHORISED', DateString: '2026-11-19T00:00:00', LineAmountTypes: 'Exclusive', LineItems: [line('310', 1000, 100)] }] });
  assert.deepEqual(out, [{ date: '2026-11-17', group: 'bank', netCents: 99469 }, { date: '2026-11-18', group: 'bank', netCents: 100000 }, { date: '2026-11-18', group: 'gst', netCents: 2000 }, { date: '2026-11-19', group: 'gst', netCents: 10000 }]);
  const feed = (date) => ({ schema: 'stax-books-close', version: 1, site: 'prospect', date, closed: true, pulledAt: `${date}T22:00:00Z`, reconciliations: [{ id: `c-${date}`, level: 'site', createdAt: `${date}T12:45:00Z`, payments: [{ name: 'Tyro', sales: { recordedCents: 110000, countedCents: 110000 } }] }] });
  const feeds = ['16', '17', '18', '19', '20', '21', '22'].map((d) => feed(`2026-11-${d}`));
  const payrollState = { runs: { a: { id: 'a', status: 'POSTED', periodStart: '2026-11-16', periodEnd: '2026-11-22', paymentDate: '2026-11-24', totals: { grossCents: 200000, taxCents: 30000, superCents: 24000 } } } };
  const costs = [{ date: '2026-11-18', group: 'other', netCents: 20000 }, { date: '2026-11-19', group: 'cos', netCents: 100000 }];
  const [w] = payWeeks({ feeds, payrollState, today: '2026-12-02', costs, costsFrom: '2026-09-18', bankOut: out });
  // Sales 7 x $1,000 before GST, less $1,200 of costs, $2,240 of wages and super, and $1,994.69 of loan and equipment payments.
  assert.deepEqual([w.resultCents, w.bankOutCents, w.trueCents], [356000, 199469, 156531]);
  assert.deepEqual(w.taxAside, { gstCents: 70000 - 12000, withheldCents: 30000, superCents: 24000, totalCents: 112000 });
  assert.equal(payWeeks({ feeds, payrollState, today: '2026-12-02', costs, costsFrom: '2026-09-18' })[0].trueCents, null, 'no figure until the payments have been read');
});

test('fixed costs are whoever is paid regularly; everyone else is an extra; fryer oil is fixed', async () => {
  const { regularPayees, pileOf } = await import('../src/week-costs.mjs');
  const accounts = [{ Code: '310', Name: 'Food', Type: 'DIRECTCOSTS' }, { Code: '420', Name: 'Rent', Type: 'EXPENSE' }, { Code: '800', Name: 'Loan', Type: 'TERMLIAB' }];
  const bill = (who, date, code, amount) => ({ Type: 'ACCPAY', Status: 'PAID', InvoiceID: `${who}-${date}`, DateString: `${date}T00:00:00`, Contact: { Name: who }, LineAmountTypes: 'Exclusive', LineItems: [{ AccountCode: code, LineAmount: amount, TaxAmount: 0 }] });
  const spend = (who, date, code, amount) => ({ Type: 'SPEND', Status: 'AUTHORISED', BankTransactionID: `${who}-${date}`, DateString: `${date}T00:00:00`, Contact: { Name: who }, LineAmountTypes: 'Exclusive', LineItems: [{ AccountCode: code, LineAmount: amount, TaxAmount: 0 }] });
  const invoices = [...['2026-06-01', '2026-07-01', '2026-08-01', '2026-09-01'].map((d) => bill('Made Up Landlord', d, '420', 2000)), bill('Sample Signwriter', '2026-11-10', '420', 900), bill('Sample Signwriter', '2026-11-12', '420', 100),
    ...['2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23'].map((d) => bill('New Weekly Cleaner', d, '420', 150)), ...['2026-06-01', '2026-07-01', '2026-08-01', '2026-09-01'].map((d) => bill('Sample Meats', d, '310', 500))];
  const moneyInAndOut = ['2026-08-07', '2026-09-04', '2026-10-02', '2026-11-06'].map((d) => spend('Sample Lender', d, '800', 995));
  const regular = regularPayees({ invoices, moneyInAndOut, accounts, today: '2026-11-28' });
  assert.deepEqual(regular, ['made up landlord', 'new weekly cleaner', 'sample lender']);
  const set = new Set(regular);
  assert.deepEqual([pileOf('other', 'Made Up Landlord', set), pileOf('other', 'Sample Signwriter', set), pileOf('bank', 'Sample Lender', set), pileOf('bank', 'One Off Fridge', set), pileOf('cos', 'Sample Meats', set), pileOf('cos', 'Fatman Oil Pty Ltd', set)],
    ['fixed', 'extras', 'fixed', 'extras', 'cos', 'fixed']);
});
