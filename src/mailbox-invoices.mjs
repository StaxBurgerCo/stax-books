// The two store accounts inboxes, end to end: new emails -> their PDF and picture attachments -> a reading -> the supplier,
// store and Workforce order -> checkInvoice -> a bill that is ready, or held with the reason and who it goes to.
// Reads only. It sends nothing, changes nothing in the mailbox and writes nothing to Xero: a ready bill is
// handed to the rest of Books, which enters it through guardedWrite.

import { createHash } from 'node:crypto';
import { checkInvoice, canAutoApprove, TO_OWNER, TO_SUPPLIER } from './invoice-checks.mjs';
import { prepareInvoice, mentionsBankChange, matchSupplier, changesSinceLastInvoice } from './invoice-reader-match.mjs';
import { unreadable, ReaderError } from './invoice-reader.mjs';
import { decide } from './invoice-reader-decide.mjs';
import { readStatement, reconcileStatement } from './invoice-reader-statement.mjs';
import { formatCents } from './money.mjs';
import { placeBillLine, sharedLine, storeCodesFor, generalFoodAccount } from './chart-of-accounts.mjs';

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
  const base = { message: brief(message), file: file ? { name: file.name, sha256: file.sha256 } : null, ...(reading.usage ? { usage: reading.usage } : {}),
    issuer: { name: reading.supplierName ?? null, abn: reading.supplierAbn ?? null } };
  const emailText = `${message.subject ?? ''}\n${message.text ?? ''}`;
  // A remittance, an order confirmation or something that is not a supplier document at all (a job photo, a flyer) has
  // no invoice number or total, so it can never be "readable" as an invoice. It is filed, not put to the owner. Only a
  // file the reader could not make out at all stays unreadable, except "other": that already says it is no invoice.
  const notAnInvoice = NOT_INVOICES[reading.documentType] && (reading.readable || reading.documentType === 'other' || (reading.confidence !== 'unreadable' && reading.documentType !== 'statement'));
  if (notAnInvoice) {
    const notice = reading.mentionsBankChange || mentionsBankChange(emailText);
    return { ...base, kind: 'not-an-invoice', documentType: reading.documentType, summary: `${NOT_INVOICES[reading.documentType]}${reading.documentType === 'other' && reading.problems ? ` ${reading.problems}` : ''}`, flags: [], forOwner: notice, freezeSupplier: false };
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
    return { ...base, creditFor: reading.orderReference ?? null, kind: 'credit-note', supplier: supplierOut, store, order: order ? { id: order.id } : null, invoice, check: { issues: [], notes: [], heldCents: 0 }, flags,
      priceChanges: [], bill: null, forOwner: true, freezeSupplier: flags.some((f) => f.freezeSupplier), summary: `Credit note ${invoice.number} from ${supplier?.name ?? 'an unknown sender'}.` };
  }
  const check = checkInvoice(invoice, context);
  const name = (sku) => lines.find((l) => l.sku === sku)?.description ?? sku;
  // With a trusted price list, changes are against the list. Without one, against what this supplier last invoiced.
  const priceChanges = prepared.catalogueTrusted ? [
    ...check.issues.filter((i) => i.code === 'price').map((i) => ({ sku: i.sku, name: name(i.sku), direction: 'up', fromCents: i.fromCents, toCents: i.toCents, percent: i.percent })),
    ...check.notes.filter((n) => n.code === 'price-drop').map((n) => ({ sku: n.sku, name: name(n.sku), direction: 'down', fromCents: n.fromCents, toCents: n.toCents, percent: n.percent })),
  ] : changesSinceLastInvoice({ lines, supplier, basis: prepared.basis, last: books.lastPrices?.[supplier?.id] ?? {}, toleranceCents: books.limits?.priceToleranceCents ?? 0 });
  // The account for each line, from the shared account list: the item first, then the supplier, otherwise the bill is
  // held until a rule exists. GST is never taken from the account: it comes from the invoice.
  // A food line whose own account this store's Xero does not have (cheese, say) goes to that store's general food account (named per store in the account list). It is food either way, so the bill is not held for want of a finer account (owner, 5 Dec 2026: "all this needs a fix up").
  const FOOD_LINE = /^30[1-7]\d$/;
  const codesIn = (st, code) => { const own = storeCodesFor(st, code); if (own.length || !FOOD_LINE.test(String(code))) return own; const general = generalFoodAccount(st); return general ? [general] : own; };
  const coded = lines.map((l) => {
    const placed = placeBillLine({ supplier: supplier?.name ?? reading.supplierName ?? '', description: l.description, invoiceNumber: invoice.number ?? '' });
    return placed.code ? { code: placed.code, name: sharedLine(placed.code)?.name ?? null, by: placed.by, why: placed.why, storeCodes: store ? codesIn(store, placed.code) : [] } : { code: null, name: null, by: null, why: placed.why, storeCodes: [] };
  });
  const uncoded = lines.filter((l, i) => !coded[i].code && l.lineCents);
  if (supplier && store && uncoded.length) flags.push({ code: 'no-account', to: TO_OWNER, freezeSupplier: false,
    message: `Books has no account rule for ${uncoded.length === 1 ? 'this line' : `${uncoded.length} lines`}: ${uncoded.slice(0, 3).map((l) => `"${l.description}"`).join(', ')}${uncoded.length > 3 ? ' and more' : ''}. Say which cost line they belong to and it will know next time.` });
  const freezeSupplier = [...check.issues, ...flags].some((i) => i.freezeSupplier);
  const heldFor = [...check.issues, ...flags].map((i) => i.code);
  const ready = canAutoApprove(check) && flags.length === 0;
  // The bill never carries bank details from the invoice. Payment always uses the confirmed payee list.
  const bill = supplier && store ? { supplierId: supplier.id, supplierName: supplier.name, store, number: invoice.number, date: invoice.date, dueDate: invoice.dueDate ?? null,
    amountCents: invoice.totalCents, gstCents: invoice.gstCents, pricesIncludeGst: prepared.basis === 'inc', orderId: order?.id ?? null,
    lines: lines.map((l, i) => ({ sku: l.sku, code: l.code ?? null, description: l.description, qty: l.qty, unitCents: l.unitCents, lineCents: l.lineCents, account: coded[i] })),
    source: { ...base.message, file: base.file }, status: ready ? 'ready' : 'held', heldFor } : null;
  return { ...base, ...(prepared.standingNotice ? { bankSameAsConfirmed: true } : {}), kind: 'invoice', supplier: supplierOut, store, order: order ? { id: order.id } : null, invoice, check, flags, priceChanges, bill,
    forOwner: freezeSupplier || [...check.issues, ...flags].some((i) => i.to === TO_OWNER), freezeSupplier,
    summary: ready ? `${supplier.name} invoice ${invoice.number} matched to its order. Bill ready.` : `${supplier?.name ?? 'Unknown sender'} invoice ${invoice.number ?? ''} held: ${heldFor.join(', ')}.` };
}

/**
 * One read statement, compared with the invoices Books holds for that supplier. Pure. A statement is never a bill.
 * What only the supplier can fix (an invoice Books never received, an amount that differs) is raised with them;
 * an invoice Books has as paid that they still list goes to the owner.
 * @returns {object} { kind: 'statement', supplier, store, statement, reconcile, check, flags, forOwner, freezeSupplier, summary }
 */
export function checkStatement({ statement, message, file, books }) {
  const base = { message: brief(message), file: file ? { name: file.name, sha256: file.sha256 } : null, ...(statement.usage ? { usage: statement.usage } : {}),
    issuer: { name: statement.supplierName ?? null, abn: statement.supplierAbn ?? null } };
  let match = matchSupplier({ supplierAbn: statement.supplierAbn, supplierName: statement.supplierName }, message.from, books.suppliers);
  // A statement often carries the supplier's full legal name ("The Chefs Superstore" for "Chef Superstore"). Nothing is paid from a
  // statement, so one supplier sharing its first real word is taken as the same supplier.
  if (!match.supplier && statement.supplierName) {
    const firstWord = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w && w !== 'the')[0]?.replace(/s$/, '') ?? '';
    const word = firstWord(statement.supplierName);
    const hits = word.length >= 4 ? Object.entries(books.suppliers ?? {}).filter(([, s]) => s.active !== false && firstWord(s.name) === word) : [];
    if (hits.length === 1) match = { ...match, supplier: { id: hits[0][0], ...hits[0][1] }, how: 'name' };
  }
  const supplier = match.supplier;
  const supplierOut = supplier ? { id: supplier.id, name: supplier.name, matchedBy: match.how } : null;
  // Statements often come through a billing service. With the ABN matched, an unfamiliar sending address is not a worry here: nothing is paid from a statement.
  const flags = match.flags.filter((f) => !(f.code === 'new-sender' && match.how === 'abn'));
  // Bank details on a statement follow the invoice rule (Zaynn: "we only update if they stray from current"): details
  // that equal the confirmed payee's are old news whatever the wording says, details that differ go to the owner as
  // urgent, and wording alone only matters while there is nothing confirmed to compare with. Nothing is frozen from a
  // statement: payments only ever use the confirmed payee list.
  const digits = (v) => String(v ?? '').replace(/\D/g, '');
  const byAbn = !supplier && statement.supplierAbn ? books.payeesByAbn?.[statement.supplierAbn] : null;
  const onFile = supplier?.confirmed === true ? supplier.bank : byAbn?.confirmed === true ? byAbn.bank : null;
  const printed = statement.bank ?? null;
  const strays = Boolean(printed && onFile?.bsb && onFile?.accountNumber && (digits(printed.bsb) !== digits(onFile.bsb) || digits(printed.accountNumber) !== digits(onFile.accountNumber)));
  const bankSameAsConfirmed = Boolean(printed && onFile?.bsb && onFile?.accountNumber && !strays);
  const sender = supplier?.name ?? statement.supplierName ?? message.from;
  if (strays) flags.push({ code: 'bank-change-notice', to: TO_OWNER, freezeSupplier: false, message: `${sender}'s statement prints bank details that are not the ones you confirmed for them. Nothing is changed. Confirm by phone before anything is paid.` });
  else if (statement.mentionsBankChange && !bankSameAsConfirmed) flags.push({ code: 'bank-change-notice', to: TO_OWNER, freezeSupplier: false, message: `${sender}'s statement says their bank details are new or have changed${onFile ? ', and prints no details to compare with the ones you confirmed' : ', and Books has no confirmed details for them to compare'}. Nothing is changed until you confirm by phone.` });
  if (!statement.readable) {
    const why = statement.problems || (statement.unclear.length ? `Could not read: ${statement.unclear.slice(0, 6).join(', ')}.` : 'Could not read this statement.');
    return { ...base, kind: 'unreadable', documentType: 'statement', supplier: supplierOut, store: message.store ?? null, order: null, invoice: null, check: { issues: [], notes: [], heldCents: 0 }, flags, priceChanges: [], bill: null, forOwner: true, freezeSupplier: false, summary: why };
  }
  const held = supplier ? (books.knownInvoices ?? []).filter((k) => k.supplierId === supplier.id) : [];
  const reconcile = reconcileStatement(statement, held);
  const issue = (code, to, text, more = {}) => ({ code, to, message: text, ...more });
  const issues = supplier ? [
    ...reconcile.missing.map((m) => issue('statement-missing-invoice', TO_SUPPLIER, `Invoice ${m.reference} dated ${m.date}${m.amountCents == null ? '' : ` for ${formatCents(m.amountCents)}`} is on your statement but we have not received it.`, { reference: m.reference, cents: m.amountCents })),
    ...reconcile.differs.map((m) => issue('statement-amount-differs', TO_SUPPLIER, `Invoice ${m.reference} is ${formatCents(m.statementCents)} on your statement but the invoice we hold is for ${formatCents(m.booksCents)}.`, { reference: m.reference })),
    ...reconcile.paidButListed.map((m) => issue('statement-paid-listed', TO_OWNER, `${supplier.name} still lists invoice ${m.reference} (${formatCents(m.amountCents)}) as owing, and Books has it as paid.`, { reference: m.reference })),
  ] : [];
  const forOwner = !supplier || flags.length > 0 || issues.some((i) => i.to === TO_OWNER);
  const summary = !supplier ? `A statement from ${statement.supplierName ?? message.from}, who is not a supplier Books knows.`
    : !reconcile.comparedFrom ? `${supplier.name} statement: Books holds no invoices from them yet, so there is nothing to compare.`
    : reconcile.agrees ? `${supplier.name} statement agrees with Books: ${reconcile.matched} invoice${reconcile.matched === 1 ? '' : 's'} matched.`
    : `${supplier.name} statement does not agree with Books: ${[reconcile.missing.length && `${reconcile.missing.length} not received`, reconcile.differs.length && `${reconcile.differs.length} with a different amount`, reconcile.paidButListed.length && `${reconcile.paidButListed.length} paid but still listed`].filter(Boolean).join(', ')}.`;
  return { ...base, kind: 'statement', supplier: supplierOut, store: message.store ?? null, statement: { date: statement.date, owingCents: statement.owingCents, rows: statement.entries.length, entries: statement.entries.slice(0, 200) },
    reconcile, check: { issues, notes: [], heldCents: 0 }, flags, bill: null, forOwner, freezeSupplier: false, summary, ...(bankSameAsConfirmed ? { bankSameAsConfirmed: true } : {}) };
}

// Emails that say in their subject that they are not an invoice. Their attachments are not sent to the reader, which
// saves about a third of the reading cost. A subject that also says "invoice" is always read: better to pay for a
// read than to miss a bill. The email text is still checked for a bank-details notice either way.
const NOT_INVOICE_SUBJECT = /\b(statements?|remittance|order confirmation|sales order|delivery notification|order reminder|account summary|outstanding accounts?|price ?list|newsletter|catalogue)\b/i;
export const subjectSaysStatement = (subject) => /\b(statements?|account summary|outstanding accounts?)\b/i.test(String(subject ?? '')) && !/\binvoices?\b/i.test(String(subject ?? ''));
export const subjectSaysNotAnInvoice = (subject) => NOT_INVOICE_SUBJECT.test(String(subject ?? '')) && !/\binvoices?\b/i.test(String(subject ?? ''));

/** True when a checked invoice prints bank details that differ from the confirmed ones (a Workforce supplier, or a payee held by its ABN). */
function straysFromConfirmed(result, books) {
  if (result?.kind !== 'invoice') return false;
  if ((result.check?.issues ?? []).some((i) => i.code === 'bank-details-changed')) return true;
  const digits = (v) => String(v ?? '').replace(/\D/g, '');
  const held = result.supplier ? null : books.payeesByAbn?.[digits(result.issuer?.abn)], printed = result.invoice?.bank;
  return Boolean(held?.confirmed && held.bank && printed?.bsb && printed?.accountNumber && (digits(printed.bsb) !== digits(held.bank.bsb) || digits(printed.accountNumber) !== digits(held.bank.accountNumber)));
}

/**
 * An email with nothing attached, told apart by its subject alone (the text of an email is never followed):
 *   linked    "Invoice FM-123 from Some Supplier": a real invoice sent as a link (Tradify, MYOB). Books reads attachments only, so it is
 *             not read, and the row names the supplier so the gap can be seen.
 *   reminder  "Reminder: invoice due", "is overdue": about an invoice sent before.
 *   noise     a delivery notice, an order confirmation, a promotion: never an invoice.
 */
export function noAttachment(subject) {
  const text = String(subject ?? '').replace(/\s+/g, ' ').trim();
  if (/\binvoices?\b/i.test(text)) {
    const name = /\b(?:from|for)\s+(.{2,80}?)(?:\s+is\s+overdue|\s+due\b|\s*$)/i.exec(text)?.[1]?.trim() ?? null;
    const issuer = name ? { issuer: { name: name.slice(0, 80), abn: null } } : {};
    if (/\b(reminder|overdue|due in|past due|final notice)\b/i.test(text)) return { ...issuer, reminder: true, summary: `A reminder about an invoice${name ? ` from ${name}` : ''}. No invoice attached.` };
    return { ...issuer, linked: true, summary: `An invoice${name ? ` from ${name}` : ''} sent as a link, not read. Books reads attachments only.` };
  }
  if (NOT_INVOICE_SUBJECT.test(text) || /\b(promotions?|special offers?|specials|sale ends|\d+ ?% off|unsubscribe|webinar|free|buy \d+ get \d+|new range|price drop)\b/i.test(text)) return { noise: true, summary: 'Not an invoice (a notice or promotion).' };
  return { summary: 'No invoice attached.' };
}

/**
 * One email. Each PDF or picture attachment is read on its own. An email with no invoice attached is still
 * checked for a change-of-bank-details notice, which always goes to the owner.
 * @returns {Promise<Array>} results from checkReading, or one 'bank-notice' / 'ignored' entry
 */
export async function processMessage({ message, files = [], reader, books }) {
  const results = [];
  const emailText = `${message.subject ?? ''}\n${message.text ?? ''}`;
  const saysStatement = subjectSaysStatement(message.subject);
  // An attachment whose own name says invoice is read whatever the subject says ("Order confirmation" with INV-1234.pdf attached).
  const namedInvoice = files.some((f) => /inv(oice)?[\s_-]*\d|invoice/i.test(String(f.name ?? '')));
  const skip = files.length > 0 && !saysStatement && !namedInvoice && subjectSaysNotAnInvoice(message.subject);
  if (skip) results.push({ kind: 'not-an-invoice', documentType: 'other', message: brief(message), file: null, flags: [], forOwner: false, freezeSupplier: false, notRead: true, noise: true,
    summary: 'The subject says this is not an invoice, so the attachment was not read.' });
  const cover = { from: message.from, subject: message.subject, text: message.text };
  const ask = async (how) => { try { return await how(); } catch (error) { if (error instanceof ReaderError && error.code === 'refused') return null; throw error; } };
  for (const f of skip ? [] : files) {
    const file = { name: f.name, sha256: sha(f.data) };
    // The very same file again (sent to both stores, or re-sent) is not paid for twice: it points at the first read.
    const first = (books.readFiles ??= new Map()).get(file.sha256);
    if (first) {
      results.push({ kind: 'copy', message: brief(message), file, copyOf: first, flags: [], forOwner: false, freezeSupplier: false, notRead: true,
        summary: `The same file was already read${first.at ? ` on ${String(first.at).slice(0, 10)}` : ''}${first.number ? ` (${first.number})` : ''}${first.mailbox && first.mailbox !== (message.mailbox ?? null) ? ` in ${first.mailbox}` : ''}. Not read again.` });
      continue;
    }
    const remember = (r) => { books.readFiles.set(file.sha256, { kind: r.kind, number: r.invoice?.number ?? null, at: message.receivedAt ?? null, mailbox: message.mailbox ?? null }); return r; };
    // A statement gets the short statement reading. Whichever reading goes first, a document that turns out to be
    // the other kind is read again the right way: that costs a second read, and it is rare.
    let statement = saysStatement ? await ask(() => readStatement(reader, { files: [f], email: cover })) : undefined;
    const isInvoiceAfterAll = statement?.readable && ['invoice', 'credit_note'].includes(statement.documentType);
    let reading = saysStatement && !isInvoiceAfterAll ? null : (await ask(() => reader.read({ files: [f], email: cover })) ?? unreadable('The file could not be read.'));
    // A statement has no invoice number, so the invoice reading of one is never "readable": go by what it says it is.
    if (reading && reading.documentType === 'statement' && reading.confidence !== 'unreadable') { statement = await ask(() => readStatement(reader, { files: [f], email: cover })); reading = null; }
    if (!reading) {
      if (statement === null) statement = { readable: false, unclear: [], problems: 'The file could not be read.', mentionsBankChange: false, entries: [] };
      results.push(remember(statement.readable && statement.documentType !== 'statement'
        ? { kind: 'not-an-invoice', documentType: statement.documentType, message: brief(message), file, ...(statement.usage ? { usage: statement.usage } : {}), issuer: { name: statement.supplierName, abn: statement.supplierAbn }, flags: [], forOwner: false, freezeSupplier: false, summary: NOT_INVOICES[statement.documentType] ?? NOT_INVOICES.other }
        : checkStatement({ statement, message, file, books })));
      continue;
    }
    let result = checkReading({ reading, message, file, books });
    // Bank details that stray from the confirmed ones are the most serious thing Books can say, and a scan can turn one digit into another.
    // So the file is read a second time before it is said (owner, 5 Dec 2026: "nice n fresh hasn't changed account I dont think?"). Two reads
    // that agree raise it as before. Two reads that differ mean the digits could not be read: no alarm from that, and the invoice says so.
    // Nothing is ever paid from an invoice's printed details either way; payments use the confirmed payee list only.
    if (straysFromConfirmed(result, books) && reading.bank) {
      const again = await ask(() => reader.read({ files: [f], email: cover }));
      const digits = (b) => `${String(b?.bsb ?? '').replace(/\D/g, '')}|${String(b?.accountNumber ?? '').replace(/\D/g, '')}`;
      if (again && again.confidence !== 'unreadable' && digits(again.bank) !== digits(reading.bank)) {
        const second = again.bank ? checkReading({ reading: { ...reading, bank: again.bank }, message, file, books }) : null;
        // The second read matches the confirmed details: that is what is printed. Otherwise neither read can be trusted, so no details are kept.
        result = second && !straysFromConfirmed(second, books) ? second : { ...checkReading({ reading: { ...reading, bank: null }, message, file, books }), bankUnclear: true };
        result.bankReadTwice = true;
      }
    }
    if (result.kind === 'invoice' && result.invoice.number) {
      // Later files in the same run see this invoice as known, so a copy attached twice is caught.
      books.knownInvoices = [...(books.knownInvoices ?? []), { supplierId: result.invoice.supplierId, number: result.invoice.number, date: result.invoice.date, totalCents: result.invoice.totalCents }];
      rememberPrices(books.lastPrices ??= {}, result);
      if (result.order && result.bill?.status === 'ready') (books.usedOrderIds ??= new Set()).add(result.order.id);
    }
    results.push(remember(result));
  }
  // A document whose printed bank details equal the confirmed payee's settles it: the same standing wording in the
  // covering email is not raised a second time.
  const noticed = results.some((r) => r.bankSameAsConfirmed || r.flags?.some((f) => f.code === 'bank-change-notice'));
  if (!noticed && mentionsBankChange(emailText)) {
    const { supplier } = matchSupplier({ supplierAbn: null, supplierName: message.fromName }, message.from, books.suppliers);
    results.push({ kind: 'bank-notice', message: brief(message), file: null, supplier: supplier ? { id: supplier.id, name: supplier.name } : null,
      flags: [{ code: 'bank-change-notice', to: TO_OWNER, freezeSupplier: Boolean(supplier), message: `${supplier?.name ?? message.from} emailed about changed bank details. Nothing is changed${supplier ? ' and payments to them are frozen' : ''} until you confirm by phone.` }],
      forOwner: true, freezeSupplier: Boolean(supplier), summary: 'An email about changed bank details. Goes to Zaynn.' });
  }
  if (!results.length) results.push({ kind: 'ignored', message: brief(message), file: null, flags: [], forOwner: false, freezeSupplier: false, ...noAttachment(message.subject) });
  // Every result leaves with one decision: what Books does next, and why.
  for (const r of results) r.decision = decide(r, { register: books.register ?? [], knownInvoices: books.knownInvoices ?? [], limits: books.limits ?? {}, payeesByAbn: books.payeesByAbn ?? {} });
  return results;
}

/** Remembers which emails were handled, since the mailbox itself is never marked. */
export function memorySeen(initial = []) {
  const set = new Set(initial);
  return { has: (id) => set.has(id), add: (id) => { set.add(id); }, all: () => [...set] };
}

/** How many times an email has failed to be read, and when. The service swaps in a kept store. */
export function memoryStrikes() {
  const map = new Map();
  return { get: (key) => map.get(key) ?? null, clear: (key) => { map.delete(key); },
    add: (key, at) => { const had = map.get(key); map.set(key, { count: (had?.count ?? 0) + 1, firstAt: had?.firstAt ?? at, lastAt: at }); return map.get(key); } };
}
const STRIKES = 3, GIVE_UP_AFTER_MS = 24 * 3600000, WAIT_MS = 15 * 60000, MAX_WAIT_MS = 6 * 3600000;
// A fault in how Books is set up (no key, a request the reader rejects) is never held against an email.
const setUpFault = (error) => error instanceof ReaderError && ['key', 'request', 'off'].includes(error.code);

/**
 * Read everything new in each store's inbox once.
 * @param {object} input { mailboxes: [mailbox with .store], reader, books, seen, audit, settings, since, keep, limit }
 *   keep   async ({ key, found, message }) => void. Called once per handled email, in place of seen.add: the caller
 *          stores the results and marks the email seen together, so a stop between the two can never lose an invoice.
 *   limit  the most emails listed from one mailbox in one go. When a mailbox has more, `more` says where the next
 *          run must start from, so the rest are not skipped.
 * @returns {Promise<{ results: Array, read: number, stopped: string|null, more: string|null }>}
 */
export async function readInbox({ onLinkFile = null, mailboxes, mailbox, reader, books, seen = memorySeen(), audit = null, settings = { mode: 'test' }, since, keep = null, limit = 1000, strikes = memoryStrikes(), now = () => Date.now(), linkReader = null }) {
  const results = [];
  let read = 0, stopped = null, more = null, readerWorked = false, waiting = 0;
  const suspects = [];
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
      // An email that keeps failing waits longer each time (15 minutes, 30, an hour, up to 6 hours), and does not hold up the emails behind it.
      const struck = strikes.get(key);
      if (struck && now() - Date.parse(struck.lastAt) < Math.min(MAX_WAIT_MS, WAIT_MS * 2 ** (struck.count - 1)) - 60000) { waiting += 1; if (struck.count >= STRIKES) suspects.push({ key, message, box, struck }); continue; }
      try {
        let { files } = message.hasAttachments ? await box.attachments(message.id) : { files: [] };
        // An invoice sent as a link with nothing attached: the PDF behind the link is read as if it had been attached (see invoice-links.mjs).
        let link = null;
        if (!files.length && linkReader && !box.photos && noAttachment(message.subject).linked) {
          link = await linkReader({ text: message.text });
          audit?.record({ store: box.store ?? undefined, action: link.file ? 'read:invoice-link' : 'failed:invoice-link', mode: settings.mode, detail: { message: brief(message), host: link.file?.viaLink ?? null, why: link.why ?? null } });
          if (link.passing) throw new Error(`The invoice link could not be opened yet: ${link.why}.`);
          if (link.file) files = [link.file];
        }
        const found = await processMessage({ message, files, reader, books });
        if (link?.file) for (const r of found) r.viaLink = link.file.viaLink;
        // The fetched PDF is handed on once (to be passed to Dext); a failure there never loses the read.
        if (link?.file && onLinkFile) { try { await onLinkFile({ box, file: link.file, found }); } catch { /* logged by the caller */ } }
        else if (link) for (const r of found) if (r.kind === 'ignored') { r.linkTried = link.why; if (link.seen) r.linkSeen = link.seen; r.summary = `${String(r.summary).replace(/ Books reads attachments only\.$/, '')} Books opened the link: ${link.why}.`; }
        if (keep) await keep({ key, found, message }); else seen.add(key);
        strikes.clear(key);
        if (found.some((r) => r.file && !r.notRead)) readerWorked = true;
        results.push(...found); read += 1;
        audit?.record({ store: box.store ?? undefined, action: 'read:accounts-email', mode: settings.mode, detail: { message: brief(message), found: found.map((r) => ({ kind: r.kind, supplier: r.supplier?.name ?? null, number: r.invoice?.number ?? null, summary: r.summary, held: r.bill?.heldFor ?? [] })) } });
      } catch (error) {
        // An outage is not a verdict on the invoice: leave the email unseen and pick it up on a later run.
        stopped = String(error?.message ?? error);
        audit?.record({ store: box.store ?? undefined, action: 'failed:read-accounts-email', mode: settings.mode, detail: { message: brief(message), error: stopped } });
        if (setUpFault(error)) break;
        const strike = strikes.add(key, new Date(now()).toISOString());
        // The first failures stop this mailbox, as an outage would. An email that has failed three times is stepped over instead.
        if (strike.count < STRIKES) break;
        suspects.push({ key, message, box, struck: strike, error: stopped });
      }
    }
  }
  // Giving up on an email is a verdict, so it needs proof the trouble is that email and not an outage: the reader
  // worked on another file in this same run, or the email has been failing for a whole day. It then goes to the owner.
  for (const { key, message, box, struck, error } of suspects) {
    if (!(readerWorked || now() - Date.parse(struck.firstAt) >= GIVE_UP_AFTER_MS)) continue;
    const gaveUp = { kind: 'unreadable', message: brief(message), file: null, flags: [], forOwner: true, freezeSupplier: false, gaveUp: true,
      summary: `This email could not be read after ${struck.count} tries${error ? ` (${error})` : ''}. Open the original email.` };
    gaveUp.decision = decide(gaveUp, { register: books.register ?? [], knownInvoices: books.knownInvoices ?? [], limits: books.limits ?? {}, payeesByAbn: books.payeesByAbn ?? {} });
    try {
      if (keep) await keep({ key, found: [gaveUp], message }); else seen.add(key);
      strikes.clear(key); results.push(gaveUp); read += 1; if (!error) waiting -= 1;
      audit?.record({ store: box.store ?? undefined, action: 'gave-up:accounts-email', mode: settings.mode, detail: { message: brief(message), tries: struck.count } });
    } catch { /* kept for the next run */ }
  }
  // `waiting` is how many emails are sitting out a wait: the caller must keep looking back far enough to meet them again.
  return { results, read, stopped, more, waiting };
}
