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
  const recentFrom = new Date(Date.parse(`${today}T00:00:00Z`) - 60 * 86400000).toISOString().slice(0, 10);
  const abnOf = new Map(contacts.map((c) => [c.ContactID, digits(c.TaxNumber)]));
  const by = new Map(), numbers = {};
  const entry = (id, name) => ({ id, abn: (abnOf.get(id) ?? '').length === 11 ? abnOf.get(id) : null, name: String(name ?? ''), nameKey: nameKey(name), bills: 0, paid: 0, maxCents: 0, lastDate: null, unpaid: 0, unpaidCents: 0, recent: [] });
  for (const b of bills) {
    if (b?.Type !== 'ACCPAY' || ['VOIDED', 'DELETED'].includes(b.Status) || !b.Contact?.ContactID) continue;
    const id = b.Contact.ContactID, total = figureCents(b.Total), date = xeroDay(b.DateString ?? b.Date);
    const number = numberKey(b.InvoiceNumber);
    // What was entered for the bill (date, GST, and the amount on each account code), so Books' own reading can be laid beside it.
    if (number) {
      const byAccount = {};
      for (const l of b.LineItems ?? []) { const code = String(l.AccountCode ?? ''), amount = figureCents(l.LineAmount); if (code && Number.isInteger(amount)) byAccount[code] = (byAccount[code] ?? 0) + amount; }
      numbers[`${id}|${number}`] = { status: b.Status, totalCents: total, ...(date ? { date } : {}), ...(b.TotalTax != null ? { taxCents: figureCents(b.TotalTax) } : {}), ...(Object.keys(byAccount).length ? { accounts: byAccount, incGst: b.LineAmountTypes === 'Inclusive' } : {}) };
    }
    // Every contact with a bill is findable, for the "already in Xero" answer; only approved bills count as history.
    const s = by.get(id) ?? entry(id, b.Contact.Name);
    by.set(id, s);
    if (b.Status === 'AUTHORISED' && figureCents(b.AmountDue ?? b.Total) > 0) { s.unpaid += 1; s.unpaidCents += figureCents(b.AmountDue ?? b.Total); }
    if (date && date >= recentFrom) s.recent.push({ date, number: String(b.InvoiceNumber ?? ''), status: b.Status, totalCents: total });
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
// Not being on the payee list is here as well: it stops a payment (src/payments-from-xero.mjs), not a bill from a regular supplier.
const SETTLED_BY_HISTORY = new Set(['unknown-supplier', 'new-sender', 'no-order', 'over-cap', 'supplier-not-confirmed']);
const REGULAR_BILLS = 6;

/**
 * @param {object} result   one stored invoice result
 * @param {object|null} history  from supplierHistory for the result's store
 * @returns {null | { state: 'in-xero' | 'in-xero-differs' | 'regular' | 'over-usual', why: string }}
 *   in-xero, regular: nothing for the owner. in-xero-differs, over-usual: for the owner, with the figures.
 */
// Zaynn, 4 Dec 2026: the trust that invoices Golden Grove's rent is the landlord Xero holds as the property group.
const SAME_BUSINESS = [[/\bluanni\b|signoriello family trust/, /signoriello/]];
const suppliersFor = (result, history) => {
  const abn = digits(result.issuer?.abn ?? result.supplier?.abn);
  const names = [result.supplier?.name, result.issuer?.name, result.decision?.supplier?.name, result.bill?.supplierName].map(nameKey).filter(Boolean);
  let found = abn.length === 11 ? history.suppliers.filter((s) => s.abn === abn) : [];
  // The same business under a name that shares nothing with its Xero contact, as the owner confirmed it. Bank details are never taken from here.
  if (!found.length) for (const [printed, contact] of SAME_BUSINESS) {
    if (!names.some((n) => printed.test(n))) continue;
    const same = history.suppliers.filter((s) => contact.test(s.nameKey ?? ''));
    if (same.length === 1) found = same;
  }
  // The ABN decides when both sides hold one. A name is used only where no two ABNs can disagree.
  if (!found.length) found = history.suppliers.filter((s) => names.includes(s.nameKey) && (!s.abn || abn.length !== 11));
  // The same business under a shorter or longer name ("Fresco" and "Fresco Fine Foods"): only when exactly one contact fits.
  // An ABN printed on the invoice rules out only a contact that holds a different ABN; most Xero contacts hold none.
  if (!found.length) {
    const starts = (a, b) => a.length >= 5 && (b === a || b.startsWith(`${a} `));
    const near = history.suppliers.filter((s) => s.nameKey && (!s.abn || abn.length !== 11) && names.some((n) => starts(n, s.nameKey) || starts(s.nameKey, n)));
    if (near.length === 1) found = near;
    // More than one contact fits the name ("Fresco" against "Fresco Produce SA" and another): the one holding this invoice number is the supplier.
    else if (near.length > 1 && result.invoice?.number) { const holds = near.filter((s) => billIn(history, s.id, result.invoice.number)); if (holds.length === 1) found = holds; }
  }
  // The printed ABN is not the one on the Xero contact of the same name. The public ABN register settles whether it is still the same
  // business (abn-lookup.mjs): the printed ABN must be active there and registered under the very name the contact and the invoice both
  // carry, and exactly one contact must fit. A sold business keeps its name under a new ABN; a stranger's ABN does not carry the name.
  if (!found.length && abn.length === 11) {
    const check = history.abnChecks?.[abn];
    if (check?.active === true) {
      const registered = [check.entityName, ...(check.names ?? [])].map(nameKey).filter((n) => n.length >= 5);
      const same = history.suppliers.filter((s) => s.abn && s.abn !== abn && registered.includes(s.nameKey) && names.includes(s.nameKey));
      if (same.length === 1) found = [{ ...same[0], abnNote: `The ABN on the Xero contact is out of date: the invoice's ABN is ${String(check.entityName ?? same[0].name).slice(0, 80)}, active on the ABN register under this name.` }];
    }
  }
  return found;
};

/** The printed ABNs worth one look on the public register: a bill that waits on the payee list, where a contact of the same name holds another ABN. */
export function abnsToCheck(results, historyByStore) {
  const out = new Set();
  for (const r of results ?? []) {
    const history = historyByStore?.[r?.store], abn = digits(r?.issuer?.abn ?? r?.supplier?.abn);
    if (!history || abn.length !== 11 || !waitsOnPayee(r.decision)) continue;
    const names = [r.supplier?.name, r.issuer?.name, r.decision?.supplier?.name, r.bill?.supplierName].map(nameKey).filter(Boolean);
    if (history.suppliers.some((s) => s.abn && s.abn !== abn && names.includes(s.nameKey))) out.add(abn);
  }
  return [...out];
}

// A bill in Xero by the number printed on a document. Suppliers print "INV-1 / 88678" where Xero holds "INV-1": each part is tried.
const billIn = (history, id, printed) => {
  const whole = history.bills[`${id}|${numberKey(printed)}`];
  if (whole) return whole;
  for (const part of String(printed ?? '').split(/[\s/,;|]+/).map(numberKey).filter((p) => p.length >= 4)) if (history.bills[`${id}|${part}`]) return history.bills[`${id}|${part}`];
  return null;
};

/** A statement checked line by line against the bills Xero holds for that supplier: what is paid, what is owing, what is not there. */
const statementAgainstXero = (result, s, history) => {
  const rows = (result.statement?.entries ?? [...(result.reconcile?.missing ?? []), ...(result.reconcile?.differs ?? []).map((d) => ({ ...d, amountCents: d.statementCents }))])
    .filter((e) => (e.kind ?? 'invoice') === 'invoice' && e.reference && Number.isInteger(e.amountCents));
  if (!rows.length) return null;
  let paid = 0, owing = 0, owingCents = 0, waiting = 0;
  const missing = [], differs = [];
  for (const e of rows) {
    const b = billIn(history, s.id, e.reference);
    if (!b) missing.push(e);
    else if (Number.isInteger(b.totalCents) && b.totalCents !== e.amountCents) differs.push({ ...e, xeroCents: b.totalCents });
    else if (b.status === 'PAID') paid += 1;
    else if (b.status === 'AUTHORISED') { owing += 1; owingCents += e.amountCents; }
    else waiting += 1;
  }
  const list = (items) => items.slice(0, 4).map((e) => e.reference).join(', ') + (items.length > 4 ? ` and ${items.length - 4} more` : '');
  if (missing.length || differs.length) return { state: 'statement-differs', why: [missing.length ? `${missing.length} invoice${missing.length === 1 ? '' : 's'} on their statement ${missing.length === 1 ? 'is' : 'are'} not in Xero (${list(missing)}, ${dollars(missing.reduce((t, e) => t + e.amountCents, 0))}).` : '',
    differs.length ? `${differs.length} ${differs.length === 1 ? 'has' : 'have'} a different amount in Xero (${differs.slice(0, 3).map((e) => `${e.reference}: statement ${dollars(e.amountCents)}, Xero ${dollars(e.xeroCents)}`).join('; ')}).` : ''].filter(Boolean).join(' ') };
  return { state: 'statement-agrees', why: `Statement agrees with Xero: ${rows.length} invoice${rows.length === 1 ? '' : 's'}, ${paid} paid, ${owing} owing ${dollars(owingCents)}${waiting ? `, ${waiting} awaiting approval` : ''}.` };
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

/** True for a bill that is right and waits only on the supplier being on the confirmed payee list. That list guards payments, not bills. */
export const waitsOnPayee = (decision) => decision?.ready === false && /payee list/.test(decision?.waitingOn ?? '') && (decision.action === 'enter-bill' || decision.action === 'enter-service-bill');

/** True when this store's Xero holds a bill with this number for the supplier a result is from. */
export function xeroHolds(result, history, number = result?.invoice?.number) {
  if (!history || !number) return false;
  const key = numberKey(number);
  return suppliersFor(result, history).some((s) => billIn(history, s.id, number)) || (key.length >= 5 && Object.keys(history.bills).filter((k) => k.endsWith(`|${key}`)).length === 1);
}

/** The bill this store's Xero holds for an invoice Books read (same supplier and number), or null. */
export function xeroBillOf(result, history) {
  if (!history || !result?.invoice?.number) return null;
  for (const s of suppliersFor(result, history)) { const b = billIn(history, s.id, result.invoice.number); if (b) return b; }
  const key = numberKey(result.invoice.number), hits = key.length >= 5 ? Object.entries(history.bills).filter(([k]) => k.endsWith(`|${key}`)) : [];
  return hits.length === 1 ? hits[0][1] : null;
}

// One business entered twice in Xero under the same name (no two different ABNs between them) has one history: its bills add up.
const oneBusiness = (found) => {
  if (found.length === 1) return found[0];
  if (!found.length || new Set(found.map((s) => s.nameKey)).size !== 1 || new Set(found.map((s) => s.abn).filter(Boolean)).size > 1) return null;
  return { ...found[0], bills: found.reduce((t, s) => t + s.bills, 0), paid: found.reduce((t, s) => t + s.paid, 0), maxCents: Math.max(...found.map((s) => s.maxCents)) };
};

/** Why history did not settle a bill that waits on the payee list, as one plain fact (no figures from the invoice, no bank details). */
export function payeeWaitNote(result, history) {
  if (!history || !waitsOnPayee(result?.decision)) return null;
  const found = suppliersFor(result, history), abn = digits(result.issuer?.abn ?? result.supplier?.abn);
  if (!found.length) {
    const names = [result.supplier?.name, result.issuer?.name, result.decision?.supplier?.name].map(nameKey).filter(Boolean);
    const other = history.suppliers.find((s) => s.abn && abn.length === 11 && s.abn !== abn && names.some((n) => n === s.nameKey || s.nameKey.startsWith(`${n} `) || n.startsWith(`${s.nameKey} `)));
    return other ? `Xero's contact ${other.name} holds a different ABN from the one printed on this invoice.` : 'Xero has no contact by this name or ABN at this store.';
  }
  const s = oneBusiness(found);
  if (!s) return `Xero has ${found.length} contacts that fit (${found.slice(0, 3).map((x) => x.name).join(', ')}).`;
  if (s.bills < REGULAR_BILLS) return `Xero has only ${s.bills} approved bill${s.bills === 1 ? '' : 's'} from them at this store in the last year.`;
  const total = result.invoice?.totalCents;
  return Number.isInteger(total) && total > s.maxCents ? `This is more than any of their ${s.bills} bills in Xero (the largest was ${dollars(s.maxCents)}).` : null;
}

export function settleFromHistory(result, history) {
  if (!history || !result) return null;
  if (result.kind === 'statement') { const found = suppliersFor(result, history); return found.length === 1 ? statementAgainstXero(result, found[0], history) : null; }
  if (result.kind === 'unreadable') {
    // Books could not read the document. Dext enters the bills, so what matters is whether Xero has it.
    const found = suppliersFor(result, history), day = String(result.at ?? '').slice(0, 10);
    if (found.length !== 1 || !day) return null;
    const s = found[0];
    if (result.documentType === 'statement') return { state: 'in-xero', why: `Could not read their statement. Xero shows ${s.unpaid} unpaid bill${s.unpaid === 1 ? '' : 's'} from them, ${dollars(s.unpaidCents)}.` };
    const lo = new Date(Date.parse(`${day}T00:00:00Z`) - 21 * 86400000).toISOString().slice(0, 10), hi = new Date(Date.parse(`${day}T00:00:00Z`) + 7 * 86400000).toISOString().slice(0, 10);
    const near = s.recent.filter((b) => b.date >= lo && b.date <= hi).sort((a, b) => b.date.localeCompare(a.date));
    return near.length ? { state: 'in-xero', why: `Could not read this document, but Xero has their bill ${near[0].number || 'with no number'} dated ${near[0].date} for ${dollars(near[0].totalCents)}${near.length > 1 ? ` and ${near.length - 1} more from the same weeks` : ''}.` } : null;
  }
  if (result.kind !== 'invoice' || !result.invoice?.number) return null;
  const found = suppliersFor(result, history);
  const total = result.invoice.totalCents, number = numberKey(result.invoice.number);
  // The same invoice number for the same total, to the cent, on exactly one bill in this store's Xero is this bill, whatever name the
  // contact goes by there ("Fresco" and "Fresco Produce SA", a trust and its property group). Only when no named contact holds the number.
  const sameBill = () => {
    if (number.length < 5 || !Number.isInteger(total) || !(total > 0)) return null;
    const hits = Object.entries(history.bills).filter(([k, b]) => k.endsWith(`|${number}`) && b.totalCents === total);
    if (hits.length !== 1) return null;
    const step = { DRAFT: 'as a draft', SUBMITTED: 'awaiting approval', AUTHORISED: 'approved', PAID: 'paid' }[hits[0][1].status] ?? 'entered';
    return { state: 'in-xero', why: `Already in Xero, ${step}.` };
  };
  if (!found.length) return sameBill();
  if (!found.some((s) => billIn(history, s.id, result.invoice.number))) { const same = sameBill(); if (same) return same; }
  for (const s of found) {
    const inXero = billIn(history, s.id, result.invoice.number);
    if (!inXero) continue;
    const step = { DRAFT: 'as a draft', SUBMITTED: 'awaiting approval', AUTHORISED: 'approved', PAID: 'paid' }[inXero.status] ?? 'entered';
    if (Number.isInteger(total) && Number.isInteger(inXero.totalCents) && inXero.totalCents !== total) return { state: 'in-xero-differs', why: `Xero has this bill ${step} for ${dollars(inXero.totalCents)}, but the invoice says ${dollars(total)}.` };
    return { state: 'in-xero', why: `Already in Xero, ${step}.` };
  }
  const s = oneBusiness(found), reasons = !s ? null : result.decision?.reasons ?? (waitsOnPayee(result.decision) ? ['supplier-not-confirmed'] : null);
  if (!s || !reasons?.length || !reasons.every((r) => SETTLED_BY_HISTORY.has(r)) || s.bills < REGULAR_BILLS || !Number.isInteger(total)) return null;
  const noun = s.paid ? 'bills and bank payments' : 'bills';
  if (total > s.maxCents) return { state: 'over-usual', why: `${dollars(total)} is more than any of their ${s.bills} ${noun} in Xero in the last year (the largest was ${dollars(s.maxCents)}).` };
  return { state: 'regular', why: `A regular supplier in Xero (${s.bills} ${noun} in the last year, the largest ${dollars(s.maxCents)}), and this one is within that.${s.abnNote ? ` ${s.abnNote}` : ''}` };
}
