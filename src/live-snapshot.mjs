// The dashboard's figures from what Books has really read: the nightly till closes, the invoice run and
// the payroll job. Same shape as buildSnapshot (src/snapshot.mjs) so the dashboard draws either.
// Nothing here is estimated. A part Books cannot yet work out from real, matched figures (weekly profit,
// till to bank, the payment run) is left out and the dashboard says so, rather than showing a guess.

import { runningCogs, supplierKey } from './running-cogs.mjs';
import { noAttachment } from './mailbox-invoices.mjs';
import { nightlySnapshot } from './snapshot.mjs';
import { nightlyReport, datesBetween } from './nightly-close.mjs';
import { payrollSnapshot } from './payroll-run.mjs';
import { approvalKey } from './approvals.mjs';
import { tillToBank } from './till-to-bank.mjs';
import { settleFromHistory, historyNote, waitsOnPayee } from './xero-history.mjs';
import { pileOf } from './week-costs.mjs';
import { formatCents } from './money.mjs';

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

// The reason on the line itself: the first sentence, kept short.
// A hold is named in a few words (owner, 4 Dec 2026: a line should explain itself); the full sentence stays in the detail that opens.
const KINDS = [[/bank details?/i, 'Bank details to confirm'], [/no workforce order|no order matches/i, 'No order matches'], [/no account rule|no account in/i, 'No account for a line'],
  [/copy of invoice|second copy/i, 'Looks like a copy'], [/could not (be )?read|cannot read/i, 'Could not read it'], [/not on the order/i, 'Item not on the order'],
  [/does not add up|is not \d+ cents/i, 'Sums do not add up'], [/new sending address|new sender/i, 'New sending address'], [/supplier (is )?not (known|confirmed)|unknown supplier/i, 'Supplier not confirmed'], [/over the cap/i, 'Over the cap'], [/more than any of their/i, 'Bigger than their usual bill'], [/but the invoice says/i, 'Total differs from Xero']];
const short = (why) => {
  const first = String(why).split(/(?<=[.!?])\s/)[0] ?? '';
  const named = KINDS.find(([re]) => re.test(first))?.[1];
  return named ?? (first.length > 60 ? `${first.slice(0, 57)}…` : first);
};

const ACTION = { 'enter-bill': 'Ready to enter as a bill', 'enter-service-bill': 'Ready to enter as a bill, no order needed', 'query-supplier': 'Query to the supplier', 'apply-credit': 'Credit to apply',
  'reconcile-statement': 'Statement to check', 'ask-owner': 'Held for you', file: 'Filed, nothing to do' };

/**
 * Each posted pay week for one store: what the till took on those days and what the pay run cost.
 * Only read figures: sales are the till's own totals from the nightly closes, wages and super are the posted
 * pay run's. A week is final only when every night was closed and its pay run is posted. Restaurant sales all
 * carry GST, so sales before GST are ten elevenths of the till total.
 * @returns {Array<{ weekStart, weekEnd, payDay, days, nightsClosed, salesIncCents, salesCents, wagesCents, superCents, labourCents, labourPct, final }>} oldest first
 */
export function payWeeks({ feeds = [], payrollState = null, today, toleranceCents = {}, limit = 8, costs = null, costsFrom = null, profit = null, bankOut = null, payees = null, regular = null, cosHeavy = null, fixedShare = null }) {
  const regularSet = Array.isArray(regular) ? new Set(regular) : null, heavySet = new Set(cosHeavy ?? []);
  // Two posted pay runs can cover the same dates (a second, unscheduled run for the week). They are one week: their wages add up.
  const byPeriod = new Map();
  for (const r of Object.values(payrollState?.runs ?? {}).filter((x) => x.status === 'POSTED' && x.totals && x.periodStart && x.periodEnd && x.periodEnd < today)) {
    const k = `${r.periodStart}|${r.periodEnd}`, had = byPeriod.get(k);
    const add = (f) => (Number.isInteger(had.totals[f]) && Number.isInteger(r.totals[f] ?? (f === 'superCents' ? r.superCents : undefined)) ? had.totals[f] + (r.totals[f] ?? r.superCents) : had.totals[f] ?? r.totals[f]);
    const part = { payDay: r.paymentDate, grossCents: r.totals.grossCents ?? 0, superCents: r.totals.superCents ?? r.superCents ?? 0 };
    byPeriod.set(k, !had ? { ...r, parts: [part], totals: { ...r.totals, superCents: r.totals.superCents ?? r.superCents ?? 0 } } : { ...had, parts: [...had.parts, part].sort((a, b) => a.payDay.localeCompare(b.payDay)), paymentDate: had.paymentDate > r.paymentDate ? had.paymentDate : r.paymentDate, totals: { ...had.totals, grossCents: add('grossCents'), superCents: add('superCents'), taxCents: add('taxCents'), netCents: add('netCents') } });
  }
  const posted = [...byPeriod.values()].sort((a, b) => a.periodStart.localeCompare(b.periodStart)).slice(-limit);
  const weeks = posted.map((r) => {
    const dates = datesBetween(r.periodStart, r.periodEnd);
    const nights = feeds.length ? nightlyReport({ feeds, dates, today, toleranceCents }).nights : [];
    const closed = nights.filter((n) => !['not-closed', 'not-read'].includes(n.status));
    const salesIncCents = closed.reduce((t, n) => t + n.lines.reduce((s, l) => s + (l.tillCents ?? 0), 0), 0);
    // A week is shown once it has ended and at most one night was not closed at the till. That night's sales are missing, and the week says so.
    const nightsMissing = dates.length - closed.length, final = dates.length > 0 && nightsMissing <= 1;
    const salesCents = Math.round((salesIncCents * 10) / 11);
    const wagesCents = r.totals.grossCents ?? 0, superCents = r.totals.superCents ?? r.superCents ?? 0, labourCents = wagesCents + superCents;
    // The week's costs as Xero holds them today: only when the read reaches back to the start of the week.
    const read = Array.isArray(costs) && costsFrom && costsFrom <= r.periodStart;
    const cost = (group) => (read ? costs.filter((c) => c.group === group && c.date >= r.periodStart && c.date <= r.periodEnd).reduce((t, c) => t + c.netCents, 0) : null);
    const cosCents = cost('cos'), otherCents = cost('other');
    // True profit: what the week should leave in the bank once every bill, wage, tax and loan repayment has gone out.
    // GST collected and GST on costs cancel out of it, so it is the result before GST less the payments that are not costs.
    const out = (group) => (read && Array.isArray(bankOut) ? bankOut.filter((c) => c.group === group && c.date >= r.periodStart && c.date <= r.periodEnd).reduce((t, c) => t + c.netCents, 0) : null);
    const bankOutCents = out('bank'), gstOnCostsCents = out('gst');
    const gstCents = gstOnCostsCents === null ? null : salesIncCents - salesCents - gstOnCostsCents, withheldCents = Number.isInteger(r.totals.taxCents) ? r.totals.taxCents : null;
    // Xero's own profit and loss for exactly these dates, when it was read and its parts add up to Xero's net profit line.
    const x = (profit?.weeks ?? []).find((w) => w.from === r.periodStart && w.to === r.periodEnd && w.proven) ?? null;
    return { weekStart: r.periodStart, weekEnd: r.periodEnd, payDay: r.paymentDate, runs: r.parts,
      sameWeek: payrollState?.sameWeek?.[`${r.periodStart}|${r.periodEnd}`] ? (({ sig, ...x }) => x)(payrollState.sameWeek[`${r.periodStart}|${r.periodEnd}`]) : null, nightsMissing, daySales: closed.map((n) => ({ date: n.date, ...(n.status === 'with-next' ? { withNext: true } : {}), salesCents: Math.round((n.lines.reduce((s, l) => s + (l.tillCents ?? 0), 0) * 10) / 11) })), worked: payrollState?.worked?.[r.periodStart] ?? null, days: dates.length, nightsClosed: closed.length, salesIncCents, salesCents, wagesCents, superCents, labourCents,
      labourPct: final && salesCents > 0 ? Math.round((labourCents / salesCents) * 1000) / 10 : null, final,
      cosCents, otherCents, cosPct: final && read && salesCents > 0 ? Math.round((cosCents / salesCents) * 1000) / 10 : null, resultCents: final && read ? salesCents - cosCents - otherCents - labourCents : null,
      bankOutCents, trueCents: final && read && bankOutCents !== null ? salesCents - cosCents - otherCents - labourCents - bankOutCents : null,
      taxAside: final && gstCents !== null && withheldCents !== null ? { gstCents, withheldCents, superCents, totalCents: gstCents + withheldCents + superCents } : null,
      // The owner's own four piles after sales: wages, cost of goods, fixed costs (whoever is paid regularly, and loans), extras (the rest).
      piles: final && read && bankOutCents !== null && regularSet && Array.isArray(payees) ? (() => {
        const sum = { cos: 0, fixed: 0, extras: 0 }, who = { cos: new Map(), fixed: new Map(), extras: new Map() };
        for (const p of payees) { if (p.date < r.periodStart || p.date > r.periodEnd) continue; const pile = pileOf(p.group, p.who, regularSet, { fixedKind: p.fixedKind, cosHeavy: heavySet }); sum[pile] += p.netCents; who[pile].set(p.who, (who[pile].get(p.who) ?? 0) + p.netCents); }
        const list = (m) => [...m].map(([w, cents]) => ({ who: w, cents })).sort((a, b) => b.cents - a.cents).slice(0, 40);
        // Lines with no payee row (rounding, credits that net to nothing) stay with the pile Xero's totals put them in.
        const rest = cosCents + otherCents + bankOutCents - sum.cos - sum.fixed - sum.extras;
        return { cosCents: sum.cos, fixedCents: sum.fixed, extrasCents: sum.extras + rest, top: { cos: list(who.cos), fixed: list(who.fixed), extras: list(who.extras) } };
      })() : null,
      // Who the week's money went to, biggest first, so a total can be opened up.
      top: read && Array.isArray(payees) ? Object.fromEntries(['cos', 'other', 'bank'].map((g) => { const m = new Map(); for (const p of payees) if (p.group === g && p.date >= r.periodStart && p.date <= r.periodEnd) m.set(p.who, (m.get(p.who) ?? 0) + p.netCents); return [g, [...m].map(([who, cents]) => ({ who, cents })).sort((a, b) => b.cents - a.cents).slice(0, 40)]; })) : null,
      xero: x ? { incomeCents: x.incomeCents, costOfSalesCents: x.costOfSalesCents, expensesCents: x.expensesCents, netCents: x.netCents, feesCents: x.feesCents } : null };
  });
  // Fixed costs are paid monthly or quarterly, so the week a bill is dated in would carry all of it. Each week takes an even share instead:
  // the average of what was actually paid to regular payees over the final weeks read (four or more). What was paid in the week is kept beside it.
  const full = weeks.filter((w) => w.piles);
  if (Array.isArray(fixedShare) && fixedShare.length) {
    // From a year of bills: each fixed cost's own weekly share. Locked: it only moves when a bill does.
    const even = fixedShare.reduce((t, x) => t + x.cents, 0);
    for (const w of full) { w.piles.fixedPaidCents = w.piles.fixedCents; w.piles.fixedCents = even; w.piles.fixedWeeks = null; w.piles.fixedShare = fixedShare; if (w.trueCents !== null) w.trueCents += w.piles.fixedPaidCents - even; }
  } else if (full.length >= 4) {
    const even = Math.round(full.reduce((t, w) => t + w.piles.fixedCents, 0) / full.length);
    // Every bill counted as fixed, with its own weekly share, so the list can be checked.
    const by = new Map();
    for (const w of full) for (const x of w.piles.top.fixed) by.set(x.who, (by.get(x.who) ?? 0) + x.cents);
    const share = [...by].map(([who, cents]) => ({ who, cents: Math.round(cents / full.length) })).filter((x) => x.cents !== 0).sort((a, b) => b.cents - a.cents);
    for (const w of full) { w.piles.fixedPaidCents = w.piles.fixedCents; w.piles.fixedCents = even; w.piles.fixedWeeks = full.length; w.piles.fixedShare = share; if (w.trueCents !== null) w.trueCents += w.piles.fixedPaidCents - even; }
  }
  // Company income tax, set aside each week so True profit is the full picture (owner, 4 Dec 2026). Each store is its own company, taxed at the
  // base rate for a small company (25%) on what it made before money that is not a cost (loan and owner money out of the bank). A losing week
  // sets nothing aside. It is a provision, not the tax return: the accountant's figure for the year replaces it.
  for (const w of weeks) {
    if (w.trueCents === null || w.trueCents === undefined) continue;
    const baseCents = w.trueCents + (w.bankOutCents ?? 0), cents = Math.max(0, Math.round((baseCents * COMPANY_TAX_BP) / 10000));
    w.incomeTax = { rateBp: COMPANY_TAX_BP, baseCents, cents };
    w.afterTaxCents = w.trueCents - cents;
  }
  return weeks;
}

/**
 * The week in progress, Monday to Sunday, one row a day: sales before GST for each night already closed at the till, and beside it
 * what Workforce planned for the day (its sales forecast before GST and what the rostered shifts cost, wages and super).
 * Purchases are added by the caller from the invoices read. A day not yet closed carries the plan only. Null when there is nothing to show.
 * @param {object} o  { feeds, today, toleranceCents, site, plan: { week, days: [{ site, date, forecastIncCents, wagesCents, superCents }] } | null }
 */
export function openWeek({ feeds = [], today, toleranceCents = {}, site = null, plan = null }) {
  const t = Date.parse(`${today}T00:00:00Z`), back = (new Date(t).getUTCDay() + 6) % 7, iso = (ms) => new Date(ms).toISOString().slice(0, 10);
  const weekStart = iso(t - back * 86400000), weekEnd = iso(t + (6 - back) * 86400000);
  const nights = feeds.length && back > 0 ? nightlyReport({ feeds, dates: datesBetween(weekStart, iso(t - 86400000)), today, toleranceCents }).nights : [];
  const closed = nights.filter((n) => !['not-closed', 'not-read', 'with-next'].includes(n.status));
  const planned = plan?.week === weekStart ? (plan.days ?? []).filter((d) => d.site === site) : [];
  if (!closed.length && !planned.length) return null;
  const sales = new Map(closed.map((n) => [n.date, Math.round((n.lines.reduce((x, l) => x + (l.tillCents ?? 0), 0) * 10) / 11)]));
  const days = datesBetween(weekStart, weekEnd).map((date) => {
    const p = planned.find((d) => d.date === date);
    // A finished day costs what was clocked (owner, 5 Dec 2026: a shift that runs long must show its extra cost); a day still to come costs its roster.
    const rostered = Number.isInteger(p?.wagesCents) ? p.wagesCents + (p.superCents ?? 0) : null, worked = Number.isInteger(p?.workedWagesCents) ? p.workedWagesCents + (p.workedSuperCents ?? 0) : null;
    return { date, closed: sales.has(date), salesCents: sales.get(date) ?? null, forecastCents: Number.isInteger(p?.forecastIncCents) ? Math.round((p.forecastIncCents * 10) / 11) : null,
      wagesCents: worked ?? rostered, wagesBasis: worked !== null ? 'worked' : rostered !== null ? 'rostered' : null, rosteredWagesCents: rostered,
      workedMinutes: worked !== null ? p.workedMinutes ?? null : null, notClocked: worked !== null ? p.notClocked ?? 0 : 0, asRostered: worked !== null ? p.asRostered ?? 0 : 0, rosteredMinutes: Number.isInteger(p?.minutes) && p.minutes > 0 ? p.minutes : null, purchasesCents: null };
  });
  return { weekStart, weekEnd, planAt: planned.length ? plan.at ?? null : null, days, daySales: closed.map((n) => ({ date: n.date, salesCents: sales.get(n.date) })) };
}

export const SUPER_PAID_TO = '2026-12-04';
export const COMPANY_TAX_BP = 2500;

/** Lines that say the same thing about the same supplier become one line with a count and the total. */
function merged(holds) {
  const out = new Map();
  for (const h of holds) {
    const k = `${h.store}|${h.who}|${h.kind}|${h.area}`;
    const had = out.get(k);
    // An invoice the owner can approve keeps its own line and its own buttons.
    if (h.approveKey || h.area !== 'invoices') { out.set(`${k}|${out.size}`, { ...h, count: 1 }); continue; }
    if (!had) { out.set(k, { ...h, count: 1 }); continue; }
    had.count += 1; had.cents = (had.cents ?? 0) + (h.cents ?? 0);
    had.detail = `${had.count} ${h.paper === 'statement' ? 'statements' : 'invoices'}${[had.ref, h.ref].every(Boolean) ? ` (${[...new Set([...(had.refs ?? [had.ref]), h.ref])].slice(0, 6).join(', ')})` : ''}. ${String(h.detail ?? '')}`.slice(0, 500);
    had.refs = [...new Set([...(had.refs ?? [had.ref]), h.ref].filter(Boolean))];
    delete had.approveKey; had.ref = null;
  }
  return [...out.values()].map((h) => (h.count > 1 ? { ...h, who: `${h.who} · ${h.count} ${h.paper === 'statement' ? 'statements' : 'invoices'}` } : h));
}

/**
 * @param {object} o
 * @param {string} o.today             'YYYY-MM-DD' in Adelaide
 * @param {object} o.closes            { [store]: Array of close feeds }, as Kitchen returned them
 * @param {Array} o.invoiceResults     newest first, from the invoice store (no bank details in them)
 * @param {object|null} o.payroll      the payroll job's saved data, or null
 * @param {object} o.approvals         the owner's decisions on held invoices, from openApprovals().all()
 * @param {object} o.settings          { mode, paused }
 */
/**
 * An invoice read before a rule was mended keeps the old answer in its saved result. This gives it today's answer for the two
 * questions that were never real: a line billed by weight (one of something at a price per kilo) and a "copy" of an invoice.
 * A second copy of the same number is filed; a different number is not a copy at all. Nothing else about the result changes.
 */
export function rejudge(r) {
  const d = r?.decision;
  // An email with nothing attached, read before Books told these apart: named now from its subject (an invoice behind a link, a reminder, a notice).
  if (r?.kind === 'ignored' && !r.file && r.linked == null && r.reminder == null && r.noise == null && r.summary === 'No invoice attached.') { const more = noAttachment(r.message?.subject); return more.linked || more.reminder || more.noise ? { ...r, ...more, issuer: more.issuer ?? r.issuer } : r; }
  if (r?.kind === 'invoice' && d?.ready === false && /payee list/.test(d.waitingOn ?? '') && /coca.?cola|\bccep\b|\bcca\b/i.test(`${r.supplier?.name ?? ''} ${r.issuer?.name ?? ''} ${d.supplier?.name ?? ''}`)) { const { waitingOn, ...rest } = d; return { ...r, decision: { ...rest, ready: true, why: `${d.why ?? ''} Paid by direct debit, so no payee is needed.`.trim() } }; }
  // An attachment left unread because the subject says it is no invoice (an order confirmation, a delivery notice) is a notice too.
  if (r?.kind === 'not-an-invoice' && r.notRead && !r.file && r.noise == null && !r.forOwner) return { ...r, noise: true };
  if (r?.kind !== 'invoice' || d?.action !== 'query-supplier') return r;
  const lines = r.invoice?.lines ?? [], number = String(r.invoice?.number ?? '').replace(/\s+/g, '').toLowerCase();
  const weighed = (i) => { const l = lines.find((x) => x.sku === i.sku && x.qty === 1 && x.unitCents > 0) ?? lines.find((x) => x.qty === 1 && x.unitCents > 0 && String(i.message ?? '').includes(` at ${x.unitCents} cents is not ${x.lineCents} cents`)); return Boolean(l && l.lineCents >= l.unitCents * 2 && l.lineCents <= l.unitCents * 400); };
  let copy = false, byWeight = false;
  const real = (r.check?.issues ?? []).filter((i) => {
    if (i.to !== 'supplier') return false;
    if (i.code === 'line-sum' && weighed(i)) { byWeight = true; return false; }
    if (i.code === 'duplicate') { if (String(/copy of invoice (\S+?),/.exec(i.message ?? '')?.[1] ?? '').toLowerCase() === number) copy = true; return false; }
    return true;
  });
  if (real.length) return r;
  // A copy is filed. A correct invoice is still a bill: ready, like any other.
  return { ...r, decision: copy ? { ...d, action: 'file', ready: true, amountCents: 0, reasons: [], why: 'A second copy of an invoice Books already holds.' }
    : { ...d, action: 'enter-bill', ready: true, amountCents: r.invoice?.totalCents ?? d.amountCents ?? 0, reasons: [], why: byWeight ? 'Billed by weight and the sums are right. Nothing to ask the supplier.' : 'Its own invoice number, so not a copy of another invoice. Nothing to ask the supplier.' } };
}

const OTHER_STAX = /\bstax\b/i;
/**
 * Money one store pays the other for costs is a reimbursement: a cost of the store that pays (in the pile its Xero coding puts it in),
 * and the same amount off the costs of the store that was paid back, on the same day, unless that store's own books already take it off.
 * @returns {{ [store]: { payees, costs } }}
 */
export function withReimbursements(deposits, names = NAMES) {
  const out = {};
  for (const key of Object.keys(names)) {
    const payees = deposits[key]?.payees ?? null, costs = deposits[key]?.costs ?? null;
    out[key] = { payees, costs };
    if (!Array.isArray(payees) || !Array.isArray(costs)) continue;
    if (payees.some((p) => p.group !== 'bank' && p.netCents < 0 && OTHER_STAX.test(p.who ?? ''))) continue;
    const back = [];
    for (const other of Object.keys(names)) {
      if (other === key) continue;
      for (const p of deposits[other]?.payees ?? []) if (p.group !== 'bank' && p.netCents > 0 && OTHER_STAX.test(p.who ?? '')) back.push({ date: p.date, group: p.group, who: `Paid back by ${names[other]}`, netCents: -p.netCents });
    }
    if (back.length) out[key] = { payees: [...payees, ...back], costs: [...costs, ...back.map(({ date, group, netCents }) => ({ date, group, netCents }))] };
  }
  return out;
}

export function buildLiveSnapshot({ today, closes = {}, invoiceResults = [], payroll = null, deposits = {}, orders = [], ordersAt = null, purchasesBp = { prospect: 3500, grove: 3500 }, approvals = {}, settings = { mode: 'test', paused: false }, targets = { food: 32, labour: 28 }, closeTolerance = { cash: 5000 } }) {
  const holds = [], stores = {}, activity = [], prices = [], decidedList = [], bought = {}, cosKeys = {};
  const paidBack = withReimbursements(deposits);
  for (const [key, name] of Object.entries(NAMES)) {
    const nightly = nightlySnapshot(key, closes[key] ?? [], today, closeTolerance, holds);
    stores[key] = { name, weeks: [], openWeek: openWeek({ feeds: closes[key] ?? [], today, toleranceCents: closeTolerance, site: key, plan: payroll?.plan ?? null }), payWeeks: payWeeks({ feeds: closes[key] ?? [], payrollState: payroll?.stores?.[key] ?? null, today, toleranceCents: closeTolerance, costs: paidBack[key].costs, costsFrom: deposits[key]?.from ?? null, profit: deposits[key]?.profit ?? null, bankOut: deposits[key]?.bankOut ?? null, payees: paidBack[key].payees, regular: deposits[key]?.regular, cosHeavy: deposits[key]?.cosHeavy ?? null, fixedShare: (deposits[key]?.fixedShare ?? null)?.filter((x) => !OTHER_STAX.test(x.who ?? '')) ?? null }),
      xeroMonth: deposits[key]?.profit?.month?.proven ? (({ from, to, incomeCents, costOfSalesCents, expensesCents, netCents, feesCents }) => ({ from, to, incomeCents, costOfSalesCents, expensesCents, netCents, feesCents }))(deposits[key].profit.month) : null,
      unreconciled: deposits[key]?.unreconciled ?? null, xeroReadAt: deposits[key]?.at ?? null, takings: null, nightly, out: null, invoices: { paid: 0, queued: 0, held: 0 },
      // Card takings against the sales deposits Xero holds: only when both have been read.
      cardBank: deposits[key]?.deposits && (closes[key] ?? []).length ? { ...tillToBank({ feeds: closes[key], deposits: deposits[key].deposits, today }), readAt: deposits[key].at } : null };
  }

  // Till counts: one line per store for each kind of fault, however many nights it covers, with the nights named inside.
  const closeBy = new Map();
  for (const h of holds.splice(0).filter((x) => x.area === 'close' || (holds.push(x), false))) {
    // A float not entered at close is a fact for the Cash page (the count cannot be compared), not something to ask the owner each night.
    if (/^Cash float unknown/.test(h.kind)) continue;
    const k = `${h.store}|${/short|over/.test(h.kind) ? 'variance' : h.kind}`;
    closeBy.set(k, [...(closeBy.get(k) ?? []), h]);
  }
  for (const list of closeBy.values()) {
    if (list.length === 1) { holds.push(list[0]); continue; }
    const nights = list.map((h) => h.who.replace(/^Till count, /, ''));
    const variance = /short|over/.test(list[0].kind);
    holds.push({ ...list[0], who: `Till count · ${list.length} nights`, kind: variance ? 'Cash did not match the till at close' : list[0].kind, ref: null,
      detail: `${variance ? list.map((h) => `${h.who.replace(/^Till count, /, '')}: ${h.kind}`).join('. ') : nights.join(', ')}. ${variance ? 'The Cash page has every night.' : String(list[0].detail ?? 'The Cash page has every night.')}`.slice(0, 600) });
  }

  // One line per invoice: the newest result for a supplier and number wins (an invoice can be read again).
  const seen = new Set();
  // Every invoice number Books holds, so an invoice a statement once called missing drops off the list the moment it arrives.
  const flat = (v) => String(v ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase();
  const heldNumbers = new Set(invoiceResults.filter((x) => x.kind === 'invoice' && x.invoice?.number).map((x) => `${x.store}|${flat(x.invoice.number)}`));
  const askedFor = new Set();
  for (const saved of invoiceResults) {
    const r = rejudge(saved);
    const store = NAMES[r.store] ? r.store : null;
    if (!store || !['invoice', 'credit-note', 'statement', 'unreadable', 'bank-notice'].includes(r.kind)) continue;
    const who = r.supplier?.name ?? r.decision?.supplier?.name ?? r.issuer?.name ?? r.message?.from ?? 'Unknown sender';
    // A statement has no number: its date and what it says is owing tell two statements apart (the same key the Invoices page uses).
    const id = r.kind === 'statement' ? `${store}|${who}|statement|${String(r.invoice?.date ?? r.statement?.date ?? '').slice(0, 10)}|${r.invoice?.totalCents ?? r.statement?.owingCents ?? r.decision?.amountCents ?? ''}` : `${store}|${who}|${r.invoice?.number ?? r.message?.subject ?? r.at}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const d = r.decision ?? null;
    const cents = Number.isInteger(r.invoice?.totalCents) ? r.invoice.totalCents : Number.isInteger(d?.amountCents) ? d.amountCents : 0;
    // Goods invoiced on a day of the week in progress, before GST, for the rolling count (a service bill such as rent is not a purchase).
    // Goods only: a supplier Stax orders from in Workforce, or one whose bills Xero holds as food, drinks and packaging (meat and chicken are
    // ordered by phone and entered with no Workforce order, so "no order needed" does not make a bill a service). Never a filed second copy.
    const goods = d?.action !== 'file' && ((Boolean(r.supplier?.id) && !String(r.supplier.id).startsWith('abn:')) || (cosKeys[store] ??= new Set((paidBack[store]?.payees ?? []).filter((x) => x.group === 'cos').map((x) => supplierKey(x.who)))).has(supplierKey(who)));
    const openDay = (r.kind === 'invoice' || r.kind === 'credit-note') && goods && Number.isInteger(r.invoice?.totalCents) ? stores[store].openWeek?.days.find((x) => x.date === String(r.invoice.date ?? '').slice(0, 10)) : null;
    if (openDay) { const ex = (r.kind === 'credit-note' ? -1 : 1) * (r.invoice.totalCents - (Number.isInteger(r.invoice.gstCents) ? r.invoice.gstCents : 0)); openDay.purchasesCents = (openDay.purchasesCents ?? 0) + ex; (bought[store] ??= []).push({ supplier: who, date: openDay.date, cents: ex }); }
    let forOwner = d ? d.action === 'ask-owner' : r.forOwner === true || r.kind === 'unreadable';
    // Anything about bank details can never be approved from here: it is settled on the Payees page, by phone.
    const aboutBank = d?.urgent === true || r.freezeSupplier === true || [...(r.flags ?? []), ...(r.check?.issues ?? [])].some((f) => /bank/.test(String(f?.code ?? f)));
    const key = approvalKey({ store, who, number: r.invoice?.number });
    const decided = r.kind === 'invoice' && r.invoice?.number && !aboutBank ? approvals[key]?.decision ?? null : null;
    if (decided) { forOwner = false; decidedList.push({ store, who, ref: r.invoice.number, cents, decision: decided, key }); }
    // Books answers its own question where the store's Xero file already does: the bill is in Xero, or it is an ordinary
    // bill from a supplier with a year of history. Never for anything about bank details.
    // A bill Xero already holds is settled whatever Books would have asked about it, the same as on the Invoices page.
    const settled = (forOwner || r.kind === 'invoice') && !aboutBank ? settleFromHistory(r, deposits[store]?.history ?? null) : null;
    const answered = settled && (settled.state === 'in-xero' || ((forOwner || waitsOnPayee(d)) && ['regular', 'statement-agrees'].includes(settled.state)));
    // A finished week's cost of goods is what Xero holds. Goods Books has read for that week that Xero does not hold yet are named on the
    // week, so a figure that is still short says so. Nothing is added to the figure itself.
    if ((r.kind === 'invoice' || r.kind === 'credit-note') && goods && Number.isInteger(r.invoice?.totalCents) && deposits[store]?.history && !openDay) {
      const date = String(r.invoice.date ?? '').slice(0, 10), week = (stores[store].payWeeks ?? []).find((w) => date >= w.weekStart && date <= w.weekEnd);
      const inXero = week ? settleFromHistory(r, deposits[store].history) : null;
      if (week && !(inXero && /^in-xero/.test(inXero.state))) {
        const ex = (r.kind === 'credit-note' ? -1 : 1) * (r.invoice.totalCents - (Number.isInteger(r.invoice.gstCents) ? r.invoice.gstCents : 0));
        week.notInXero ??= { count: 0, cents: 0, list: [] };
        week.notInXero.count += 1; week.notInXero.cents += ex;
        if (week.notInXero.list.length < 12) week.notInXero.list.push({ who, ref: r.invoice.number ?? null, date, cents: ex });
      }
    }
    if (answered) forOwner = false;
    const ready = decided === 'approved' ? true : decided === 'set-aside' ? false : answered ? true : d ? d.ready === true && (d.action === 'enter-bill' || d.action === 'enter-service-bill') : r.bill?.status === 'ready';
    // A filed paper (a second copy, a shop receipt already paid at the counter) is neither waiting to be entered nor held.
    if ((r.kind === 'invoice' || r.kind === 'credit-note') && decided !== 'set-aside' && !(d?.action === 'file' && !decided && !answered)) stores[store].invoices[ready ? 'queued' : 'held'] += 1;
    if (forOwner) {
      // A question history could not settle still carries what Xero holds about the supplier, so the line explains itself.
      const fact = settled || aboutBank ? null : historyNote(r, deposits[store]?.history ?? null);
      const why = String(settled?.why ?? [d?.why ?? r.summary ?? r.bill?.heldFor?.[0] ?? '', fact].filter(Boolean).join(' ')).replace(/\s+/g, ' ').trim();
      holds.push({ store, who, kind: short(why) || (r.kind === 'unreadable' ? 'Could not read the invoice' : r.kind === 'statement' ? 'Statement to check' : 'Held'), level: d?.urgent ? 'crit' : 'warn', cents,
        detail: why.slice(0, 400), ref: r.invoice?.number ?? null, area: 'invoices', paper: r.kind,
        ...(r.kind === 'invoice' && r.invoice?.number && !aboutBank ? { approveKey: key } : {}) });
    }
    // A statement names invoices that never reached the accounts mailbox: goods delivered that the books do not hold. That is the owner's to
    // chase (Books sends a supplier nothing without his word), so it sits in Needs you with the numbers and amounts until the copies arrive.
    if (r.kind === 'statement' && !answered && r.supplier && Array.isArray(r.reconcile?.missing)) {
      const missing = r.reconcile.missing.filter((m) => m?.reference && !heldNumbers.has(`${store}|${flat(m.reference)}`) && !askedFor.has(`${store}|${flat(m.reference)}`));
      if (missing.length) {
        for (const m of missing) askedFor.add(`${store}|${flat(m.reference)}`);
        const list = missing.slice(0, 8).map((m) => `${m.reference}${m.date ? ` (${day(m.date)})` : ''}${Number.isInteger(m.amountCents) ? ` ${formatCents(m.amountCents)}` : ''}`).join(', ');
        holds.push({ store, who, kind: missing.length === 1 ? 'Invoice never received' : `${missing.length} invoices never received`, level: 'warn', cents: missing.reduce((t, m) => t + (Number.isInteger(m.amountCents) ? m.amountCents : 0), 0),
          detail: `Their statement lists ${list}${missing.length > 8 ? ` and ${missing.length - 8} more` : ''}, and no copy has reached the accounts mailbox. To ask: "Please resend invoice${missing.length === 1 ? '' : 's'} ${missing.slice(0, 8).map((m) => m.reference).join(', ')} to the ${NAMES[store]} accounts address."`.slice(0, 500),
          ref: null, area: 'invoices', paper: 'missing-invoice', missing: missing.map((m) => ({ reference: m.reference, date: m.date ?? null, amountCents: m.amountCents ?? null })) });
      }
    }
    // Price changes are against what the same supplier last invoiced for the item (the price list is built from invoices).
    for (const c of r.priceChanges ?? []) {
      // Three times the price or a third of it is a pack size read differently (each against a carton), not a price change.
      if (c.toCents >= c.fromCents * 3 || c.toCents * 3 <= c.fromCents) continue;
      if (!(c.fromCents > 0) || !Number.isInteger(c.toCents) || prices.some((p) => p.supplierName === who && p.sku === c.sku)) continue;
      const qty = r.bill?.lines?.find((l) => l.sku === c.sku)?.qty;
      const again = invoiceResults.filter((x) => x !== saved && (x.supplier?.name ?? null) === who && (x.bill?.lines ?? []).some((l) => l.sku === c.sku && l.unitCents === c.toCents)).length;
      prices.push({ sku: c.sku, item: c.name ?? c.sku, supplierName: who, direction: c.direction, percent: c.percent, fromCents: c.fromCents, toCents: c.toCents, lastSeen: day(r.invoice?.date ?? r.at),
        likelyPermanent: again > 0, lastCents: Number.isFinite(qty) ? Math.round((c.toCents - c.fromCents) * qty) : 0 });
    }
    if (activity.length < 12) activity.push({ store, at: day(r.at), what: `${who}${r.invoice?.number ? ` invoice ${r.invoice.number}` : r.kind === 'statement' ? ' statement' : ''}${d?.why ? `: ${String(d.why).replace(new RegExp(`^${who.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( invoice \\S+| statement)?:\\s*`), '').slice(0, 160)}` : ''}`,
      result: decided === 'approved' ? 'Approved by you' : decided === 'set-aside' ? 'Set aside by you' : answered ? settled.why : d ? ACTION[d.action] ?? d.action : ready ? 'Ready' : 'Held' });
  }

  // Running COGS for the week in progress: invoices read plus Workforce orders not yet invoiced, against the purchases target on where the week is heading.
  for (const key of Object.keys(NAMES)) {
    const cogs = stores[key].openWeek && runningCogs({ week: stores[key].openWeek, invoices: bought[key] ?? [], orders: orders.filter((o) => o.site === key), payees: paidBack[key].payees ?? [], unapproved: deposits[key]?.unapproved ?? [], payeesFrom: deposits[key]?.from ?? null, targetBp: purchasesBp[key] ?? 3500 });
    if (cogs) stores[key].openWeek.cogs = { ...cogs, ordersAt };
  }
  const pay = payroll ? payrollSnapshot(payroll, { today }) : null;
  // Payroll: one line per store for super, whatever the checks found and however many pay runs it covers.
  // Xero's own figure for super still owed is the one shown when Xero gives it; otherwise the late pay runs.
  const superBy = new Map();
  for (const h of pay?.holds ?? []) {
    if (h.who !== 'Super') { holds.push(h); continue; }
    superBy.set(h.store, [...(superBy.get(h.store) ?? []), h]);
  }
  for (const list of superBy.values()) {
    const owed = list.find((h) => h.kind === 'Xero shows super still owed'), late = list.filter((h) => h.kind === 'Late');
    const unseen = late.filter((h) => /no payment has been seen/.test(h.detail ?? '')).length;
    const first = owed ?? late[0] ?? list[0];
    const said = [...new Set((owed ? [owed, ...list.filter((h) => h !== owed && h.kind !== 'Late')] : list).map((h) => String(h.detail ?? '').trim()).filter(Boolean))];
    const lateNote = late.length ? `${late.length} pay run${late.length === 1 ? ' is' : 's are'} past the date super was due.` : '';
    // The owner's word (4 Dec 2026): the super Xero shows as owed up to that day has been paid and is waiting to be matched in Xero.
    // Only a pay run due after that day can be late again.
    const dueOf = (h) => /due in the funds by (\d{4}-\d{2}-\d{2})/.exec(h.detail ?? '')?.[1] ?? null;
    if ((owed || late.length) && late.every((h) => (dueOf(h) ?? '0') <= SUPER_PAID_TO)) {
      holds.push({ ...first, level: 'warn', kind: 'Paid, to match in Xero', cents: owed ? owed.cents : late.reduce((t, h) => t + (h.cents ?? 0), 0),
        detail: `Paid, by your word on 4 Dec. Xero still shows it owed until each payment is matched to the super payable account in Xero's bank reconciliation.${late.length ? ` It covers ${late.length} pay run${late.length === 1 ? '' : 's'}.` : ''}` });
      continue;
    }
    holds.push({ ...first, level: !owed && unseen >= 3 ? 'warn' : list.some((h) => h.level === 'crit') ? 'crit' : first.level,
      kind: owed ? owed.kind : late.length > 1 ? (unseen >= 3 ? `Books cannot see the super payments for ${unseen} pay runs` : `Late, ${late.length} pay runs`) : first.kind,
      cents: owed ? owed.cents : late.length ? late.reduce((t, h) => t + (h.cents ?? 0), 0) : first.cents,
      detail: [...(owed ? [said[0], lateNote, ...said.slice(1, 3)] : said.slice(0, 3))].filter(Boolean).join(' ').slice(0, 600) });
  }

  return {
    asOf: today, sample: false, live: true, mode: settings.mode, paused: settings.paused, targets,
    holds: merged(holds).sort((a, b) => (a.level === 'crit' ? 0 : 1) - (b.level === 'crit' ? 0 : 1)),
    stores, decided: decidedList, both: { weeks: [] }, prices: prices.sort((a, b) => Math.abs(b.percent) - Math.abs(a.percent)).slice(0, 40), unpriced: [], activity, payroll: pay,
    // What the dashboard cannot show yet, in plain words, so an empty space is never read as "nothing".
    notYet: [...(Object.values(stores).some((s) => s.payWeeks.some((w) => w.resultCents !== null)) ? ['The weekly result counts the bills and bank spending dated in that week that are in Xero today. A bill that reaches Xero later changes it, and a monthly bill lands whole in its own week.'] : ['Weekly result: shown once the week\'s bills are read from Xero.']), ...(Object.values(stores).some((s) => s.cardBank) ? ['Cash, Loke and delivery app money is banked in batches, so those are listed, not matched night by night.'] : ['Till to bank: shown once the bank lines are read.']), 'This week\'s payment run: shown once bills are being entered.'],
  };
}
