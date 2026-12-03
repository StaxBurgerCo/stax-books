import test from 'node:test';
import assert from 'node:assert/strict';
import { profitFromXero, profitPeriods, unreconciledSummary } from '../src/xero-profit.mjs';

const row = (section, name, cents) => ({ section, name, accountId: `a-${name}`, cents });
const rows = [row('Trading Income', 'Sales - Tyro', 3000000), row('Trading Income', 'Sales - Cash', 200000), row('Cost of Sales', 'COGS - Meat', 900000),
  row('Operating Expenses', 'Wages and Salaries', 800000), row('Operating Expenses', 'Bank Fees', 4500), row('Operating Expenses', 'Merchant Fees - Tyro', 25000), row('Operating Expenses', 'Depreciation', 30000), row('Other Income', 'Interest Income', 100)];

test('xero profit: income, cost of sales, expenses and net are Xero\'s own lines, proven against its net profit', () => {
  const p = profitFromXero(rows, { 'Net Profit': 1440600 });
  assert.deepEqual([p.incomeCents, p.costOfSalesCents, p.expensesCents, p.netCents, p.feesCents, p.proven], [3200100, 900000, 859500, 1440600, 29500, true]);
  assert.deepEqual(p.fees.map((f) => f.name), ['Bank Fees', 'Merchant Fees - Tyro']);
  // Parts that do not add up to Xero's net profit, or a section Books cannot place: not proven, so nothing is shown.
  assert.equal(profitFromXero(rows, { 'Net Profit': 1 }).proven, false);
  const odd = profitFromXero([...rows, row('Something Else', 'Mystery', 5)], null);
  assert.deepEqual([odd.proven, odd.unplaced], [false, ['Something Else']]);
});

test('xero profit: the last whole Monday to Sunday weeks and the month to date', () => {
  const { weeks, month } = profitPeriods('2026-12-03', 2);
  assert.deepEqual(weeks, [{ from: '2026-11-16', to: '2026-11-22' }, { from: '2026-11-23', to: '2026-11-29' }]);
  assert.deepEqual(month, { from: '2026-12-01', to: '2026-12-03' });
  assert.equal(profitPeriods('2026-11-30', 1).weeks[0].to, '2026-11-29', 'on a Monday the week just ended is the last one');
});

test('xero profit: what Xero holds that is not matched to a bank line, as counts and totals', () => {
  const u = unreconciledSummary({ moneyInAndOut: [{ Type: 'SPEND', Status: 'AUTHORISED', Total: 12.5, DateString: '2026-11-20T00:00:00' }, { Type: 'RECEIVE', Status: 'AUTHORISED', Total: 100, DateString: '2026-11-25T00:00:00' }, { Type: 'SPEND', Status: 'DELETED', Total: 9 }],
    payments: [{ Amount: 40, DateString: '2026-11-18T00:00:00' }], transfers: [{}] });
  assert.deepEqual(u, { spend: { count: 1, cents: 1250 }, receive: { count: 1, cents: 10000 }, payments: { count: 1, cents: 4000 }, notThroughBank: { count: 0 }, transfers: { count: 1 }, count: 4, oldest: '2026-11-18' });
  // With the chart of accounts: a payment through a clearing account is never waiting on a bank line, and Xero's own date form is read.
  const accounts = [{ AccountID: 'bank-1', Type: 'BANK' }, { AccountID: 'clear-1', Type: 'CURRLIAB' }];
  const v = unreconciledSummary({ payments: [{ Amount: 40, Date: '/Date(1795651200000+0000)/', Account: { AccountID: 'bank-1' } }, { Amount: 9000, Date: '/Date(1790000000000+0000)/', Account: { AccountID: 'clear-1' } }] }, accounts);
  assert.deepEqual([v.payments, v.notThroughBank, v.count, v.oldest], [{ count: 1, cents: 4000 }, { count: 1 }, 1, new Date(1795651200000).toISOString().slice(0, 10)]);
});

test('live snapshot: a pay week carries Xero\'s profit only for exactly its dates and only when proven', async () => {
  const { payWeeks } = await import('../src/live-snapshot.mjs');
  const run = (id, start, end) => ({ id, status: 'POSTED', periodStart: start, periodEnd: end, paymentDate: end, totals: { grossCents: 100000, superCents: 12000 } });
  const payrollState = { runs: { a: run('a', '2026-11-16', '2026-11-22'), b: run('b', '2026-11-23', '2026-11-29') } };
  const profit = { weeks: [{ from: '2026-11-16', to: '2026-11-22', proven: true, incomeCents: 5, costOfSalesCents: 1, expensesCents: 2, netCents: 2, feesCents: 1 }, { from: '2026-11-23', to: '2026-11-29', proven: false, netCents: 9 }] };
  const weeks = payWeeks({ payrollState, today: '2026-12-03', profit });
  assert.deepEqual(weeks.map((w) => w.xero), [{ incomeCents: 5, costOfSalesCents: 1, expensesCents: 2, netCents: 2, feesCents: 1 }, null]);
});

test('live snapshot: two posted pay runs for the same dates are one week, with their wages added', async () => {
  const { payWeeks } = await import('../src/live-snapshot.mjs');
  const run = (id, gross) => ({ id, status: 'POSTED', periodStart: '2026-11-16', periodEnd: '2026-11-22', paymentDate: '2026-11-24', totals: { grossCents: gross, superCents: 1200, taxCents: 100 } });
  const weeks = payWeeks({ payrollState: { runs: { a: run('a', 100000), b: run('b', 5000) } }, today: '2026-12-03' });
  assert.deepEqual(weeks.map((w) => [w.weekStart, w.wagesCents, w.superCents]), [['2026-11-16', 105000, 2400]]);
});
