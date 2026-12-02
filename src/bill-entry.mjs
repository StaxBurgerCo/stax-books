// Turns a checked supplier invoice into the bill Books would enter in that store's Xero file. Pure.
// A bill is only built when every figure is proven: each charged line has exactly one account in this
// store's Xero, the GST can be placed on the lines so that it equals the GST printed on the invoice, and
// the lines add up to the invoice total to the cent. Anything less is not entered and says why.
// Bills go in as drafts awaiting approval. Bank details are never part of a bill.

const digits = (v) => String(v ?? '').replace(/\D/g, '');
const key = (v) => String(v ?? '').toLowerCase().replace(/&/g, ' and ').replace(/\b(pty|ltd|limited|p\/l|t\/a|the|australia|aust)\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
const dollars = (cents) => (cents / 100).toFixed(2);

/** The Xero contact for a supplier: by ABN first, then by name. Null when none or more than one fits. */
export function contactFor({ abn, names = [] }, contacts = []) {
  const live = contacts.filter((c) => !c.ContactStatus || c.ContactStatus === 'ACTIVE');
  const want = digits(abn);
  if (want.length === 11) { const hit = live.filter((c) => digits(c.TaxNumber) === want); if (hit.length === 1) return hit[0]; }
  const wanted = names.map(key).filter(Boolean);
  const hit = live.filter((c) => wanted.includes(key(c.Name)));
  return hit.length === 1 ? hit[0] : null;
}

/** GST on one taxed line, in cents: a tenth of an ex-GST amount, an eleventh of an inc-GST one. */
const gstOn = (cents, inc) => Math.round(inc ? cents / 11 : cents / 10);

/**
 * Which lines carry GST, so that the lines' GST equals the GST printed on the invoice.
 * @returns {{ taxed: boolean[], taxCents: number[] } | null} null when it cannot be placed, or could be placed two ways
 */
export function placeGst(lineCents, gstCents, inc) {
  const n = lineCents.length;
  if (gstCents === 0) return { taxed: lineCents.map(() => false), taxCents: lineCents.map(() => 0) };
  const finish = (taxed) => {
    const taxCents = lineCents.map((c, i) => (taxed[i] ? gstOn(c, inc) : 0));
    // Line-by-line rounding can be a cent or two away from the printed GST: the difference goes on the largest taxed line.
    const diff = gstCents - taxCents.reduce((t, c) => t + c, 0);
    const big = taxed.reduce((best, t, i) => (t && (best < 0 || Math.abs(lineCents[i]) > Math.abs(lineCents[best])) ? i : best), -1);
    if (big >= 0) taxCents[big] += diff;
    return { taxed, taxCents };
  };
  const fits = (taxed) => { const count = taxed.filter(Boolean).length; return count > 0 && Math.abs(gstCents - lineCents.reduce((t, c, i) => t + (taxed[i] ? gstOn(c, inc) : 0), 0)) <= Math.min(count, 5); };
  const all = lineCents.map(() => true);
  if (fits(all)) return finish(all);
  if (n > 16) return null;
  const found = [];
  for (let mask = 1; mask < (1 << n) - 1 && found.length < 2; mask += 1) {
    const taxed = lineCents.map((_, i) => Boolean(mask & (1 << i)));
    if (fits(taxed)) found.push(taxed);
  }
  // Two different sets of lines giving the same GST would be a guess. Lines with the same amount are interchangeable only if it changes nothing, so that is still refused.
  return found.length === 1 ? finish(found[0]) : null;
}

/**
 * @param {object} bill      from the invoice run: { supplierName, store, number, date, dueDate, amountCents, gstCents, pricesIncludeGst, lines: [{ description, qty, unitCents, lineCents, account: { code, name, storeCodes } }] }
 * @param {object} o         { contact: a Xero contact, or null }
 * @returns {{ ok: true, payload: object, summary: object } | { ok: false, why: string }}
 */
export function xeroBillFor(bill, { contact }) {
  if (!bill?.number || !bill.date) return { ok: false, why: 'The invoice number or date is missing.' };
  if (!contact?.ContactID) return { ok: false, why: `Xero has no single supplier contact for ${bill.supplierName ?? 'this supplier'} (looked by ABN, then by name).` };
  if (!Number.isInteger(bill.amountCents) || !Number.isInteger(bill.gstCents ?? 0)) return { ok: false, why: 'The invoice total or GST is not an exact amount.' };
  const lines = (bill.lines ?? []).filter((l) => Number.isInteger(l.lineCents) && l.lineCents !== 0);
  if (!lines.length) return { ok: false, why: 'The invoice has no charged lines.' };
  for (const l of lines) {
    const codes = l.account?.storeCodes ?? [];
    if (codes.length !== 1) return { ok: false, why: codes.length ? `"${l.description}" could go to more than one account in this store's Xero (${codes.join(', ')}).` : `"${l.description}" has no account in this store's Xero yet.` };
  }
  const inc = bill.pricesIncludeGst === true, gst = bill.gstCents ?? 0;
  const sum = lines.reduce((t, l) => t + l.lineCents, 0);
  if ((inc ? sum : sum + gst) !== bill.amountCents) return { ok: false, why: `The lines add up to $${dollars(inc ? sum : sum + gst)}, not the invoice total of $${dollars(bill.amountCents)}.` };
  const placed = placeGst(lines.map((l) => l.lineCents), gst, inc);
  if (!placed) return { ok: false, why: `The GST of $${dollars(gst)} cannot be placed on the lines in exactly one way.` };
  const payload = {
    Type: 'ACCPAY', Status: 'DRAFT', Contact: { ContactID: contact.ContactID }, InvoiceNumber: String(bill.number).slice(0, 255), Date: bill.date, ...(bill.dueDate ? { DueDate: bill.dueDate } : {}),
    LineAmountTypes: inc ? 'Inclusive' : 'Exclusive', Reference: 'Entered by Stax Books',
    LineItems: lines.map((l, i) => ({
      Description: `${String(l.description ?? '').slice(0, 300)}${l.qty != null && l.unitCents != null ? ` (${l.qty} at $${dollars(l.unitCents)})` : ''}`,
      Quantity: 1, UnitAmount: dollars(l.lineCents), AccountCode: l.account.storeCodes[0],
      TaxType: placed.taxed[i] ? 'INPUT' : 'EXEMPTEXPENSES', TaxAmount: dollars(placed.taxCents[i]),
    })),
  };
  return { ok: true, payload, summary: { supplierName: bill.supplierName ?? contact.Name, number: bill.number, date: bill.date, totalCents: bill.amountCents, gstCents: gst, lines: lines.length, taxedLines: placed.taxed.filter(Boolean).length } };
}

/** Is this bill already in Xero? Same supplier contact and the same invoice number, not voided or deleted. */
export function alreadyInXero(bill, contact, xeroBills = []) {
  const number = String(bill.number ?? '').trim().toLowerCase();
  return xeroBills.find((b) => b.Type === 'ACCPAY' && !['VOIDED', 'DELETED'].includes(b.Status) && b.Contact?.ContactID === contact.ContactID && String(b.InvoiceNumber ?? '').trim().toLowerCase() === number) ?? null;
}
