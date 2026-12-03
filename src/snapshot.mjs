// Works out everything the dashboard shows, from a set of books. The books can be the made-up
// sample or, later, what the Xero, till, mailbox and Workforce links bring in. The dashboard
// never does sums of its own: it only draws what this returns.

import { reconcileTakings } from './takings.mjs';
import { weekResult, combineWeeks } from './performance.mjs';
import { checkInvoice, canAutoApprove, priceChanges, TO_OWNER } from './invoice-checks.mjs';
import { planPaymentRun } from './payment-run.mjs';
import { checkPayRun } from './payrun-checks.mjs';
import { superDeadline } from './business-days.mjs';
import { nightlyReport } from './nightly-close.mjs';
import { formatCents } from './money.mjs';

const KIND = {
  'bank-details-changed': ['Bank details changed', 'crit'],
  'over-cap': ['Over the per-bill cap', 'warn'],
  'unknown-supplier': ['Unknown supplier', 'warn'],
  'supplier-not-confirmed': ['Supplier not confirmed', 'warn'],
  'no-order': ['No matching order', 'warn'],
  'wrong-store': ['Billed to the wrong store', 'warn'],
  unreadable: ['Could not read the invoice', 'warn'],
  'extra-charge': ['Extra charge on the invoice', 'warn'],
};

/** The last seven nights' till count for one store, from the close feeds. Adds anything to look at to `holds`. */
export function nightlySnapshot(key, feeds, today, toleranceCents, holds) {
  const dates = Array.from({ length: 7 }, (_, i) => addDays(today, i - 7));
  const report = nightlyReport({ feeds, dates, today, toleranceCents });
  const nights = report.nights.map((n) => ({ date: n.date, status: n.status, varianceCents: n.varianceCents, flags: n.flags,
    lines: n.lines.filter((l) => l.status === 'short' || l.status === 'over').map((l) => ({ tender: l.tender, tillCents: l.tillCents, countedCents: l.countedCents, varianceCents: l.varianceCents })) }));
  for (const n of nights) {
    if (n.status === 'variance') holds.push({ store: key, who: `Till count, ${label(n.date)}`, kind: `${formatCents(Math.abs(n.varianceCents))} ${n.varianceCents < 0 ? 'short' : 'over'} at close`, level: 'warn', cents: 0, ref: n.date, area: 'close', detail: 'The cash counted at close did not match the till. Check the count with the store.' });
    else if (n.status === 'not-closed') holds.push({ store: key, who: `Till count, ${label(n.date)}`, kind: 'Till was not closed in Lightspeed', level: 'warn', cents: 0, ref: n.date, area: 'close', detail: 'Nobody closed the till in Lightspeed that night, so that day cannot be proven yet.' });
    else if (n.status === 'check') holds.push({ store: key, who: `Till count, ${label(n.date)}`, kind: /^Not counted: cash/.test(n.flags[0] ?? '') ? 'Cash was not counted at close' : n.flags[0] ?? 'Needs a look', level: 'warn', cents: 0, ref: n.date, area: 'close' });
  }
  return { nights, countedNights: nights.filter((n) => n.status === 'ok').length, totalNights: nights.length, varianceCents: report.varianceCents };
}

function storeSnapshot(key, store, books, log) {
  const today = books.today;
  const holds = [];

  // Sales: till against bank.
  const takings = reconcileTakings({ pos: store.pos, bank: store.bank, rules: store.takingsRules, today });
  const weeks = store.weeks.map((w) => weekResult({ ...w, pos: store.pos, takings }));
  const current = store.weeks[store.weeks.length - 1];
  const recentDates = [...store.weeks[store.weeks.length - 2].weekDates, ...current.weekDates].filter((d) => d <= today);
  const takingsLines = takings.lines.filter((l) => l.status !== 'matched' && l.to >= recentDates[0]);

  // The nightly till close: what staff counted against what the till recorded.
  const nightly = store.closes ? nightlySnapshot(key, store.closes, today, store.closeTolerance ?? {}, holds) : null;

  // Supplier invoices.
  const suppliers = structuredClone(store.suppliers);
  const known = [];
  const checked = [];
  const bills = [...store.bills];
  const counts = { paid: store.bills.filter((b) => b.status === 'paid').length, queued: 0, held: 0 };
  for (const { invoice, order } of [...store.invoices].sort((a, b) => a.invoice.date.localeCompare(b.invoice.date))) {
    const supplier = suppliers[invoice.supplierId] ?? null;
    const result = checkInvoice(invoice, { supplier, order, catalogue: store.catalogue, knownInvoices: known, limits: store.limits });
    known.push({ supplierId: invoice.supplierId, number: invoice.number, date: invoice.date, totalCents: invoice.totalCents });
    checked.push({ supplierName: supplier?.name ?? 'Unknown', date: invoice.date, result, catalogue: store.catalogue });
    const ownerIssues = result.issues.filter((i) => i.to === TO_OWNER);
    for (const i of ownerIssues) {
      const [kind, level] = KIND[i.code] ?? [i.code, 'warn'];
      holds.push({ store: key, who: supplier?.name ?? 'Unknown sender', kind, level, cents: invoice.totalCents, detail: i.message, ref: invoice.number, area: i.code === 'bank-details-changed' ? 'payees' : 'invoices' });
      if (i.freezeSupplier && supplier) supplier.frozen = true;
    }
    const withSupplier = result.issues.filter((i) => i.to !== TO_OWNER);
    if (canAutoApprove(result)) {
      bills.push({ id: `inv-${invoice.number}`, supplierId: invoice.supplierId, supplierName: supplier.name, number: invoice.number, amountCents: invoice.totalCents, dueDate: invoice.date, status: 'approved' });
      log.push({ store: key, at: invoice.date, what: `Entered ${supplier.name} invoice ${invoice.number}, matched to its order`, result: 'Queued for payment' });
    } else {
      counts.held += 1;
      const heldCents = result.heldCents;
      log.push({ store: key, at: invoice.date, what: `${supplier?.name ?? 'Unknown'} invoice ${invoice.number}: ${ownerIssues[0]?.message ?? withSupplier[0].message}`, result: ownerIssues.length ? 'Held for you' : `Query to supplier${heldCents ? `, $${(heldCents / 100).toFixed(2)} in question` : ''}` });
    }
  }

  // This week's payments.
  const plan = planPaymentRun({ bills, suppliers, today, payUpTo: addDays(today, 7), bankBalanceCents: store.bankBalanceCents, limits: store.limits });
  counts.queued = plan.payments.reduce((t, p) => t + p.billIds.length, 0);
  for (const h of plan.holds) holds.push({ store: key, who: 'Payment run', kind: h.message, level: 'warn', cents: plan.totalCents, area: 'out' });

  // Next pay run.
  const pay = checkPayRun({ ...store.payRunDraft });
  const people = new Map();
  for (const h of pay.holds) {
    if (h.employeeId) people.set(h.code, (people.get(h.code) ?? 0) + 1);
    else holds.push({ store: key, who: 'Pay run', kind: h.message, level: 'warn', cents: pay.totals.netCents, area: 'out' });
  }
  const PAY_KIND = { 'first-pay': 'First pay', 'final-pay': 'Final pay', 'back-pay': 'Back pay', blocked: 'Blocked in Workforce' };
  for (const [code, n] of people) {
    holds.push({ store: key, who: `Pay run, ${n} ${n === 1 ? 'person' : 'people'}`, kind: PAY_KIND[code] ?? 'Does not match Workforce', level: PAY_KIND[code] ? 'warn' : 'crit', cents: 0, area: 'out', detail: PAY_KIND[code] ? 'The pay run is not posted until you have looked at this pay.' : 'The pay run does not match Workforce, so it is not posted.' });
  }

  const sup = superDeadline({ payDay: store.lastPayRun.payDay, today, receivedOn: store.lastPayRun.receivedOn, holidays: books.holidays });

  return {
    holds, weeks, checked, nightly,
    takings: { lines: takingsLines, outCents: takingsLines.filter((l) => l.status !== 'waiting').reduce((t, l) => t + Math.abs(l.differenceCents), 0), matchedDays: recentDates.filter((d) => takings.days[d] === 'matched').length, totalDays: recentDates.length },
    out: {
      billsCents: plan.totalCents, billsCount: counts.queued, canRelease: plan.canRelease, skipped: plan.skipped.filter((s) => !['not due yet', 'not approved'].includes(s.reason)),
      payRunCents: pay.totals.netCents, payRunStaff: pay.totals.headCount, payRunCanPost: pay.canPost, payDay: store.payRunDraft.payDay,
      superCents: store.lastPayRun.superCents, superStatus: sup.status, superDaysLeft: sup.daysLeft, superDueOn: sup.dueOn,
    },
    invoices: counts,
  };
}

const label = (s) => new Date(utc(s)).toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const utc = (s) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
const addDays = (s, n) => new Date(utc(s) + n * 86400000).toISOString().slice(0, 10);

export function buildSnapshot(books, settings = { mode: 'test', paused: false }) {
  const log = [];
  const per = {};
  for (const [key, store] of Object.entries(books.stores)) per[key] = storeSnapshot(key, store, books, log);
  const keys = Object.keys(per);

  const allChecked = keys.flatMap((k) => per[k].checked);
  const catalogue = Object.assign({}, ...keys.map((k) => books.stores[k].catalogue));
  const prices = priceChanges(allChecked).map((p) => {
    // What the change cost or saved on the latest deliveries that carried it (a real figure, not a projection).
    const latest = allChecked.filter((c) => c.supplierName === p.supplierName && c.date === p.lastSeen)
      .flatMap((c) => [...c.result.issues, ...c.result.notes].filter((x) => x.sku === p.sku && x.toCents === p.toCents));
    const lastCents = latest.reduce((t, x) => t + (x.code === 'price' ? x.cents : -(x.savedCents ?? 0)), 0);
    return { ...p, item: catalogue[p.sku]?.name ?? p.sku, lastCents };
  });
  const unpriced = [...new Set(allChecked.flatMap((c) => c.result.notes.filter((n) => n.code === 'price-unknown').map((n) => catalogue[n.sku]?.name ?? n.sku)))];

  const stores = {};
  for (const k of keys) {
    stores[k] = { name: books.stores[k].name, weeks: per[k].weeks, takings: per[k].takings, nightly: per[k].nightly, out: per[k].out, invoices: per[k].invoices };
  }
  const nWeeks = per[keys[0]].weeks.length;
  const both = Array.from({ length: nWeeks }, (_, i) => combineWeeks(keys.map((k) => per[k].weeks[i])));

  return {
    asOf: books.today,
    sample: books.sample === true,
    mode: settings.mode,
    paused: settings.paused,
    targets: books.targets,
    holds: keys.flatMap((k) => per[k].holds).sort((a, b) => (a.level === 'crit' ? 0 : 1) - (b.level === 'crit' ? 0 : 1)),
    stores,
    both: { weeks: both },
    prices,
    unpriced,
    activity: log.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 12),
  };
}
