import test from 'node:test';
import assert from 'node:assert/strict';
import { taxPrompts } from '../src/tax-prompts.mjs';

const taxRates = [{ TaxType: 'INPUT', ReportTaxType: 'INPUT' }, { TaxType: 'EXEMPTEXPENSES', ReportTaxType: 'EXEMPTEXPENSES' }];
const bill = (who, date, status, total, tax, due, lines) => ({ Type: 'ACCPAY', InvoiceID: `${who}-${date}-${total}`, Status: status, Contact: { Name: who }, DateString: `${date}T00:00:00`, Total: total, TotalTax: tax, AmountDue: due, LineAmountTypes: 'Exclusive',
  LineItems: lines.map(([Description, LineAmount, TaxAmount, TaxType]) => ({ Description, LineAmount, TaxAmount, TaxType, AccountCode: '300' })) });
const period = { from: '2026-10-01', to: '2026-12-31' };

test('tax prompts: unpaid bills that carry GST are listed by supplier, most credit first, on a cash basis only', () => {
  const invoices = [
    bill('Boxes Madeup Pty Ltd', '2026-11-20', 'AUTHORISED', 1100, 100, 1100, [['Burger boxes', 1000, 100, 'INPUT']]),
    bill('Boxes Madeup Pty Ltd', '2026-11-27', 'AUTHORISED', 550, 50, 275, [['Burger boxes', 500, 50, 'INPUT']]), // half paid: half the credit waits
    bill('Meat Sample', '2026-11-25', 'AUTHORISED', 900, 0, 900, [['Beef', 900, 0, 'EXEMPTEXPENSES']]), // no GST, nothing to bring forward
    bill('Australian Taxation Office', '2026-10-28', 'AUTHORISED', 5000, 0, 5000, [['BAS', 5000, 0, 'EXEMPTEXPENSES']]),
    bill('Drinks Invented', '2026-11-01', 'PAID', 220, 20, 0, [['Soft drinks', 200, 20, 'INPUT']]),
  ];
  const out = taxPrompts({ basis: 'cash', today: '2026-12-05', period, invoices, taxRates });
  assert.deepEqual([out.payBefore.by, out.payBefore.bills, out.payBefore.owingCents, out.payBefore.gstCents, out.daysLeft], ['2026-12-31', 2, 137500, 12500, 26]);
  assert.deepEqual(out.payBefore.suppliers.map((s) => [s.who, s.bills, s.gstCents, s.oldest]), [['Boxes Madeup', 2, 12500, '2026-11-20']]);
  assert.deepEqual([out.payBefore.oldBills, out.payBefore.oldGstCents], [0, 0]);
  // A bill open for more than two months is counted apart: most likely paid and never matched in Xero.
  const old = taxPrompts({ basis: 'cash', today: '2026-12-05', period, taxRates, invoices: [...invoices, bill('Insurer Invented', '2026-07-01', 'AUTHORISED', 3300, 300, 3300, [['Shop insurance', 3000, 300, 'INPUT']])] }).payBefore;
  assert.deepEqual([old.oldBills, old.oldGstCents, old.suppliers[0].who, old.suppliers[0].oldBills], [1, 30000, 'Insurer Invented', 1]);
  assert.equal(taxPrompts({ basis: 'accruals', today: '2026-12-05', period, invoices, taxRates }).payBefore, null);
});

test('tax prompts: lines entered with no GST that look taxable are a list to check, with the reason', () => {
  const invoices = [
    // Nine dollars in ten from this supplier carry GST, so the one line without it stands out.
    bill('Boxes Madeup Pty Ltd', '2026-10-05', 'PAID', 1100, 100, 0, [['Burger boxes', 1000, 100, 'INPUT']]),
    bill('Boxes Madeup Pty Ltd', '2026-10-12', 'PAID', 110, 0, 0, [['Assorted', 110, 0, 'EXEMPTEXPENSES']]),
    // A food wholesaler: the beef is rightly free, the napkins line is not.
    bill('Wholesale Sample', '2026-10-06', 'PAID', 5000, 0, 0, [['Beef mince', 4500, 0, 'EXEMPTEXPENSES'], ['Napkins 2ply', 500, 0, 'EXEMPTEXPENSES'], ['Straws', 10, 0, 'EXEMPTEXPENSES']]),
  ];
  const moneyInAndOut = [{ Type: 'SPEND', Status: 'AUTHORISED', BankTransactionID: 'b1', Contact: { Name: 'Tyro Payments' }, DateString: '2026-11-01T00:00:00', LineAmountTypes: 'Inclusive', LineItems: [{ Description: 'Merchant fees', LineAmount: 330, TaxAmount: 0, TaxType: 'EXEMPTEXPENSES', AccountCode: '404' }] }];
  const u = taxPrompts({ basis: 'cash', today: '2026-12-05', period, invoices, moneyInAndOut, taxRates }).unclaimed;
  assert.deepEqual(u.suppliers.map((s) => [s.who, s.lines, s.cents, s.possibleGstCents, s.why]),
    [['Wholesale Sample', 1, 50000, 4545, 'packaging'], ['Tyro Payments', 1, 33000, 3000, 'card fees'], ['Boxes Madeup', 1, 11000, 1000, 'usually has GST']]);
  assert.deepEqual([u.lines, u.possibleGstCents, u.expiring], [3, 8545, { paidFrom: '2022-10-01', paidTo: '2022-12-31' }]);
});

test('tax prompts: company tax on the year so far, and the pace, to set against the instalment', () => {
  const i = taxPrompts({ basis: 'cash', today: '2026-12-05', period, yearToDate: { from: '2026-07-01', to: '2026-12-05', netCents: 6000000, proven: true } }).instalment;
  assert.deepEqual([i.days, i.taxSoFarCents, i.paceTaxCents, i.paceQuarterCents, i.proven], [158, 1500000, 3465190, 866298, true]);
  // A loss so far means no tax so far, never a negative.
  assert.equal(taxPrompts({ basis: 'cash', today: '2026-12-05', period, yearToDate: { from: '2026-07-01', to: '2026-12-05', netCents: -500000, proven: true } }).instalment.paceTaxCents, 0);
  assert.equal(taxPrompts({ basis: 'cash', today: '2026-12-05', period }).instalment, null);
});
