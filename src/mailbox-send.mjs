// Emails a supplier about an invoice that is wrong or does not add up, from the store's own accounts mailbox.
// This is the only file that can send. Every send goes through guardedWrite, so nothing leaves unless Books is
// live and not paused; in test and shadow modes the email is written to the log as "would send" and not sent.
// Who it writes to is never taken from the invoice or the email it arrived in: only the addresses Stax already
// holds for that supplier. Anything that smells of fraud (changed bank details, an unknown sender, a wrong ABN)
// is never raised with the sender. It goes to Zaynn.

import { createHash } from 'node:crypto';
import { guardedWrite } from './guard.mjs';
import { TO_SUPPLIER } from './invoice-checks.mjs';
import { formatCents } from './money.mjs';
import { MailboxError } from './mailbox.mjs';

const STORE_NAMES = { prospect: 'Prospect', grove: 'Golden Grove' };
const OWNER_ONLY = new Set(['bank-change-notice', 'new-sender', 'sender-mismatch', 'abn-mismatch']);
const validEmail = (e) => typeof e === 'string' && e.length <= 254 && /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(e);

/**
 * The email for one checked invoice, or the reason there is none. Pure.
 * @param {object} result    from checkReading in mailbox-invoices.mjs
 * @param {object} supplier  the supplier as Stax holds it: { name, emails: [] }
 * @returns {{ email: { to, subject, body, key } | null, reason: string | null }}
 */
export function supplierQuery(result, supplier) {
  if (result?.kind === 'statement') return statementQuery(result, supplier);
  if (result?.kind !== 'invoice') return { email: null, reason: 'not an invoice' };
  const all = [...(result.check?.issues ?? []), ...(result.flags ?? [])];
  if (result.freezeSupplier || all.some((i) => i.freezeSupplier || OWNER_ONLY.has(i.code))) return { email: null, reason: 'goes to the owner, not the sender' };
  const issues = (result.check?.issues ?? []).filter((i) => i.to === TO_SUPPLIER);
  if (!issues.length) return { email: null, reason: 'nothing to raise with the supplier' };
  const to = [...new Set((supplier?.emails ?? []).map((e) => String(e).trim().toLowerCase()).filter(validEmail))].slice(0, 10);
  if (!to.length) return { email: null, reason: 'no email address held for this supplier' };
  const store = STORE_NAMES[result.store] ?? result.store ?? '';
  const number = result.invoice.number;
  const held = result.check.heldCents ?? 0;
  const body = [
    `Hi ${supplier.name},`,
    '',
    `We have checked invoice ${number} dated ${result.invoice.date} for Stax Burger Co ${store} (total ${formatCents(result.invoice.totalCents)}) against our order and found the following:`,
    '',
    ...issues.map((i) => `- ${i.message}${i.cents ? ` (${formatCents(i.cents)})` : ''}`),
    '',
    held > 0 ? `The amount in question is ${formatCents(held)}. Please send a corrected invoice or a credit note, or let us know if we have this wrong.` : 'Please send a corrected invoice, or let us know if we have this wrong.',
    '',
    'Thanks,',
    `Stax Burger Co ${store} accounts`,
  ].join('\n');
  // One email per invoice and set of findings: the same findings are never raised twice.
  const key = createHash('sha256').update(JSON.stringify([result.supplier?.id, number, issues.map((i) => [i.code, i.sku ?? null, i.cents ?? null])])).digest('hex').slice(0, 32);
  return { email: { to, subject: `Query on invoice ${number} (Stax Burger Co ${store})`, body, key }, reason: null };
}

/** The email about a statement that lists invoices Books never received, or amounts that differ. Pure. */
function statementQuery(result, supplier) {
  const all = [...(result.check?.issues ?? []), ...(result.flags ?? [])];
  if (all.some((i) => i.freezeSupplier || OWNER_ONLY.has(i.code))) return { email: null, reason: 'goes to the owner, not the sender' };
  const issues = (result.check?.issues ?? []).filter((i) => i.to === TO_SUPPLIER);
  if (!issues.length) return { email: null, reason: 'nothing to raise with the supplier' };
  const to = [...new Set((supplier?.emails ?? []).map((e) => String(e).trim().toLowerCase()).filter(validEmail))].slice(0, 10);
  if (!to.length) return { email: null, reason: 'no email address held for this supplier' };
  const store = STORE_NAMES[result.store] ?? result.store ?? '';
  const missing = issues.some((i) => i.code === 'statement-missing-invoice');
  const body = [
    `Hi ${supplier.name},`,
    '',
    `We have compared your statement${result.statement?.date ? ` dated ${result.statement.date}` : ''} for Stax Burger Co ${store} with the invoices we hold and found the following:`,
    '',
    ...issues.map((i) => `- ${i.message}`),
    '',
    missing ? 'Please send a copy of each invoice we have not received to this address, so it can be checked and paid.' : 'Please let us know which figure is right.',
    '',
    'Thanks,',
    `Stax Burger Co ${store} accounts`,
  ].join('\n');
  // One email per set of findings: next month's statement listing the same invoices does not ask again.
  const key = createHash('sha256').update(JSON.stringify([result.supplier?.id, 'statement', issues.map((i) => [i.code, i.reference ?? null]).sort()])).digest('hex').slice(0, 32);
  return { email: { to, subject: `Query on your statement (Stax Burger Co ${store})`, body, key }, reason: null };
}

const flatRef = (v) => String(v ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase();
/**
 * Asking a supplier to send again the invoices their statement lists and Stax never received (owner, 5 Dec 2026). Once per invoice.
 * @param {object} result    a statement result
 * @param {object} supplier  as Stax holds it: { name, emails }
 * @param {object} o         { sent, have(reference): true when the invoice has arrived or Xero holds it }
 * @returns {{ email: { to, subject, body, key, keys } | null, reason: string | null }}
 */
export function resendRequest(result, supplier, { sent = memorySent(), have = () => false } = {}) {
  if (result?.kind !== 'statement' || !result.supplier?.id) return { email: null, reason: 'not a statement from a known supplier' };
  const all = [...(result.check?.issues ?? []), ...(result.flags ?? [])];
  if (result.freezeSupplier || all.some((i) => i.freezeSupplier || OWNER_ONLY.has(i.code) || /bank/.test(String(i.code)))) return { email: null, reason: 'goes to the owner, not the sender' };
  const keyOf = (reference) => `resend|${result.store}|${result.supplier.id}|${flatRef(reference)}`;
  const missing = (result.check?.issues ?? []).filter((i) => i.code === 'statement-missing-invoice' && flatRef(i.reference).length >= 4 && !sent.has(keyOf(i.reference)) && !have(i.reference)).slice(0, 20);
  if (!missing.length) return { email: null, reason: 'nothing to ask for' };
  const to = [...new Set((supplier?.emails ?? []).map((e) => String(e).trim().toLowerCase()).filter(validEmail))].slice(0, 10);
  if (!to.length) return { email: null, reason: 'no email address held for this supplier' };
  const store = STORE_NAMES[result.store] ?? result.store ?? '';
  const body = [`Hi ${supplier.name},`, '', `Your statement${result.statement?.date ? ` dated ${result.statement.date}` : ''} for Stax Burger Co ${store} lists ${missing.length === 1 ? 'an invoice' : 'invoices'} we have not received:`, '',
    ...missing.map((i) => `- ${i.reference}${Number.isInteger(i.cents) ? ` (${formatCents(i.cents)})` : ''}`), '',
    `Could you please send ${missing.length === 1 ? 'a copy' : 'copies'} as PDF to this address so ${missing.length === 1 ? 'it' : 'they'} can be checked and paid.`, '', 'Thanks,', `Stax Burger Co ${store} accounts`].join('\n');
  const keys = missing.map((i) => keyOf(i.reference));
  return { email: { to, subject: `Please resend invoice${missing.length === 1 ? '' : 's'} ${missing.slice(0, 4).map((i) => i.reference).join(', ')} (Stax Burger Co ${store})`, body, key: keys[0], keys }, reason: null };
}

/** Remembers which supplier queries have gone, so none is sent twice. The service swaps in a kept store. */
export function memorySent(initial = []) {
  const set = new Set(initial);
  return { has: (key) => set.has(key), add: (key) => { set.add(key); } };
}

/**
 * Send one supplier query from the store's mailbox, through the write guard.
 * @param {object} input { mailbox, email, store, settings, audit, sent, fetcher }
 * @returns {Promise<{ done: boolean, reason?: string }>}
 */
export async function sendSupplierQuery({ mailbox, email, store = mailbox.store, settings, audit, sent = memorySent(), fetcher = fetch, action = 'email-supplier' }) {
  if (!email?.to?.length || !email.to.every(validEmail) || !email.subject || !email.body) throw new MailboxError('refused', 'The email is not complete.');
  if (sent.has(email.key)) return { done: false, reason: 'already sent' };
  const outcome = await guardedWrite({ settings, audit, store, kind: 'email', action,
    // The whole draft is logged, so in test and shadow modes Zaynn can read exactly what would have gone.
    detail: { from: mailbox.mailbox, to: email.to, subject: email.subject, body: email.body, key: email.key },
    run: async () => {
      const { url, token } = await mailbox.sendAccess();
      const target = new URL(url);
      if (target.host !== 'graph.microsoft.com' || !target.pathname.endsWith('/sendMail')) throw new MailboxError('refused', 'Refused a request outside sending mail.');
      const response = await fetcher(target.href, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: { subject: email.subject, body: { contentType: 'Text', content: email.body }, toRecipients: email.to.map((address) => ({ emailAddress: { address } })) }, saveToSentItems: true }) });
      if (response.status !== 202) throw new MailboxError('send-failed', `Microsoft answered ${response.status}. Check Sent Items before sending again.`);
      return { accepted: true };
    } });
  // A send Microsoft may have accepted is never retried on its own: it is marked as gone and left for a person to check.
  if (outcome.done || outcome.reason === 'failed') for (const k of email.keys ?? [email.key]) sent.add(k);
  return { done: outcome.done, reason: outcome.reason };
}
