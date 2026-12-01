// The dashboard's figures from what Books has really read: the nightly till closes, the invoice run and
// the payroll job. Same shape as buildSnapshot (src/snapshot.mjs) so the dashboard draws either.
// Nothing here is estimated. A part Books cannot yet work out from real, matched figures (weekly profit,
// till to bank, the payment run) is left out and the dashboard says so, rather than showing a guess.

import { nightlySnapshot } from './snapshot.mjs';
import { payrollSnapshot } from './payroll-run.mjs';
import { approvalKey } from './approvals.mjs';

const NAMES = { prospect: 'Prospect', grove: 'Golden Grove' };
const day = (v) => String(v ?? '').slice(0, 10);

/**
 * The price list built from supplier invoices: the newest invoiced price for each item a supplier has billed.
 * @param {Array} invoiceResults  from the invoice store
 * @returns {Array<{ supplierName, items: Array<{ sku, code, item, unitCents, incGst, number, date }> }>}
 */
export function invoicedPrices(invoiceResults = []) {
  const by = new Map();
  for (const r of invoiceResults) {
    const bill = r?.bill;
    if (r?.kind !== 'invoice' || !bill?.supplierId) continue;
    const name = r.supplier?.name ?? bill.supplierId;
    if (!by.has(bill.supplierId)) by.set(bill.supplierId, { supplierName: name, items: new Map() });
    const items = by.get(bill.supplierId).items;
    for (const l of bill.lines ?? []) {
      if (!l.sku || /^(UNLISTED|EXTRA):/.test(l.sku) || !(l.unitCents > 0)) continue;
      const had = items.get(l.sku);
      if (had && String(had.date ?? '') >= String(bill.date ?? '')) continue;
      items.set(l.sku, { sku: l.sku, code: l.code ?? null, item: l.description ?? l.sku, unitCents: l.unitCents, incGst: bill.pricesIncludeGst === true, number: bill.number ?? null, date: bill.date ?? null });
    }
  }
  return [...by.values()].map((s) => ({ supplierName: s.supplierName, items: [...s.items.values()].sort((a, b) => String(a.item).localeCompare(String(b.item))) }))
    .filter((s) => s.items.length).sort((a, b) => a.supplierName.localeCompare(b.supplierName));
}

const ACTION = { 'enter-bill': 'Ready to enter as a bill', 'enter-service-bill': 'Ready to enter as a bill, no order needed', 'query-supplier': 'Query to the supplier', 'apply-credit': 'Credit to apply',
  'reconcile-statement': 'Statement to check', 'ask-owner': 'Held for you', file: 'Filed, nothing to do' };

/**
 * @param {object} o
 * @param {string} o.today             'YYYY-MM-DD' in Adelaide
 * @param {object} o.closes            { [store]: Array of close feeds }, as Kitchen returned them
 * @param {Array} o.invoiceResults     newest first, from the invoice store (no bank details in them)
 * @param {object|null} o.payroll      the payroll job's saved data, or null
 * @param {object} o.approvals         the owner's decisions on held invoices, from openApprovals().all()
 * @param {object} o.settings          { mode, paused }
 */
export function buildLiveSnapshot({ today, closes = {}, invoiceResults = [], payroll = null, approvals = {}, settings = { mode: 'test', paused: false }, targets = { food: 32, labour: 28 }, closeTolerance = { cash: 500 } }) {
  const holds = [], stores = {}, activity = [], prices = [], decidedList = [];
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
    let forOwner = d ? d.action === 'ask-owner' : r.forOwner === true || r.kind === 'unreadable';
    // Anything about bank details can never be approved from here: it is settled on the Payees page, by phone.
    const aboutBank = d?.urgent === true || r.freezeSupplier === true || [...(r.flags ?? []), ...(r.check?.issues ?? [])].some((f) => /bank/.test(String(f?.code ?? f)));
    const key = approvalKey({ store, who, number: r.invoice?.number });
    const decided = r.kind === 'invoice' && r.invoice?.number && !aboutBank ? approvals[key]?.decision ?? null : null;
    if (decided) { forOwner = false; decidedList.push({ store, who, ref: r.invoice.number, cents, decision: decided, key }); }
    const ready = decided === 'approved' ? true : decided === 'set-aside' ? false : d ? d.ready === true && (d.action === 'enter-bill' || d.action === 'enter-service-bill') : r.bill?.status === 'ready';
    if ((r.kind === 'invoice' || r.kind === 'credit-note') && decided !== 'set-aside') stores[store].invoices[ready ? 'queued' : 'held'] += 1;
    if (forOwner) {
      holds.push({ store, who, kind: d?.urgent ? 'Urgent: needs you' : r.kind === 'unreadable' ? 'Could not read the invoice' : 'Needs you', level: d?.urgent ? 'crit' : 'warn', cents,
        detail: String(d?.why ?? r.summary ?? r.bill?.heldFor?.[0] ?? '').slice(0, 300), ref: r.invoice?.number ?? null, area: 'invoices',
        ...(r.kind === 'invoice' && r.invoice?.number && !aboutBank ? { approveKey: key } : {}) });
    }
    // Price changes are against what the same supplier last invoiced for the item (the price list is built from invoices).
    for (const c of r.priceChanges ?? []) {
      if (!(c.fromCents > 0) || !Number.isInteger(c.toCents) || prices.some((p) => p.supplierName === who && p.sku === c.sku)) continue;
      const qty = r.bill?.lines?.find((l) => l.sku === c.sku)?.qty;
      const again = invoiceResults.filter((x) => x !== r && (x.supplier?.name ?? null) === who && (x.bill?.lines ?? []).some((l) => l.sku === c.sku && l.unitCents === c.toCents)).length;
      prices.push({ sku: c.sku, item: c.name ?? c.sku, supplierName: who, direction: c.direction, percent: c.percent, fromCents: c.fromCents, toCents: c.toCents, lastSeen: day(r.invoice?.date ?? r.at),
        likelyPermanent: again > 0, lastCents: Number.isFinite(qty) ? Math.round((c.toCents - c.fromCents) * qty) : 0 });
    }
    if (activity.length < 12) activity.push({ store, at: day(r.at), what: `${who}${r.invoice?.number ? ` invoice ${r.invoice.number}` : r.kind === 'statement' ? ' statement' : ''}${d?.why ? `: ${String(d.why).slice(0, 160)}` : ''}`,
      result: decided === 'approved' ? 'Approved by you' : decided === 'set-aside' ? 'Set aside by you' : d ? ACTION[d.action] ?? d.action : ready ? 'Ready' : 'Held' });
  }

  const pay = payroll ? payrollSnapshot(payroll, { today }) : null;
  for (const h of pay?.holds ?? []) holds.push(h);

  return {
    asOf: today, sample: false, live: true, mode: settings.mode, paused: settings.paused, targets,
    holds: holds.sort((a, b) => (a.level === 'crit' ? 0 : 1) - (b.level === 'crit' ? 0 : 1)),
    stores, decided: decidedList, both: { weeks: [] }, prices: prices.sort((a, b) => Math.abs(b.percent) - Math.abs(a.percent)).slice(0, 40), unpriced: [], activity, payroll: pay,
    // What the dashboard cannot show yet, in plain words, so an empty space is never read as "nothing".
    notYet: ['Weekly profit, food cost and labour: shown once sales, bills and wages are all entered and matched for a week.', 'Till to bank: shown once the bank lines are read.', 'This week\'s payment run: shown once bills are being entered.'],
  };
}
