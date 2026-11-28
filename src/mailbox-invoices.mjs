// The two store accounts inboxes, end to end: new emails -> their PDF and picture attachments -> a reading -> the supplier,
// store and Workforce order -> checkInvoice -> a bill that is ready, or held with the reason and who it goes to.
// Reads only. It sends nothing, changes nothing in the mailbox and writes nothing to Xero: a ready bill is
// handed to the rest of Books, which enters it through guardedWrite.

import { createHash } from 'node:crypto';
import { checkInvoice, canAutoApprove, TO_OWNER } from './invoice-checks.mjs';
import { prepareInvoice, mentionsBankChange, matchSupplier, changesSinceLastInvoice } from './invoice-reader-match.mjs';
import { unreadable, ReaderError } from './invoice-reader.mjs';

const sha = (data) => createHash('sha256').update(data).digest('hex');
const brief = (m) => ({ id: m.internetMessageId ?? m.id, from: m.from, subject: m.subject, receivedAt: m.receivedAt, mailbox: m.mailbox ?? null, store: m.store ?? null });
const NOT_INVOICES = { statement: 'A statement, not an invoice.', remittance: 'A remittance advice, not an invoice.', order_confirmation: 'An order confirmation, not an invoice.', other: 'Not a supplier invoice.' };

/** Keep the newest invoiced price per supplier and product. `into` is { [supplierId]: { [sku]: { unitCents, basis, number, date } } }. */
export function rememberPrices(into, result) {
  const bill = result?.bill;
  if (result?.kind !== 'invoice' || !bill?.supplierId) return into;
  const mine = (into[bill.supplierId] ??= {});
  for (const l of bill.lines ?? []) {
    if (!l.sku || /^(UNLISTED|EXTRA):/.test(l.sku) || !(l.unitCents > 0)) continue;
    const had = mine[l.sku];
    if (had && had.date && bill.date && had.date > bill.date) continue;
    mine[l.sku] = { unitCents: l.unitCents, basis: bill.pricesIncludeGst ? 'inc' : 'ex', number: bill.number ?? null, date: bill.date ?? null };
  }
  return into;
}

/**
 * One read document, checked. Pure apart from the reading it is given.
 * @returns {object} { kind, message, file, supplier, store, order, invoice, check, flags, priceChanges, bill, forOwner, freezeSupplier, summary }
 */
export function checkReading({ reading, message, file, books }) {
  const base = { message: brief(message), file: file ? { name: file.name, sha256: file.sha256 } : null, ...(reading.usage ? { usage: reading.usage } : {}) };
  const emailText = `${message.subject ?? ''}\n${message.text ?? ''}`;
  if (reading.readable && NOT_INVOICES[reading.documentType]) {
    const notice = reading.mentionsBankChange || mentionsBankChange(emailText);
    return { ...base, kind: 'not-an-invoice', documentType: reading.documentType, summary: NOT_INVOICES[reading.documentType], flags: [], forOwner: notice, freezeSupplier: false };
  }
  const prepared = prepareInvoice({ reading, sender: message.from, emailText, mailboxStore: message.store ?? null, books });
  const { invoice, context, supplier, store, order, lines, flags } = prepared;
  const supplierOut = supplier ? { id: supplier.id, name: supplier.name, matchedBy: prepared.how } : null;
  if (!reading.readable) {
    const check = checkInvoice({ ...invoice, readable: false }, context);
    const why = reading.problems || (reading.unclear.length ? `Could not read: ${reading.unclear.slice(0, 6).join(', ')}.` : 'Could not read this invoice.');
    return { ...base, kind: 'unreadable', supplier: supplierOut, store, order: null, invoice: null, check, flags, priceChanges: [], bill: null,
      forOwner: true, freezeSupplier: flags.some((f) => f.freezeSupplier), summary: why };
  }
  if (reading.documentType === 'credit_note') {
    return { ...base, kind: 'credit-note', supplier: supplierOut, store, order: order ? { id: order.id } : null, invoice, check: { issues: [], notes: [], heldCents: 0 }, flags,
      priceChanges: [], bill: null, forOwner: true, freezeSupplier: flags.some((f) => f.freezeSupplier), summary: `Credit note ${invoice.number} from ${supplier?.name ?? 'an unknown sender'}.` };
  }
  const check = checkInvoice(invoice, context);
  const name = (sku) => lines.find((l) => l.sku === sku)?.description ?? sku;
  // With a trusted price list, changes are against the list. Without one, against what this supplier last invoiced.
  const priceChanges = prepared.catalogueTrusted ? [
    ...check.issues.filter((i) => i.code === 'price').map((i) => ({ sku: i.sku, name: name(i.sku), direction: 'up', fromCents: i.fromCents, toCents: i.toCents, percent: i.percent })),
    ...check.notes.filter((n) => n.code === 'price-drop').map((n) => ({ sku: n.sku, name: name(n.sku), direction: 'down', fromCents: n.fromCents, toCents: n.toCents, percent: n.percent })),
  ] : changesSinceLastInvoice({ lines, supplier, basis: prepared.basis, last: books.lastPrices?.[supplier?.id] ?? {}, toleranceCents: books.limits?.priceToleranceCents ?? 0 });
  const freezeSupplier = [...check.issues, ...flags].some((i) => i.freezeSupplier);
  const heldFor = [...check.issues, ...flags].map((i) => i.code);
  const ready = canAutoApprove(check) && flags.length === 0;
  // The bill never carries bank details from the invoice. Payment always uses the confirmed payee list.
  const bill = supplier && store ? { supplierId: supplier.id, supplierName: supplier.name, store, number: invoice.number, date: invoice.date, dueDate: invoice.dueDate ?? null,
    amountCents: invoice.totalCents, gstCents: invoice.gstCents, pricesIncludeGst: prepared.basis === 'inc', orderId: order?.id ?? null,
    lines: lines.map((l) => ({ sku: l.sku, code: l.code ?? null, description: l.description, qty: l.qty, unitCents: l.unitCents, lineCents: l.lineCents })),
    source: { ...base.message, file: base.file }, status: ready ? 'ready' : 'held', heldFor } : null;
  return { ...base, kind: 'invoice', supplier: supplierOut, store, order: order ? { id: order.id } : null, invoice, check, flags, priceChanges, bill,
    forOwner: freezeSupplier || [...check.issues, ...flags].some((i) => i.to === TO_OWNER), freezeSupplier,
    summary: ready ? `${supplier.name} invoice ${invoice.number} matched to its order. Bill ready.` : `${supplier?.name ?? 'Unknown sender'} invoice ${invoice.number ?? ''} held: ${heldFor.join(', ')}.` };
}

// Emails that say in their subject that they are not an invoice. Their attachments are not sent to the reader, which
// saves about a third of the reading cost. A subject that also says "invoice" is always read: better to pay for a
// read than to miss a bill. The email text is still checked for a bank-details notice either way.
const NOT_INVOICE_SUBJECT = /\b(statements?|remittance|order confirmation|sales order|delivery notification|order reminder|account summary|outstanding accounts?|price ?list|newsletter|catalogue)\b/i;
export const subjectSaysNotAnInvoice = (subject) => NOT_INVOICE_SUBJECT.test(String(subject ?? '')) && !/\binvoices?\b/i.test(String(subject ?? ''));

/**
 * One email. Each PDF or picture attachment is read on its own. An email with no invoice attached is still
 * checked for a change-of-bank-details notice, which always goes to the owner.
 * @returns {Promise<Array>} results from checkReading, or one 'bank-notice' / 'ignored' entry
 */
export async function processMessage({ message, files = [], reader, books }) {
  const results = [];
  const emailText = `${message.subject ?? ''}\n${message.text ?? ''}`;
  // An attachment whose own name says invoice is read whatever the subject says ("Statement" with INV-1234.pdf attached).
  const skip = files.length > 0 && subjectSaysNotAnInvoice(message.subject) && !files.some((f) => /inv(oice)?[\s_-]*\d|invoice/i.test(String(f.name ?? '')));
  if (skip) results.push({ kind: 'not-an-invoice', documentType: 'other', message: brief(message), file: null, flags: [], forOwner: false, freezeSupplier: false, notRead: true,
    summary: 'The subject says this is not an invoice, so the attachment was not read.' });
  for (const f of skip ? [] : files) {
    const file = { name: f.name, sha256: sha(f.data) };
    let reading;
    try { reading = await reader.read({ files: [f], email: { from: message.from, subject: message.subject, text: message.text } }); }
    catch (error) { if (error instanceof ReaderError && error.code === 'refused') reading = unreadable('The file could not be read.'); else throw error; }
    const result = checkReading({ reading, message, file, books });
    if (result.kind === 'invoice' && result.invoice.number) {
      // Later files in the same run see this invoice as known, so a copy attached twice is caught.
      books.knownInvoices = [...(books.knownInvoices ?? []), { supplierId: result.invoice.supplierId, number: result.invoice.number, date: result.invoice.date, totalCents: result.invoice.totalCents }];
      rememberPrices(books.lastPrices ??= {}, result);
      if (result.order && result.bill?.status === 'ready') (books.usedOrderIds ??= new Set()).add(result.order.id);
    }
    results.push(result);
  }
  const noticed = results.some((r) => r.flags?.some((f) => f.code === 'bank-change-notice'));
  if (!noticed && mentionsBankChange(emailText)) {
    const { supplier } = matchSupplier({ supplierAbn: null, supplierName: message.fromName }, message.from, books.suppliers);
    results.push({ kind: 'bank-notice', message: brief(message), file: null, supplier: supplier ? { id: supplier.id, name: supplier.name } : null,
      flags: [{ code: 'bank-change-notice', to: TO_OWNER, freezeSupplier: Boolean(supplier), message: `${supplier?.name ?? message.from} emailed about changed bank details. Nothing is changed${supplier ? ' and payments to them are frozen' : ''} until you confirm by phone.` }],
      forOwner: true, freezeSupplier: Boolean(supplier), summary: 'An email about changed bank details. Goes to Zaynn.' });
  }
  if (!results.length) results.push({ kind: 'ignored', message: brief(message), file: null, flags: [], forOwner: false, freezeSupplier: false, summary: 'No invoice attached.' });
  return results;
}

/** Remembers which emails were handled, since the mailbox itself is never marked. */
export function memorySeen(initial = []) {
  const set = new Set(initial);
  return { has: (id) => set.has(id), add: (id) => { set.add(id); }, all: () => [...set] };
}

/**
 * Read everything new in each store's inbox once.
 * @param {object} input { mailboxes: [mailbox with .store], reader, books, seen, audit, settings, since, keep, limit }
 *   keep   async ({ key, found, message }) => void. Called once per handled email, in place of seen.add: the caller
 *          stores the results and marks the email seen together, so a stop between the two can never lose an invoice.
 *   limit  the most emails listed from one mailbox in one go. When a mailbox has more, `more` says where the next
 *          run must start from, so the rest are not skipped.
 * @returns {Promise<{ results: Array, read: number, stopped: string|null, more: string|null }>}
 */
export async function readInbox({ mailboxes, mailbox, reader, books, seen = memorySeen(), audit = null, settings = { mode: 'test' }, since, keep = null, limit = 1000 }) {
  const results = [];
  let read = 0, stopped = null, more = null;
  for (const box of mailboxes ?? [mailbox]) {
    let messages;
    try {
      messages = await box.listMessages({ since, limit });
      // A full list means there may be more behind it: the next run starts at the last email this one listed.
      const last = messages.length >= limit ? messages.at(-1)?.receivedAt : null;
      if (last && (!more || last < more)) more = last;
    }
    catch (error) {
      // One mailbox being down does not stop the other store's invoices.
      stopped = `${box.mailbox}: ${String(error?.message ?? error)}`;
      audit?.record({ store: box.store ?? undefined, action: 'failed:read-accounts-mailbox', mode: settings.mode, detail: { mailbox: box.mailbox, error: stopped } });
      continue;
    }
    for (const listed of messages) {
      const message = { ...listed, mailbox: box.mailbox, store: box.store ?? null };
      const key = `${box.mailbox}|${message.internetMessageId ?? message.id}`;
      if (seen.has(key)) continue;
      try {
        const { files } = message.hasAttachments ? await box.attachments(message.id) : { files: [] };
        const found = await processMessage({ message, files, reader, books });
        if (keep) await keep({ key, found, message }); else seen.add(key);
        results.push(...found); read += 1;
        audit?.record({ store: box.store ?? undefined, action: 'read:accounts-email', mode: settings.mode, detail: { message: brief(message), found: found.map((r) => ({ kind: r.kind, supplier: r.supplier?.name ?? null, number: r.invoice?.number ?? null, summary: r.summary, held: r.bill?.heldFor ?? [] })) } });
      } catch (error) {
        // An outage is not a verdict on the invoice: stop this mailbox, leave the email unseen and pick it up on the next run.
        stopped = String(error?.message ?? error);
        audit?.record({ store: box.store ?? undefined, action: 'failed:read-accounts-email', mode: settings.mode, detail: { message: brief(message), error: stopped } });
        break;
      }
    }
  }
  return { results, read, stopped, more };
}
