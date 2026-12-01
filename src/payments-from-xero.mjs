// This week's supplier payments for one store, worked out from the unpaid bills already in that store's
// Xero file. Pure: bills, contacts and the confirmed payee list in, a plan out. Nothing is paid here.
//
// A bill is only ever paid to the confirmed payee list. The bill's supplier in Xero must hold bank details
// that are exactly a confirmed payee's; if Xero's details for that supplier have changed since they were
// confirmed, the bill is left out and says why. Bank details from an invoice or an email take no part.

import { bankOfContact } from './payees-from-xero.mjs';
import { xeroDay, figureCents } from './xero.mjs';

const tail = (text) => `…${String(text).slice(-3)}`;

/**
 * @param {object} o
 * @param {Array} o.bills        Invoices as Xero returns them (any type or status; only unpaid supplier bills are used)
 * @param {Array} o.contacts     Contacts as Xero returns them
 * @param {object} o.payees      payees.forChecks(): { [id]: { confirmed, bank: { bsb, accountNumber, accountName } } }
 * @param {object} [o.names]     { [payeeId]: name } for the screen
 * @param {string} o.today       YYYY-MM-DD
 * @param {string} o.payUpTo     bills due on or before this day are paid
 * @param {number|null} [o.perBillCents]  a bill over this is left for the owner
 * @returns {{ payments: Array, left: Array, totalCents: number, billCount: number }}
 *   payments carry the full bank details (for the bank file only); use `forScreen` for anything shown or logged.
 */
export function planPaymentsFromXero({ bills = [], contacts = [], payees = {}, names = {}, today, payUpTo, perBillCents = null }) {
  const byBank = new Map();
  for (const [id, p] of Object.entries(payees)) if (p?.confirmed && p.bank) byBank.set(`${p.bank.bsb} ${p.bank.accountNumber}`, { id, ...p.bank });
  const contactById = new Map(contacts.map((c) => [c.ContactID, c]));
  const left = [], groups = new Map();
  const leave = (b, reason) => left.push({ supplierName: b.name, number: b.number, dueDate: b.dueDate, amountCents: b.amountCents, reason });

  for (const inv of bills) {
    if (inv?.Type !== 'ACCPAY' || inv.Status !== 'AUTHORISED') continue;
    const amountCents = figureCents(inv.AmountDue);
    if (!Number.isInteger(amountCents) || amountCents <= 0) continue;
    const b = { name: String(inv.Contact?.Name ?? 'Unknown supplier'), number: String(inv.InvoiceNumber ?? '').trim() || '(no number)', dueDate: xeroDay(inv.DueDateString ?? inv.DueDate), amountCents };
    if (!b.dueDate) { leave(b, 'no due date in Xero'); continue; }
    if (b.dueDate > payUpTo) { leave(b, 'not due yet'); continue; }
    const contact = contactById.get(inv.Contact?.ContactID);
    const bank = contact ? bankOfContact(contact) : null;
    if (!bank) { leave(b, 'no bank details for this supplier in Xero'); continue; }
    const payee = byBank.get(`${bank.bsb} ${bank.accountNumber}`);
    if (!payee) { leave(b, 'the bank details in Xero are not on the confirmed payee list'); continue; }
    if (perBillCents != null && amountCents > perBillCents) { leave(b, 'over the per-bill cap, needs you'); continue; }
    const g = groups.get(payee.id) ?? { payeeId: payee.id, supplierName: names[payee.id] ?? b.name, bank: { bsb: payee.bsb, accountNumber: payee.accountNumber, accountName: payee.accountName }, amountCents: 0, bills: [] };
    g.bills.push({ number: b.number, dueDate: b.dueDate, amountCents, overdue: b.dueDate < today });
    g.amountCents += amountCents;
    groups.set(payee.id, g);
  }
  const payments = [...groups.values()].sort((a, b) => a.supplierName.localeCompare(b.supplierName)).map((g) => ({
    ...g, bills: g.bills.sort((a, b) => a.dueDate.localeCompare(b.dueDate)),
    reference: g.bills.length === 1 ? g.bills[0].number.replace(/[^A-Za-z0-9 \-/]/g, '').slice(0, 18) || 'STAX' : `STAX ${today.replaceAll('-', '')}`,
  }));
  return { payments, left: left.sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate))), totalCents: payments.reduce((t, p) => t + p.amountCents, 0), billCount: payments.reduce((t, p) => t + p.bills.length, 0) };
}

/** The plan with account numbers cut to their last three digits, for a page or a log. */
export const forScreen = (plan) => ({ ...plan, payments: plan.payments.map(({ bank, ...p }) => ({ ...p, bsb: bank.bsb, accountEnding: tail(bank.accountNumber), accountName: bank.accountName })) });
