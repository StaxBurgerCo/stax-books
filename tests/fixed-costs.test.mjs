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
  // Six monthly rents of $4,000: the five before the latest, over the weeks from the first to the latest.
  assert.deepEqual([share[0].cents, share[0].paid, share[0].yearCents], [91503, 6, 2400000]);
});

test('fixed costs: a yearly premium billed at once and a monthly instalment are never counted as weekly', () => {
  const row = (who, date, netCents) => ({ who, date, netCents, group: 'other', fixedKind: true });
  const month = (who, cents, months) => months.map((m) => row(who, `2026-${String(m).padStart(2, '0')}-05`, cents));
  const regular = ['sample funder', 'sample cover', 'sample rent', 'sample lump'];
  const share = Object.fromEntries(fixedShare({ regular, today: '2026-12-02', payees: [
    ...month('Sample Funder', 109751, [9, 10, 11]),                       // three monthly instalments so far
    row('Sample Cover', '2026-10-01', 1300000),                           // one bill for the whole year
    ...month('Sample Rent', 400000, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]), // all year
    row('Sample Lump', '2026-09-01', 1200000), ...month('Sample Lump', 100000, [9, 10, 11]), // a year up front, then monthly
  ] }).map((x) => [x.who, x.cents]));
  const near = (got, want) => assert.ok(Math.abs(got - want) <= want * 0.03, `${got} against ${want}`);
  near(share['Sample Funder'], (109751 * 12) / 52.14);
  near(share['Sample Cover'], 1300000 / 52.14);
  near(share['Sample Rent'], (400000 * 12) / 52.14);
  near(share['Sample Lump'], 1200000 / 52.14 + (100000 * 12) / 52.14);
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

test('a bill Xero holds is found by its number and total when the contact goes by another name, and a confirmed alias beats a name guess', async () => {
  const { supplierHistory, settleFromHistory } = await import('../src/xero-history.mjs');
  const bill = (id, name, number, total, status = 'AUTHORISED') => ({ Type: 'ACCPAY', Status: status, Contact: { ContactID: id, Name: name }, InvoiceNumber: number, Total: total, AmountDue: total, DateString: '2026-11-20T00:00:00' });
  const history = supplierHistory({ today: '2026-12-04', contacts: [], bills: [
    bill('c1', 'Sample Produce SA', 'INV0800011111', 175.8), bill('c2', 'Sample', 'OLD-1', 10),
    bill('c3', 'Made Up Property Group Pty Ltd', '2612777', 7746.77), bill('c4', 'Luanni', 'X-1', 5)] });
  const inv = (name, number, totalCents, abn = '11111111111') => ({ kind: 'invoice', supplier: { name }, issuer: { name, abn }, invoice: { number, totalCents }, decision: { action: 'ask-owner', reasons: ['no-order'] } });
  // The exact-name contact holds no such bill; another contact holds this number for this total.
  assert.deepEqual(settleFromHistory(inv('Sample', 'INV0800011111', 17580), history), { state: 'in-xero', why: 'Already in Xero, approved.' });
  // A name that shares nothing with the contact, and a look-alike contact with no such bill.
  assert.equal(settleFromHistory(inv('LUANNI PTY LTD ATF SAMPLE FAMILY TRUST', '2612777', 774677), history).state, 'in-xero');
  // A different total is not the same bill.
  assert.equal(settleFromHistory(inv('Nobody Known', 'INV0800011111', 99999), history), null);
});
