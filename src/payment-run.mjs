// Chooses which bills go in this week's payment run for one store, and applies the limits
// that replace a person's approval. Pure: bills in, decision out.

import { assertCents } from './money.mjs';

/**
 * @param {object} input
 * @param {Array} input.bills [{ id, supplierId, supplierName, number, dueDate, amountCents, status, hasOpenIssue }]
 *                            status 'approved' bills are payable; negative amounts are credit notes.
 * @param {object} input.suppliers { [id]: { confirmed, frozen, bank: { bsb, accountNumber, accountName } } }
 * @param {string} input.today  YYYY-MM-DD
 * @param {string} input.payUpTo  YYYY-MM-DD, bills due on or before this are paid
 * @param {number} input.bankBalanceCents
 * @param {number} [input.committedCents]  wages and super due before the next run
 * @param {object} input.limits { perBillCents, weeklyCapCents, cashFloorCents, averageWeekCents, spikeRatio }
 */
export function planPaymentRun({ bills, suppliers, today, payUpTo, bankBalanceCents, committedCents = 0, limits }) {
  assertCents(bankBalanceCents, 'Bank balance');
  const skipped = [];
  const skip = (bill, reason) => skipped.push({ id: bill.id, supplierName: bill.supplierName, number: bill.number, amountCents: bill.amountCents, reason });
  const holds = [];

  const payable = [];
  for (const bill of bills) {
    assertCents(bill.amountCents, 'Bill amount');
    const supplier = suppliers[bill.supplierId];
    if (bill.status !== 'approved') { skip(bill, 'not approved'); continue; }
    if (bill.dueDate > payUpTo) { skip(bill, 'not due yet'); continue; }
    if (bill.hasOpenIssue) { skip(bill, 'has an open issue'); continue; }
    if (!supplier?.confirmed || !supplier.bank) { skip(bill, 'supplier is not on the confirmed payee list'); continue; }
    if (supplier.frozen) { skip(bill, 'payments to this supplier are frozen'); continue; }
    if (bill.amountCents > 0 && limits.perBillCents != null && bill.amountCents > limits.perBillCents) { skip(bill, 'over the per-bill cap'); continue; }
    payable.push(bill);
  }

  // One payment per supplier, credits netted off.
  const bySupplier = new Map();
  for (const bill of payable) {
    const entry = bySupplier.get(bill.supplierId) ?? { supplierId: bill.supplierId, supplierName: bill.supplierName, bills: [], amountCents: 0, earliestDue: bill.dueDate };
    entry.bills.push(bill);
    entry.amountCents += bill.amountCents;
    if (bill.dueDate < entry.earliestDue) entry.earliestDue = bill.dueDate;
    bySupplier.set(bill.supplierId, entry);
  }
  let payments = [...bySupplier.values()].filter((p) => {
    if (p.amountCents > 0) return true;
    for (const b of p.bills) skip(b, 'credits cover this supplier this week, nothing to pay');
    return false;
  }).sort((a, b) => a.earliestDue.localeCompare(b.earliestDue) || a.supplierName.localeCompare(b.supplierName));

  // Cash floor: pay in due-date order while the account stays above the floor.
  const floor = limits.cashFloorCents ?? 0;
  let available = bankBalanceCents - committedCents - floor;
  const funded = [];
  for (const p of payments) {
    if (p.amountCents <= available) { funded.push(p); available -= p.amountCents; }
    else for (const b of p.bills) skip(b, 'left unpaid to stay above the cash floor');
  }
  payments = funded;

  const totalCents = payments.reduce((t, p) => t + p.amountCents, 0);
  if (limits.weeklyCapCents != null && totalCents > limits.weeklyCapCents) {
    holds.push({ code: 'weekly-cap', message: 'This run is over the weekly cap for the store.' });
  }
  if (limits.averageWeekCents > 0 && totalCents > limits.averageWeekCents * (limits.spikeRatio ?? 1.3)) {
    holds.push({ code: 'spike', message: 'This run is well above the usual week.' });
  }

  return {
    canRelease: holds.length === 0 && payments.length > 0,
    holds,
    totalCents,
    payments: payments.map((p) => ({
      supplierId: p.supplierId,
      supplierName: p.supplierName,
      amountCents: p.amountCents,
      billIds: p.bills.map((b) => b.id),
      reference: p.bills.length === 1 ? String(p.bills[0].number).slice(0, 18) : `STAX ${today.replaceAll('-', '')}`,
      bank: suppliers[p.supplierId].bank,
    })),
    skipped,
  };
}
