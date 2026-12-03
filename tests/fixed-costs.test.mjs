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

test('money one store pays the other for costs is a reimbursement: never fixed, a cost where it is paid, taken off where it is paid back', async () => {
  const { withReimbursements } = await import('../src/live-snapshot.mjs');
  const { pileOf } = await import('../src/week-costs.mjs');
  const names = { prospect: 'Prospect', grove: 'Golden Grove' };
  assert.equal(pileOf('other', 'STAX (MADE UP) PTY LTD', new Set(['stax made up pty ltd']), { fixedKind: true }), 'extras');
  assert.equal(pileOf('cos', 'STAX (MADE UP) PTY LTD', new Set()), 'cos');
  const deposits = {
    prospect: { payees: [{ date: '2026-11-03', group: 'cos', who: 'Sample Meats', netCents: 90000 }], costs: [{ date: '2026-11-03', group: 'cos', netCents: 90000 }] },
    grove: { payees: [{ date: '2026-11-04', group: 'cos', who: 'STAX (MADE UP) PTY LTD', netCents: 60000 }, { date: '2026-11-04', group: 'bank', who: 'Stax Sample', netCents: 500000 }], costs: [{ date: '2026-11-04', group: 'cos', netCents: 60000 }] },
  };
  const out = withReimbursements(deposits, names);
  assert.deepEqual(out.prospect.payees.at(-1), { date: '2026-11-04', group: 'cos', who: 'Paid back by Golden Grove', netCents: -60000 });
  assert.equal(out.prospect.costs.reduce((t, x) => t + x.netCents, 0), 30000);
  assert.equal(out.grove.payees.length, 2);
  // The store paid back already takes it off in its own books: not taken off twice.
  deposits.prospect.payees.push({ date: '2026-11-04', group: 'cos', who: 'Stax (Made Up) GG Pty Ltd', netCents: -60000 });
  assert.equal(withReimbursements(deposits, names).prospect.payees.length, 2);
  // A store not read yet gets nothing invented.
  assert.equal(withReimbursements({ grove: deposits.grove }, names).prospect.payees, null);
});

test('a payee is shown under one plain name: no way of paying, no company suffix, and Coca-Cola as CCA', async () => {
  const { plainPayee } = await import('../src/week-costs.mjs');
  assert.equal(plainPayee('Coca-Cola Europacific Partners Australia Pty Limited [Direct Debit]'), 'Coca-Cola (CCA)');
  assert.equal(plainPayee('MYCCA'), 'Coca-Cola (CCA)');
  const { pileOf } = await import('../src/week-costs.mjs');
  // Coca-Cola is drinks: COGS, even as a steady direct debit coded off the cost of goods accounts.
  assert.equal(pileOf('other', 'Coca-Cola (CCA)', new Set(['coca cola cca']), { fixedKind: true }), 'cos');
  assert.equal(pileOf('bank', 'Coca-Cola Europacific Partners Australia Pty Limited [Direct Debit]', new Set()), 'cos');
  assert.equal(plainPayee('Sample Insurance [Direct Debit]'), 'Sample Insurance');
  assert.equal(plainPayee('Sample Meats Pty Ltd'), 'Sample Meats');
  assert.equal(plainPayee('Sample Occasions'), 'Sample Occasions');
});
