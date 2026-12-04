// The decision. Everything that lands in an accounts inbox ends in exactly one of these, with the reason in plain
// words, so Books knows what it has to do next and Zaynn can see why. Pure: it only reads a checked result.
//
//   enter-bill          matches its order and adds up: ready to enter and pay on the next run
//   enter-service-bill  from a known service supplier (pest control, linen, gas): no order is ever expected
//   query-supplier      the supplier got something wrong: Books writes to them and holds the amount in question
//   apply-credit        a credit note: take it off what is owed, or get it refunded if the invoice was already paid
//   reconcile-statement a statement: compared with the invoices Books holds; a difference becomes query-supplier or ask-owner
//   ask-owner           only Zaynn can settle it: unknown sender, changed bank details, unreadable, no order, over a cap
//   file                nothing to do: marketing, delivery notices, order confirmations, remittances
//
// `ready` says whether Books can carry the decision out today. Deciding never sends, pays or changes anything.

import { TO_SUPPLIER, TO_OWNER } from './invoice-checks.mjs';
import { formatCents } from './money.mjs';
import { lookUp, isBillingService } from './invoice-reader-register.mjs';

export const ACTIONS = ['enter-bill', 'enter-service-bill', 'query-supplier', 'apply-credit', 'reconcile-statement', 'ask-owner', 'file'];
const FRAUD = new Set(['bank-change-notice', 'bank-details-changed', 'abn-mismatch', 'sender-mismatch']);
const d = (action, why, more = {}) => ({ action, ready: true, why, ...more });

/**
 * @param {object} result   from checkReading / processMessage in mailbox-invoices.mjs (with `issuer`)
 * @param {object} context  { register: extra register entries, knownInvoices: [{ supplierId, number, totalCents, paid? }], limits: { serviceBillCents } }
 * @returns {{ action, ready, why, supplier?, amountCents?, against? }}
 */
export function decide(result, { register = [], knownInvoices = [], limits = {}, payeesByAbn = {} } = {}) {
  const digits = (v) => String(v ?? '').replace(/\D/g, '');
  const known = lookUp(result.issuer ?? { name: result.supplier?.name }, register);
  const who = result.supplier?.name ?? known?.entry.name ?? result.issuer?.name ?? result.message?.from ?? 'the sender';
  const flags = result.flags ?? [], issues = result.check?.issues ?? [];
  const all = [...issues, ...flags];
  const tag = known ? { supplier: { key: known.entry.key, name: known.entry.name, kind: known.entry.kind, what: known.entry.what, knownBy: known.by } } : {};

  // Anything that smells of fraud outranks every other reading of the document.
  const fraud = all.find((i) => i.freezeSupplier || FRAUD.has(i.code));
  if (result.freezeSupplier || fraud || result.kind === 'bank-notice') return d('ask-owner', fraud?.message ?? result.summary ?? `${who} wrote about bank details.`, { ...tag, urgent: true, reasons: [...new Set(all.filter((i) => i.freezeSupplier || FRAUD.has(i.code)).map((i) => i.code))].concat(fraud ? [] : ['bank-change-notice']) });

  if (result.kind === 'ignored') return d('file', 'No invoice attached.', tag);
  if (result.kind === 'copy') return d('file', result.summary, tag);
  if (result.kind === 'not-an-invoice') {
    const statement = result.documentType === 'statement' || /\bstatements?\b|account summary|outstanding account/i.test(result.message?.subject ?? '');
    if (statement) return { ...d('reconcile-statement', `A statement from ${who}. It should be compared with the bills Books holds.`, tag), ready: false, waitingOn: 'It has not been read as a statement yet.' };
    return d('file', result.summary ?? 'Not a supplier invoice.', tag);
  }
  if (result.kind === 'statement') {
    const rec = result.reconcile ?? {};
    const more = { ...tag, statement: { matched: rec.matched ?? 0, missing: rec.missing?.length ?? 0, differs: rec.differs?.length ?? 0, paidButListed: rec.paidButListed?.length ?? 0, owingCents: rec.owingCents ?? null } };
    if (!result.supplier) return { ...d('reconcile-statement', result.summary, more), ready: false, waitingOn: 'They are not a supplier Books holds bills for.' };
    if (!rec.comparedFrom) return { ...d('reconcile-statement', result.summary, more), ready: false, waitingOn: 'Books holds no invoices from them yet.' };
    if (rec.agrees) return d('reconcile-statement', result.summary, more);
    const toOwner = issues.filter((i) => i.to !== TO_SUPPLIER), toSupplier = issues.filter((i) => i.to === TO_SUPPLIER);
    if (toOwner.length) return d('ask-owner', toOwner.map((i) => i.message).join(' '), { ...more, reasons: issues.map((i) => i.code) });
    return d('query-supplier', `${who} statement: ${toSupplier.length === 1 ? toSupplier[0].message.replace('your statement', 'their statement').replace('we have not', 'Books has not').replace('the invoice we hold', 'the invoice Books holds') : result.summary} Books asks them for ${rec.missing?.length ? 'a copy' : 'the right figure'}.`, { ...more, reasons: toSupplier.map((i) => i.code) });
  }
  if (result.kind === 'unreadable') return d('ask-owner', `Could not read this document from ${who}: ${result.summary} Check the original.`, { ...tag, reasons: [result.gaveUp ? 'gave-up' : 'unreadable'] });

  if (result.kind === 'credit-note') {
    const number = result.invoice?.number, ref = String(result.creditFor ?? '').toLowerCase();
    const mine = knownInvoices.filter((k) => k.supplierId && k.supplierId === result.invoice?.supplierId);
    const original = ref ? mine.find((k) => k.number && ref.includes(String(k.number).toLowerCase())) : null;
    const amountCents = Math.abs(result.invoice?.totalCents ?? 0);
    if (!result.supplier) return d('ask-owner', `A credit note for ${formatCents(amountCents)} from ${who}, who is not a supplier Books knows.`, { ...tag, amountCents, reasons: ['unknown-supplier'] });
    return d('apply-credit', original
      ? `Credit note ${number} from ${who} for ${formatCents(amountCents)} against invoice ${original.number}. ${original.paid ? 'That invoice is already paid, so the credit comes off their next payment, or is asked back as a refund if nothing more is owed.' : 'It comes off that invoice before it is paid.'}`
      : `Credit note ${number} from ${who} for ${formatCents(amountCents)}. It names no invoice Books holds, so it comes off their next payment.`,
    { ...tag, amountCents, against: original?.number ?? null, refund: Boolean(original?.paid) });
  }

  // An invoice.
  const total = result.invoice?.totalCents ?? 0;
  if (result.bill?.status === 'ready') return d('enter-bill', `${who} invoice ${result.invoice.number} for ${formatCents(total)} matches its order and adds up.`, { ...tag, amountCents: total });

  // A photo of a shop receipt (a supermarket, a hardware shop): bought and paid for over the counter, so there is no order to match, nobody
  // to pay and no bank details to hold. Books keeps what it read (the lines and the GST) and it is matched to the card or cash line in Xero.
  // Only when the shop is not a supplier ordered from in Workforce: a paper invoice from one of those takes the usual road below.
  if (result.message?.from === 'photo-upload' && !result.supplier) {
    const AT_THE_SHOP = new Set(['no-order', 'unknown-supplier', 'new-sender', 'supplier-not-confirmed']);
    const left = all.filter((i) => !AT_THE_SHOP.has(i.code));
    const number = result.invoice?.number ?? '', gst = result.invoice?.gstCents ?? 0;
    if (left.length && left.every((i) => i.code === 'duplicate')) return d('file', `${who} receipt ${number}: a second photo of a receipt Books already holds.`, tag);
    if (left.length) return d('ask-owner', `Receipt ${number} from ${who} for ${formatCents(total)}: ${left[0].message} Check the photo against the paper.`, { ...tag, amountCents: total, receipt: true, reasons: left.map((i) => i.code) });
    return d('file', `Receipt ${number} from ${who} for ${formatCents(total)}, ${gst > 0 ? `with ${formatCents(gst)} GST to claim` : 'with no GST shown'}. Paid at the shop, so there is no order to match and nothing to pay. It is matched to the card or cash line in Xero.`,
      { ...tag, amountCents: total, gstCents: gst, receipt: true });
  }

  const service = known?.entry.kind === 'service';
  // A business the register knows by its ABN that is not a Workforce supplier is never ordered from there, so no order can match.
  const outsideWorkforce = known?.by === 'abn' && !result.supplier;
  const noOrderNeeded = service || known?.entry.orderedOutsideWorkforce === true || outsideWorkforce;
  // What is left once the things that do not apply to a bill with no order are set aside.
  const ignorable = (i) => noOrderNeeded && (i.code === 'no-order' || i.code === 'unknown-supplier' || (i.code === 'new-sender' && (known?.by === 'abn' || isBillingService(result.message?.from))));
  const rest = all.filter((i) => !ignorable(i));
  const toSupplier = rest.filter((i) => i.to === TO_SUPPLIER), toOwner = rest.filter((i) => i.to !== TO_SUPPLIER);

  if (noOrderNeeded && !rest.length) {
    const cap = limits.serviceBillCents;
    if (cap != null && total > cap) return d('ask-owner', `${who} (${known.entry.what}) invoice ${result.invoice.number} for ${formatCents(total)} is over what a bill with no order may be without asking.`, { ...tag, amountCents: total, reasons: ['over-cap'] });
    // No Workforce supplier: the confirmed payee list may still hold them under the ABN printed on the invoice.
    const held = result.supplier ? null : payeesByAbn[digits(result.issuer?.abn)];
    const printed = result.invoice?.bank;
    if (held?.confirmed && held.bank && printed?.bsb && printed?.accountNumber && (digits(printed.bsb) !== digits(held.bank.bsb) || digits(printed.accountNumber) !== digits(held.bank.accountNumber))) {
      return d('ask-owner', `${who} invoice ${result.invoice.number} prints bank details that are not the ones you confirmed for them. Nothing is changed. Confirm by phone before anything is paid.`, { ...tag, amountCents: total, urgent: true, reasons: ['bank-details-changed'] });
    }
    // A supplier that takes its money by direct debit is never paid from the payee list, so it does not wait on it.
    const payee = result.supplier || held?.confirmed || known.entry.directDebit === true ? null : 'They are not on the confirmed payee list yet.';
    return { ...d('enter-service-bill', `${who} (${known.entry.what}) invoice ${result.invoice.number} for ${formatCents(total)}. ${service ? 'No order is expected for this supplier.' : 'They are not ordered from in Workforce, so there is no order to match.'}`, { ...tag, amountCents: total }), ...(payee ? { ready: false, waitingOn: payee } : {}) };
  }
  // A second copy of an invoice Books already holds is filed. Nobody is asked anything.
  if (toSupplier.length && !toOwner.length && toSupplier.every((i) => i.code === 'duplicate')) return d('file', `${who} invoice ${result.invoice.number}: a second copy of an invoice Books already holds.`, tag);
  if (toSupplier.length && !toOwner.length) {
    const held = result.check?.heldCents ?? 0;
    return d('query-supplier', `${who} invoice ${result.invoice.number}: ${toSupplier.map((i) => i.message).join(' ')}${held ? ` ${formatCents(held)} is held until they answer; the rest can be paid.` : ''}`, { ...tag, amountCents: held, reasons: toSupplier.map((i) => i.code) });
  }
  const first = toOwner.find((i) => i.to === TO_OWNER) ?? toOwner[0] ?? rest[0];
  const unknown = !result.supplier && !known;
  return d('ask-owner', unknown ? `An invoice for ${formatCents(total)} from ${who}, who Books does not know. Say what they supply and it will know next time.` : `${who} invoice ${result.invoice?.number ?? ''}: ${first?.message ?? result.summary}`,
    { ...tag, amountCents: total, reasons: rest.map((i) => i.code), ...(toSupplier.length ? { alsoForSupplier: toSupplier.map((i) => i.code) } : {}) });
}
