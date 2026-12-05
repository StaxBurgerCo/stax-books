// Passing an invoice on to Dext, the one way bills reach Xero (owner, 2 Dec 2026). An invoice that arrived as a link has no attachment,
// so Dext never saw it: Books sends the PDF it fetched to the store's own Dext email-in address, from the store's accounts mailbox.
// Narrow on purpose: only to an address at Dext's email-in domain, only a PDF Books fetched itself, once per invoice, through the write
// guard. The email carries nothing but the file.

import { createHash } from 'node:crypto';
import { guardedWrite } from './guard.mjs';
import { MailboxError } from './mailbox.mjs';

export const DEXT_DOMAIN = 'dext.cc';
/** A store's Dext email-in address, or null. Nothing else is ever sent to. */
export function dextAddress(value) {
  const v = String(value ?? '').trim().toLowerCase();
  return /^[a-z0-9._+-]{2,80}@dext\.cc$/.test(v) ? v : null;
}
const flat = (v) => String(v ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase();
/** One key per invoice, so the same invoice is never passed on twice (a second copy, a re-read). */
export const dextKey = (result) => `dext|${result.store}|${flat(result.supplier?.name ?? result.decision?.supplier?.name ?? result.issuer?.name)}|${flat(result.invoice?.number)}`;

/**
 * @param {object} o { mailbox, to, file: { name, data (base64) }, result, settings, audit, sent, fetcher }
 * @returns {Promise<{ done: boolean, reason?: string }>}
 */
export async function forwardToDext({ mailbox, to, file, result, settings, audit, sent, fetcher = fetch }) {
  const address = dextAddress(to);
  if (!address) throw new MailboxError('refused', 'That is not a Dext email-in address.');
  if (!file?.data || Buffer.from(file.data, 'base64').subarray(0, 5).toString('latin1') !== '%PDF-') throw new MailboxError('refused', 'Only a PDF is passed on to Dext.');
  if (result?.kind !== 'invoice' || !result.invoice?.number) return { done: false, reason: 'not an invoice' };
  const key = dextKey(result);
  if (sent.has(key)) return { done: false, reason: 'already sent' };
  const name = `${flat(result.supplier?.name ?? result.decision?.supplier?.name ?? result.issuer?.name ?? 'invoice').slice(0, 30) || 'invoice'}-${flat(result.invoice.number).slice(0, 30)}.pdf`;
  const outcome = await guardedWrite({ settings, audit, store: result.store, kind: 'email', action: 'forward-to-dext',
    detail: { from: mailbox.mailbox, to: `…@${DEXT_DOMAIN}`, file: name, number: result.invoice.number, sha256: createHash('sha256').update(file.data).digest('hex').slice(0, 16) },
    run: async () => {
      const { url, token } = await mailbox.sendAccess();
      const target = new URL(url);
      if (target.host !== 'graph.microsoft.com' || !target.pathname.endsWith('/sendMail')) throw new MailboxError('refused', 'Refused a request outside sending mail.');
      const response = await fetcher(target.href, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: { subject: `Invoice ${result.invoice.number}`, body: { contentType: 'Text', content: 'Invoice attached.' }, toRecipients: [{ emailAddress: { address } }],
          attachments: [{ '@odata.type': '#microsoft.graph.fileAttachment', name, contentType: 'application/pdf', contentBytes: file.data }] }, saveToSentItems: true }) });
      if (response.status !== 202) throw new MailboxError('send-failed', `Microsoft answered ${response.status}. Check Sent Items before sending again.`);
      return { accepted: true };
    } });
  // A send Microsoft may have accepted is never retried on its own.
  if (outcome.done || outcome.reason === 'failed') sent.add(key);
  return { done: outcome.done, reason: outcome.reason };
}
