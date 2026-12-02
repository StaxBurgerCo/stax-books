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
  const feeds = [night('2026-11-25', 80000, null), night('2026-11-26', 80000, null), night('2026-11-27', 80000, null), night('2026-11-28', 78000, 30000), night('2026-11-29', 79000, 30000), night('2026-11-30', 80000, 30000), night('2026-12-01', 80000, 30000)];
  const holds = buildLiveSnapshot({ today: '2026-12-02', closes: { prospect: feeds } }).holds.filter((h) => h.area === 'close');
  assert.deepEqual(holds.map((h) => [h.who, h.kind]).sort(), [['Till count · 2 nights', 'Cash did not match the till at close'], ['Till count · 3 nights', 'Cash float unknown: no "money in" was entered at close']]);
  assert.match(holds.find((h) => /float/.test(h.kind)).detail, /Wed, 25 Nov, Thu, 26 Nov, Fri, 27 Nov/);
  assert.match(holds.find((h) => /match/.test(h.kind)).detail, /Sat, 28 Nov: \$20\.00 short at close\. Sun, 29 Nov: \$10\.00 short at close/);
});
