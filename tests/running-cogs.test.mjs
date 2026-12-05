import test from 'node:test';
import assert from 'node:assert/strict';
import { runningCogs, supplierKey } from '../src/running-cogs.mjs';

const week = { weekStart: '2026-11-30', weekEnd: '2026-12-06', days: [
  ...['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03'].map((date) => ({ date, closed: true, salesCents: 500000, forecastCents: 480000 })),
  ...['2026-12-04', '2026-12-05', '2026-12-06'].map((date) => ({ date, closed: false, salesCents: null, forecastCents: 600000 }))] };
// Ten weeks of history: meat every week at $2,000, drinks every fourth week at $2,400, bread every week at $300.
const payees = [];
for (let w = 0; w < 10; w += 1) {
  const d = new Date(Date.parse('2026-09-21T00:00:00Z') + w * 7 * 86400000).toISOString().slice(0, 10);
  payees.push({ who: 'Meatco Sample Pty Ltd', date: d, group: 'cos', netCents: 200000 }, { who: 'Bakery Madeup', date: d, group: 'cos', netCents: 30000 });
  if (w % 4 === 0) payees.push({ who: 'Drinkco Sample', date: d, group: 'cos', netCents: 240000 });
}

test('running COGS: invoices and uncovered orders against 35% of where the week is heading, bulk stock set apart, the usual still to come', () => {
  const out = runningCogs({ week, payees, payeesFrom: '2026-09-21', targetBp: 3500,
    invoices: [{ supplier: 'Meatco Sample', date: '2026-12-01', cents: 210000 }, { supplier: 'Drinkco Sample', date: '2026-12-02', cents: 245600 }],
    orders: [{ supplier: 'Meatco Sample', delivery: '2026-12-01', cents: 205000 }, { supplier: 'Meatco Sample', delivery: '2026-12-05', cents: 150000, unpriced: true }, { supplier: 'Meatco Sample', delivery: '2026-12-12', cents: 999999 }] });
  assert.equal(out.salesSoFarCents, 2000000);
  assert.equal(out.headingCents, 3800000);
  assert.equal(out.budgetCents, 1330000);
  assert.deepEqual([out.invoicedCents, out.onOrderCents, out.unpricedOrders], [455600, 150000, 1]); // the order of 1 Dec is covered by its invoice
  const drinks = out.suppliers.find((s) => s.name === 'Drinkco Sample');
  assert.deepEqual([drinks.usualCents, drinks.stockCents], [72000, 173600]); // a month of drinks: one usual week counts, the rest is stock
  assert.equal(out.countedCents, 455600 + 150000 - 173600);
  assert.equal(out.expectedCents, 30000); // the bakery has not shown up yet
  assert.equal(out.roomCents, 1330000 - 432000);
  assert.equal(out.state, 'ok');
  assert.equal(out.trim, null);
});

test('running COGS: over the target names the supplier furthest above its usual week; no forecast means no verdict', () => {
  const over = runningCogs({ week: { ...week, days: week.days.map((d) => ({ ...d, salesCents: d.closed ? 100000 : null, forecastCents: 100000 })) }, payees, payeesFrom: '2026-09-21',
    invoices: [{ supplier: 'Meatco Sample', date: '2026-12-01', cents: 330000 }, { supplier: 'Bakery Madeup', date: '2026-12-01', cents: 31000 }] });
  assert.equal(over.state, 'over');
  assert.deepEqual(over.trim, { name: 'Meatco Sample', overUsualCents: 130000 });
  // A few dollars over the usual week is not a trim.
  const small = runningCogs({ week: { ...week, days: week.days.map((d) => ({ ...d, salesCents: d.closed ? 100000 : null, forecastCents: 100000 })) }, payees, payeesFrom: '2026-09-21',
    invoices: [{ supplier: 'Meatco Sample', date: '2026-12-01', cents: 209000 }, { supplier: 'Bakery Madeup', date: '2026-12-01', cents: 60000 }] });
  assert.deepEqual([small.state, small.trim], ['over', { name: 'Bakery Madeup', overUsualCents: 30000 }]);
  assert.equal(runningCogs({ week: { ...week, days: week.days.map((d) => ({ ...d, salesCents: d.closed ? 100000 : null, forecastCents: 100000 })) }, payees, payeesFrom: '2026-09-21', invoices: [{ supplier: 'Meatco Sample', date: '2026-12-01', cents: 249000 }, { supplier: 'Bakery Madeup', date: '2026-12-01', cents: 30400 }] }).trim.name, 'Meatco Sample');
  assert.equal(runningCogs({ week: { ...week, days: week.days.map((d) => ({ ...d, salesCents: d.closed ? 100000 : null, forecastCents: 100000 })) }, payees, payeesFrom: '2026-09-21', invoices: [{ supplier: 'Meatco Sample', date: '2026-12-01', cents: 209000 }, { supplier: 'Bakery Madeup', date: '2026-12-01', cents: 30400 }] }).trim, null);
  const blind = runningCogs({ week: { ...week, days: week.days.map((d) => ({ ...d, forecastCents: null })) }, invoices: [{ supplier: 'Meatco Sample', date: '2026-12-01', cents: 1 }] });
  assert.deepEqual([blind.state, blind.budgetCents, blind.roomCents], ['no-sales', null, null]);
  assert.equal(runningCogs({ week: null }), null);
  assert.equal(supplierKey("Nice 'n' Fresh - South"), supplierKey('Nice n Fresh Pty Ltd'));
});

test('running COGS: a supplier paid now and then and not billed this week still puts its average week in what is to come', () => {
  const out = runningCogs({ week, payees: [...payees, { who: 'Oneoff Sample', date: '2026-10-05', group: 'cos', netCents: 900000 }], payeesFrom: '2026-09-21', targetBp: 3500, invoices: [{ supplier: 'Meatco Sample', date: '2026-12-01', cents: 210000 }] });
  // Bread every week ($300) and drinks every fourth week (three buys of $2,400 over ten weeks is $720 a week). The one-off buy is left out.
  assert.deepEqual([out.expectedCents, out.expectedOccasionalCents], [30000 + 72000, 72000]);
});

test('running COGS: a weekly supplier part way through its week has the rest of its usual week still to come', () => {
  const part = runningCogs({ week, payees, payeesFrom: '2026-09-21', targetBp: 3500, invoices: [{ supplier: 'Meatco Sample', date: '2026-12-01', cents: 120000 }] });
  assert.deepEqual([part.expectedTopUpCents, part.expectedCents], [80000, 80000 + 30000 + 72000]);
  // Once every day is closed nothing is topped up.
  const done = runningCogs({ week: { ...week, days: week.days.map((d) => ({ ...d, closed: true, salesCents: 500000 })) }, payees, payeesFrom: '2026-09-21', invoices: [{ supplier: 'Meatco Sample', date: '2026-12-01', cents: 120000 }] });
  assert.equal(done.expectedTopUpCents, 0);
});

test('running COGS: a weekly supplier already over its usual week takes that off what the others still have to come', () => {
  const out = runningCogs({ week, payees, payeesFrom: '2026-09-21', targetBp: 3500, invoices: [{ supplier: 'Meatco Sample', date: '2026-12-01', cents: 120000 }, { supplier: 'Bakery Madeup', date: '2026-12-01', cents: 50000 }] });
  assert.equal(out.expectedTopUpCents, 80000 - 20000);
});

test('running COGS: a weekly supplier\'s usual week follows its last four weeks, not the whole history', () => {
  // Meat was $2,000 a week for ten weeks; make the last four $1,000.
  const quieter = payees.map((p) => (p.who.startsWith('Meatco') && p.date >= '2026-11-02' ? { ...p, netCents: 100000 } : p));
  const out = runningCogs({ week, payees: quieter, payeesFrom: '2026-09-21', invoices: [{ supplier: 'Meatco Sample', date: '2026-12-01', cents: 50000 }] });
  assert.equal(out.suppliers[0].usualCents, 100000);
});

test('running COGS: goods Xero holds this week from a supplier with no mailbox invoice are counted, and never twice', () => {
  const inWeek = [...payees, { who: 'Counter Sample Foods', date: '2026-12-02', group: 'cos', netCents: 40000 }, { who: 'Meatco Sample Pty Ltd', date: '2026-12-01', group: 'cos', netCents: 210000 }, { who: 'Rent Sample', date: '2026-12-01', group: 'other', netCents: 99999 }];
  const out = runningCogs({ week, payees: inWeek, payeesFrom: '2026-09-21', invoices: [{ supplier: 'Meatco Sample', date: '2026-12-01', cents: 210000 }] });
  assert.deepEqual([out.invoicedCents, out.inMailboxCents, out.inXeroCents], [250000, 210000, 40000]);
  assert.deepEqual(out.suppliers.map((s) => [s.name, s.inMailboxCents, s.inXeroCents]), [['Meatco Sample', 210000, 0], ['Counter Sample Foods', 0, 40000]]);
});

test('running COGS: a goods bill in Xero as a draft or awaiting approval counts for the week, marked not approved, never twice', async () => {
  const { unapprovedBills } = await import('../src/week-costs.mjs');
  const accounts = [{ Code: '310', Name: 'Food', Type: 'DIRECTCOSTS' }, { Code: '400', Name: 'Rent', Type: 'EXPENSE' }];
  const bill = (name, Status, SubTotal, code, date = '2026-12-02') => ({ Type: 'ACCPAY', Status, DateString: `${date}T00:00:00`, Contact: { Name: name }, SubTotal, Total: SubTotal * 1.1, TotalTax: SubTotal * 0.1, LineItems: code ? [{ AccountCode: code }] : [{}] });
  const rows = unapprovedBills({ accounts, from: '2026-11-20', bills: [bill('Smallgoods Sample', 'DRAFT', 884.5, '310'), bill('Meatco Sample Pty Ltd', 'SUBMITTED', 300, null), bill('Landlord Sample', 'DRAFT', 2000, '400'), bill('Smallgoods Sample', 'AUTHORISED', 50, '310'), bill('Old Sample', 'DRAFT', 10, '310', '2026-10-01')] });
  assert.deepEqual(rows.map((r) => [r.who, r.netCents, r.status, r.group]), [['Landlord Sample', 200000, 'draft', 'other'], ['Smallgoods Sample', 88450, 'draft', 'cos'], ['Meatco Sample', 30000, 'awaiting approval', null]]);
  const out = runningCogs({ week, payees, payeesFrom: '2026-09-21', unapproved: rows, invoices: [] });
  // Rent is not goods. The uncoded Meatco bill counts because Meatco's earlier bills were goods.
  assert.deepEqual([out.invoicedCents, out.inXeroCents, out.notApprovedCents], [118450, 118450, 118450]);
  assert.deepEqual(out.xeroByStatus, { draft: { bills: 1, cents: 88450 }, 'awaiting approval': { bills: 1, cents: 30000 } });
  // With Meatco's invoice read from the mailbox this week, its draft in Xero is the same goods and is not added again.
  const both = runningCogs({ week, payees, payeesFrom: '2026-09-21', unapproved: rows, invoices: [{ supplier: 'Meatco Sample', date: '2026-12-02', cents: 30000 }] });
  assert.deepEqual([both.invoicedCents, both.notApprovedCents], [118450, 88450]);
});
