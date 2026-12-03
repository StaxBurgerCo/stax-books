import test from 'node:test';
import assert from 'node:assert/strict';
import { costsByPayee, dailyBankOut, regularPayees, cosHeavyPayees, pileOf, fixedShare } from '../src/week-costs.mjs';

const accounts = [{ Code: '310', Name: 'Food', Type: 'DIRECTCOSTS' }, { Code: '420', Name: 'Rent', Type: 'OVERHEADS' }, { Code: '450', Name: 'General Expenses', Type: 'EXPENSE' }, { Code: '800', Name: 'Tax Clearing', Type: 'CURRLIAB' }, { Code: '900', Name: 'Sample Loan', Type: 'TERMLIAB' }];
const spend = (id, date, who, code, amount) => ({ BankTransactionID: id, Type: 'SPEND', Status: 'AUTHORISED', DateString: `${date}T00:00:00`, LineAmountTypes: 'Exclusive', Contact: { ContactID: who, Name: who }, LineItems: [{ AccountCode: code, LineAmount: amount, TaxAmount: 0 }] });
const months = ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11'];
const money = [
  ...months.map((m, i) => spend(`loan-${i}`, `${m}-05`, 'Made Up Finance', '900', 500)),
  ...months.map((m, i) => spend(`shop-${i}`, `${m}-09`, 'Sample Hardware', '450', [20, 310, 45, 900, 60, 150][i])),
  ...months.map((m, i) => spend(`rent-${i}`, `${m}-01`, 'Made Up Landlord', '420', 4000)),
  ...months.map((m, i) => spend(`tax-${i}`, `${m}-21`, 'ATO', '800', 3000)),
  ...months.map((m, i) => spend(`food-${i}`, `${m}-03`, 'Sample Packaging', '310', 800)),
  spend('pack-x', '2026-10-04', 'Sample Packaging', '450', 100),
  spend('job-1', '2026-10-14', 'Sample Painter', '420', 900),
  ...months.map((m, i) => spend(`ic-${i}`, `${m}-15`, 'Stax (Made Up) Pty Ltd', '900', 3000)),
];

test('fixed costs: steady regular payees and fixed kinds of account are fixed; shops, the tax office and food suppliers are not', () => {
  const payees = costsByPayee({ moneyInAndOut: money, accounts });
  assert.ok(!payees.some((p) => p.who === 'ATO' || /Stax/.test(p.who)));
  assert.ok(!dailyBankOut({ moneyInAndOut: money, accounts }).some((r) => r.group === 'bank' && r.netCents === 300000));
  const regular = new Set(regularPayees({ payees, today: '2026-12-02' })), cosHeavy = new Set(cosHeavyPayees(payees));
  assert.deepEqual([...regular], ['made up finance', 'made up landlord']);
  assert.deepEqual([...cosHeavy], ['sample packaging']);
  const pile = (who) => { const p = payees.find((x) => x.who === who && x.group !== 'cos'); return pileOf(p.group, p.who, regular, { fixedKind: p.fixedKind, cosHeavy }); };
  assert.deepEqual(['Made Up Finance', 'Made Up Landlord', 'Sample Hardware', 'Sample Packaging', 'Sample Painter'].map(pile), ['fixed', 'fixed', 'extras', 'cos', 'extras']);
});

test('fixed costs: each fixed cost has one weekly share over the year, the same every week', () => {
  const payees = costsByPayee({ moneyInAndOut: money, accounts });
  const share = fixedShare({ payees, regular: regularPayees({ payees, today: '2026-12-02' }), cosHeavy: cosHeavyPayees(payees), today: '2026-12-02' });
  assert.deepEqual(share.map((x) => x.who), ['Made Up Landlord', 'Made Up Finance']);
  // $24,000 of rent over the 26 and a bit weeks since it was first paid.
  assert.equal(share[0].cents, Math.round(2400000 / ((Date.parse('2026-12-02') - Date.parse('2026-06-01')) / (7 * 86400000))));
});

test('money one store pays the other for costs is a reimbursement: a cost where it is paid, taken off where it is paid back', async () => {
  const { withReimbursements } = await import('../src/live-snapshot.mjs');
  const names = { prospect: 'Prospect', grove: 'Golden Grove' };
  const deposits = {
    prospect: { fixedShare: [{ who: 'Sample Landlord', cents: 100000 }], payees: [] },
    grove: { fixedShare: [{ who: 'STAX (MADE UP) PTY LTD', cents: 60000 }, { who: 'Sample Power', cents: 20000 }], payees: [] },
  };
  const out = withReimbursements(deposits, names);
  assert.deepEqual(out.prospect.at(-1), { who: 'Paid back by Golden Grove', cents: -60000, reimbursement: true });
  assert.equal(out.prospect.reduce((t, x) => t + x.cents, 0), 40000);
  assert.equal(out.grove.reduce((t, x) => t + x.cents, 0), 80000);
  assert.equal(out.grove[0].reimbursement, true);
  // The store paid back already takes it off in its own books: not taken off twice.
  deposits.prospect.payees = [{ date: '2026-11-02', group: 'other', who: 'Stax (Made Up) GG Pty Ltd', netCents: -60000 }];
  assert.equal(withReimbursements(deposits, names).prospect.length, 1);
  // A store not read yet gets nothing invented.
  assert.equal(withReimbursements({ grove: deposits.grove }, names).prospect, null);
});
