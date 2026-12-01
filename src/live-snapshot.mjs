// The dashboard's figures from what Books has really read: the nightly till closes, the invoice run and
// the payroll job. Same shape as buildSnapshot (src/snapshot.mjs) so the dashboard draws either.
// Nothing here is estimated. A part Books cannot yet work out from real, matched figures (weekly profit,
// till to bank, the payment run) is left out and the dashboard says so, rather than showing a guess.

import { nightlySnapshot } from './snapshot.mjs';
import { payrollSnapshot } from './payroll-run.mjs';

const NAMES = { prospect: 'Prospect', grove: 'Golden Grove' };
const day = (v) => String(v ?? '').slice(0, 10);

const ACTION = { 'enter-bill': 'Ready to enter as a bill', 'enter-service-bill': 'Ready to enter as a bill, no order needed', 'query-supplier': 'Query to the supplier', 'apply-credit': 'Credit to apply',
  'reconcile-statement': 'Statement to check', 'ask-owner': 'Held for you', file: 'Filed, nothing to do' };

/**
 * @param {object} o
 * @param {string} o.today             'YYYY-MM-DD' in Adelaide
 * @param {object} o.closes            { [store]: Array of close feeds }, as Kitchen returned them
 * @param {Array} o.invoiceResults     newest first, from the invoice store (no bank details in them)
 * @param {object|null} o.payroll      the payroll job's saved data, or null
 * @param {object} o.settings          { mode, paused }
 */
export function buildLiveSnapshot({ today, closes = {}, invoiceResults = [], payroll = null, settings = { mode: 'test', paused: false }, targets = { food: 32, labour: 28 }, closeTolerance = { cash: 500 } }) {
  const holds = [], stores = {}, activity = [];
  for (const [key, name] of Object.entries(NAMES)) {
    const nightly = nightlySnapshot(key, closes[key] ?? [], today, closeTolerance, holds);
    stores[key] = { name, weeks: [], takings: null, nightly, out: null, invoices: { paid: 0, queued: 0, held: 0 } };
  }

  // One line per invoice: the newest result for a supplier and number wins (an invoice can be read again).
  const seen = new Set();
  for (const r of invoiceResults) {
    const store = NAMES[r.store] ? r.store : null;
    if (!store || !['invoice', 'credit-note', 'statement', 'unreadable', 'bank-notice'].includes(r.kind)) continue;
    const who = r.supplier?.name ?? r.decision?.supplier?.name ?? r.issuer?.name ?? r.message?.from ?? 'Unknown sender';
    const id = `${store}|${who}|${r.invoice?.number ?? r.message?.subject ?? r.at}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const d = r.decision ?? null;
    const cents = Number.isInteger(r.invoice?.totalCents) ? r.invoice.totalCents : Number.isInteger(d?.amountCents) ? d.amountCents : 0;
    const forOwner = d ? d.action === 'ask-owner' : r.forOwner === true || r.kind === 'unreadable';
    const ready = d ? d.ready === true && (d.action === 'enter-bill' || d.action === 'enter-service-bill') : r.bill?.status === 'ready';
    if (r.kind === 'invoice' || r.kind === 'credit-note') stores[store].invoices[ready ? 'queued' : 'held'] += 1;
    if (forOwner) {
      holds.push({ store, who, kind: d?.urgent ? 'Urgent: needs you' : r.kind === 'unreadable' ? 'Could not read the invoice' : 'Needs you', level: d?.urgent ? 'crit' : 'warn', cents,
        detail: String(d?.why ?? r.summary ?? r.bill?.heldFor?.[0] ?? '').slice(0, 300), ref: r.invoice?.number ?? null, area: 'invoices' });
    }
    if (activity.length < 12) activity.push({ store, at: day(r.at), what: `${who}${r.invoice?.number ? ` invoice ${r.invoice.number}` : r.kind === 'statement' ? ' statement' : ''}${d?.why ? `: ${String(d.why).slice(0, 160)}` : ''}`,
      result: d ? ACTION[d.action] ?? d.action : ready ? 'Ready' : 'Held' });
  }

  const pay = payroll ? payrollSnapshot(payroll, { today }) : null;
  for (const h of pay?.holds ?? []) holds.push(h);

  return {
    asOf: today, sample: false, live: true, mode: settings.mode, paused: settings.paused, targets,
    holds: holds.sort((a, b) => (a.level === 'crit' ? 0 : 1) - (b.level === 'crit' ? 0 : 1)),
    stores, both: { weeks: [] }, prices: [], unpriced: [], activity, payroll: pay,
    // What the dashboard cannot show yet, in plain words, so an empty space is never read as "nothing".
    notYet: ['Weekly profit, food cost and labour: shown once sales, bills and wages are all entered and matched for a week.', 'Till to bank: shown once the bank lines are read.', 'This week\'s payment run: shown once bills are being entered.'],
  };
}
