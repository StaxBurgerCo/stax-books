// What a store's own Xero file already says about a supplier and an invoice, so Books can answer its own
// questions instead of asking the owner. Pure. No bank details are read or kept here.
//
// Two answers come from it:
//   1. Is this invoice already in Xero (entered by Dext or a person)? Then it is not the owner's job, unless
//      the amount in Xero differs from the invoice, which is worth raising.
//   2. Is this a supplier Xero has a real history with, and is this bill within what they usually bill?
//      Then "not in the Workforce list", "new sending address" and "no order" need nobody.
// Anything about bank details or fraud is never settled here.

import { xeroDay, figureCents } from './xero.mjs';

const digits = (v) => String(v ?? '').replace(/\D/g, '');
const nameKey = (v) => String(v ?? '').toLowerCase().replace(/&/g, ' and ').replace(/['’]/g, '').replace(/\b(pty|ltd|limited|the|australia|aust|co|company|sa)\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
const numberKey = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const dollars = (cents) => `$${(cents / 100).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * @param {object} o
 * @param {Array} o.bills     supplier bills as Xero returns them, any status
 * @param {Array} o.contacts  Xero contacts (for each supplier's ABN)
 * @param {string} o.today
 * @returns {{ suppliers: Array<{ id, abn, name, nameKey, bills, maxCents, lastDate }>, bills: object }}
 *   bills: { [`${contact id}|${invoice number}`]: { status, totalCents } }
 */
export function supplierHistory({ bills = [], contacts = [], moneyInAndOut = [], today }) {
  const from = new Date(Date.parse(`${today}T00:00:00Z`) - 365 * 86400000).toISOString().slice(0, 10);
  const abnOf = new Map(contacts.map((c) => [c.ContactID, digits(c.TaxNumber)]));
  const by = new Map(), numbers = {};
  const entry = (id, name) => ({ id, abn: (abnOf.get(id) ?? '').length === 11 ? abnOf.get(id) : null, name: String(name ?? ''), nameKey: nameKey(name), bills: 0, paid: 0, maxCents: 0, lastDate: null });
  for (const b of bills) {
    if (b?.Type !== 'ACCPAY' || ['VOIDED', 'DELETED'].includes(b.Status) || !b.Contact?.ContactID) continue;
    const id = b.Contact.ContactID, total = figureCents(b.Total), date = xeroDay(b.DateString ?? b.Date);
    const number = numberKey(b.InvoiceNumber);
    if (number) numbers[`${id}|${number}`] = { status: b.Status, totalCents: total };
    // Every contact with a bill is findable, for the "already in Xero" answer; only approved bills count as history.
    const s = by.get(id) ?? entry(id, b.Contact.Name);
    by.set(id, s);
    if (!['AUTHORISED', 'PAID'].includes(b.Status) || !date || date < from || !(total > 0)) continue;
    s.bills += 1;
    s.maxCents = Math.max(s.maxCents, total);
    s.lastDate = !s.lastDate || date > s.lastDate ? date : s.lastDate;
  }
  // Someone paid straight from the bank (rent, a lease, a direct debit) has a history too, even with no bill in Xero.
  for (const t of moneyInAndOut) {
    if (!String(t?.Type ?? '').startsWith('SPEND') || t.Status !== 'AUTHORISED' || !t.Contact?.ContactID) continue;
    const total = figureCents(t.Total), date = xeroDay(t.DateString ?? t.Date);
    if (!date || date < from || !(total > 0)) continue;
    const s = by.get(t.Contact.ContactID) ?? entry(t.Contact.ContactID, t.Contact.Name);
    by.set(t.Contact.ContactID, s);
    s.bills += 1; s.paid += 1;
    s.maxCents = Math.max(s.maxCents, total);
    s.lastDate = !s.lastDate || date > s.lastDate ? date : s.lastDate;
  }
  return { suppliers: [...by.values()], bills: numbers };
}

// The only reasons history can settle. Anything else an invoice was held for stays with the owner.
// The per-bill cap is here too: a bill no bigger than ones already approved in Xero for this supplier is ordinary.
// The cap on paying is separate (src/payments-from-xero.mjs) and still stands.
const SETTLED_BY_HISTORY = new Set(['unknown-supplier', 'new-sender', 'no-order', 'over-cap']);
const REGULAR_BILLS = 6;

/**
 * @param {object} result   one stored invoice result
 * @param {object|null} history  from supplierHistory for the result's store
 * @returns {null | { state: 'in-xero' | 'in-xero-differs' | 'regular' | 'over-usual', why: string }}
 *   in-xero, regular: nothing for the owner. in-xero-differs, over-usual: for the owner, with the figures.
 */
const suppliersFor = (result, history) => {
  const abn = digits(result.issuer?.abn ?? result.supplier?.abn);
  const names = [result.supplier?.name, result.issuer?.name, result.decision?.supplier?.name, result.bill?.supplierName].map(nameKey).filter(Boolean);
  let found = abn.length === 11 ? history.suppliers.filter((s) => s.abn === abn) : [];
  // The ABN decides when both sides hold one. A name is used only where no two ABNs can disagree.
  if (!found.length) found = history.suppliers.filter((s) => names.includes(s.nameKey) && (!s.abn || abn.length !== 11));
  return found;
};

/**
 * For a question history could not settle: what Xero does hold about the supplier, as one plain fact for the owner.
 * @returns {string|null}
 */
export function historyNote(result, history) {
  if (!history || result?.kind !== 'invoice') return null;
  const found = suppliersFor(result, history);
  if (found.length > 1) return null;
  const s = found[0];
  if (!s || !s.bills) return "Xero has no bills from them or payments to them at this store in the last year.";
  return s.paid ? `Xero has ${s.bills} bills and bank payments for them in the last year, the largest ${dollars(s.maxCents)}.` : `Xero has ${s.bills} approved bill${s.bills === 1 ? '' : 's'} from them in the last year, the largest ${dollars(s.maxCents)}.`;
}

export function settleFromHistory(result, history) {
  if (!history || result?.kind !== 'invoice' || !result.invoice?.number) return null;
  const found = suppliersFor(result, history);
  if (!found.length) return null;
  const total = result.invoice.totalCents, number = numberKey(result.invoice.number);
  for (const s of found) {
    const inXero = history.bills[`${s.id}|${number}`];
    if (!inXero) continue;
    const step = { DRAFT: 'as a draft', SUBMITTED: 'awaiting approval', AUTHORISED: 'approved', PAID: 'paid' }[inXero.status] ?? 'entered';
    if (Number.isInteger(total) && Number.isInteger(inXero.totalCents) && inXero.totalCents !== total) return { state: 'in-xero-differs', why: `Xero has this bill ${step} for ${dollars(inXero.totalCents)}, but the invoice says ${dollars(total)}.` };
    return { state: 'in-xero', why: `Already in Xero, ${step}.` };
  }
  if (found.length !== 1) return null;
  const s = found[0], reasons = result.decision?.reasons ?? null;
  if (!reasons?.length || !reasons.every((r) => SETTLED_BY_HISTORY.has(r)) || s.bills < REGULAR_BILLS || !Number.isInteger(total)) return null;
  const noun = s.paid ? 'bills and bank payments' : 'bills';
  if (total > s.maxCents) return { state: 'over-usual', why: `${dollars(total)} is more than any of their ${s.bills} ${noun} in Xero in the last year (the largest was ${dollars(s.maxCents)}).` };
  return { state: 'regular', why: `A regular supplier in Xero (${s.bills} ${noun} in the last year, the largest ${dollars(s.maxCents)}), and this one is within that.` };
}
