// Running COGS for the week in progress: what has been bought so far (invoices read, plus orders placed in Workforce that have no
// invoice yet) against 35% of what the week is heading to sell, and what to do about it. Pure: no reads, no writes.
// Every figure is before GST. Orders are valued at the prices on the order, so an order with an unpriced line is counted and flagged.

import { plainPayee } from './week-costs.mjs';

const DAY = 86400000;
const at = (d) => Date.parse(`${d}T00:00:00Z`);
/** One business under its different names: the first word of its plain name ("Nice 'n' Fresh - South" and "Nice n Fresh" are both "nice").
    A first word many businesses share (a place, "fresh", "premium") takes the second word with it. */
const SHARED = new Set(['adelaide', 'australian', 'australia', 'south', 'north', 'golden', 'national', 'premium', 'fresh', 'sa', 'st', 'city', 'royal', 'sample', 'made']);
export const supplierKey = (name) => { const w = plainPayee(name).toLowerCase().replace(/^the\s+/, '').replace(/'/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(' '); return SHARED.has(w[0]) && w[1] ? `${w[0]} ${w[1]}` : w[0] ?? ''; };

/**
 * @param {object} o
 * @param {{ weekStart, weekEnd, days: Array<{ date, closed, salesCents, forecastCents }> }} o.week
 * @param {Array<{ supplier, date, cents }>} o.invoices   goods invoiced this week, before GST (credits negative)
 * @param {Array<{ supplier, delivery, cents, unpriced }>} o.orders  orders placed in Workforce for delivery this week
 * @param {Array<{ who, date, group, netCents }>} o.payees  what was paid for goods in the weeks before (group 'cos'), from Xero
 * @param {string|null} o.payeesFrom  the first day `payees` covers
 * @param {number} o.targetBp  purchases target in hundredths of a percent of sales (3500 = 35%)
 * @returns {null | { targetBp, salesSoFarCents, headingCents, budgetCents, invoicedCents, onOrderCents, countedCents, stockCents, expectedCents, roomCents,
 *   state: 'ok' | 'tight' | 'over' | 'no-sales', trim: { name, overUsualCents } | null, unpricedOrders, suppliers: Array<{ name, invoicedCents, onOrderCents, usualCents, stockCents }> }}
 */
export function runningCogs({ week, invoices = [], orders = [], payees = [], unapproved = [], payeesFrom = null, targetBp = 3500 }) {
  if (!week?.days?.length) return null;
  const inWeek = (d) => d >= week.weekStart && d <= week.weekEnd;
  const by = new Map();
  const row = (name) => { const k = supplierKey(name); if (!k) return null; if (!by.has(k)) by.set(k, { name: plainPayee(name), invoices: [], invoicedCents: 0, onOrderCents: 0, inMailboxCents: 0, inXeroCents: 0, notApprovedCents: 0 }); return by.get(k); };
  for (const i of invoices) { if (!inWeek(String(i.date ?? '')) || !Number.isInteger(i.cents)) continue; const r = row(i.supplier); if (r) { r.invoices.push(i.date); r.invoicedCents += i.cents; r.inMailboxCents += i.cents; } }
  // Goods Xero already holds for this week from a supplier with no invoice read from the mailbox this week (paid at the counter or by card,
  // or entered through Dext only). A supplier with mailbox invoices this week is left to those, so no bill is counted twice.
  const fromMail = new Set(by.keys());
  for (const p of payees) {
    if (p.group !== 'cos' || !inWeek(String(p.date ?? '')) || !Number.isInteger(p.netCents) || fromMail.has(supplierKey(p.who))) continue;
    const r = row(p.who); if (r) { r.invoices.push(p.date); r.invoicedCents += p.netCents; r.inXeroCents += p.netCents; }
  }
  // The same for goods bills sitting in Xero as a draft or awaiting approval: arrived, not approved yet. Goods means coded to a goods
  // account, or not coded yet and from a supplier whose earlier bills were goods.
  const goodsBefore = new Set(payees.filter((p) => p.group === 'cos').map((p) => supplierKey(p.who)));
  const xeroByStatus = { draft: { bills: 0, cents: 0 }, 'awaiting approval': { bills: 0, cents: 0 } };
  for (const p of unapproved) {
    if (!inWeek(String(p.date ?? '')) || !Number.isInteger(p.netCents) || !(p.group === 'cos' || (p.group == null && goodsBefore.has(supplierKey(p.who))))) continue;
    if (xeroByStatus[p.status]) { xeroByStatus[p.status].bills += 1; xeroByStatus[p.status].cents += p.netCents; }
    if (fromMail.has(supplierKey(p.who))) continue;
    const r = row(p.who); if (r) { r.invoices.push(p.date); r.invoicedCents += p.netCents; r.inXeroCents += p.netCents; r.notApprovedCents += p.netCents; }
  }
  let unpricedOrders = 0;
  for (const o of orders) {
    if (!inWeek(String(o.delivery ?? '')) || !Number.isInteger(o.cents)) continue;
    const r = row(o.supplier); if (!r) continue;
    // An order is covered once an invoice from the same supplier is dated from the day before delivery to three days after.
    if (r.invoices.some((d) => at(d) >= at(o.delivery) - DAY && at(d) <= at(o.delivery) + 3 * DAY)) continue;
    r.onOrderCents += o.cents; if (o.unpriced) unpricedOrders += 1;
  }
  // What each supplier usually costs in a week, from the weeks Xero holds before this one, and in how many of those weeks they were paid.
  const before = payees.filter((p) => p.group === 'cos' && p.date < week.weekStart && (!payeesFrom || p.date >= payeesFrom));
  const first = payeesFrom ?? before.map((p) => p.date).sort()[0] ?? null;
  const weeks = first ? Math.max(1, Math.round((at(week.weekStart) - at(first)) / (7 * DAY))) : 0;
  const usual = new Map();
  for (const p of before) { const k = supplierKey(p.who), u = usual.get(k) ?? { name: plainPayee(p.who), cents: 0, recentCents: 0, weeks: new Set() }; u.cents += p.netCents; if (at(p.date) >= at(week.weekStart) - 28 * DAY) u.recentCents += p.netCents; u.weeks.add(Math.floor(at(p.date) / (7 * DAY))); usual.set(k, u); }
  // A supplier bought from most weeks is judged on its last four weeks, so the usual follows trade when it rises or falls (seen live 5 Dec 2026:
  // a ten-week average sat well above a quieter month). One bought from now and then needs the whole history to average out.
  const usualOf = (k) => { if (weeks < 4 || !usual.has(k)) return 0; const u = usual.get(k); return Math.max(0, Math.round(u.weeks.size / weeks >= 0.6 ? u.recentCents / 4 : u.cents / weeks)); };

  const suppliers = [...by].map(([k, r]) => {
    const total = r.invoicedCents + r.onOrderCents, u = usualOf(k), often = weeks ? (usual.get(k)?.weeks.size ?? 0) / weeks : 0;
    // Bought in bulk now and then (a fortnight or a month of drinks at once): a usual week of it is this week's cost, the rest is stock on the shelf.
    const stockCents = u > 0 && often <= 0.7 && total >= u * 1.8 ? total - u : 0;
    return { key: k, name: r.name, invoicedCents: r.invoicedCents, inMailboxCents: r.inMailboxCents, inXeroCents: r.inXeroCents, notApprovedCents: r.notApprovedCents, onOrderCents: r.onOrderCents, usualCents: u, stockCents };
  }).filter((s) => s.invoicedCents !== 0 || s.onOrderCents !== 0).sort((a, b) => (b.invoicedCents + b.onOrderCents) - (a.invoicedCents + a.onOrderCents));
  const sum = (f) => suppliers.reduce((t, s) => t + f(s), 0);
  const invoicedCents = sum((s) => s.invoicedCents), inMailboxCents = sum((s) => s.inMailboxCents), inXeroCents = sum((s) => s.inXeroCents), notApprovedCents = sum((s) => s.notApprovedCents), onOrderCents = sum((s) => s.onOrderCents), stockCents = sum((s) => s.stockCents), countedCents = invoicedCents + onOrderCents - stockCents;
  // Suppliers bought from most weeks who have not shown up yet this week: their usual week is still to come.
  const regularCents = [...usual].filter(([k, u]) => !by.has(k) && weeks >= 4 && u.weeks.size / weeks >= 0.6).reduce((t, [k]) => t + usualOf(k), 0);
  // Suppliers paid now and then (drinks by the fortnight, a monthly dry goods run) and not billed this week: the week still uses what they
  // sold, so it carries their average week. Paid in at least two different weeks, so a one-off buy is not carried forward (owner, 5 Dec 2026:
  // the week's profit "seems high"; the week was missing every goods supplier outside the weekly ones).
  const occasionalCents = [...usual].filter(([k, u]) => !by.has(k) && weeks >= 4 && u.weeks.size >= 2 && u.weeks.size / weeks < 0.6).reduce((t, [k]) => t + usualOf(k), 0);
  // A weekly supplier part way through its week (two of three deliveries billed, nothing on order yet for the weekend): while days are still
  // open, the rest of its usual week is still to come.
  const daysOpen = week.days.some((d) => !d.closed);
  // Taken together: a supplier already over its usual week takes that much off, so the weekly suppliers as a group head for their usual week
  // and no further (seen live 5 Dec 2026: topping each one up alone put Prospect at 39.5% of sales against a real 33.8%).
  const topUpCents = !daysOpen || weeks < 4 ? 0 : Math.max(0, suppliers.reduce((t, s) => { const u = usual.get(s.key), total = s.invoicedCents + s.onOrderCents - s.stockCents; return t + (u && u.weeks.size / weeks >= 0.6 && s.usualCents > 0 ? s.usualCents - total : 0); }, 0));
  const expectedCents = regularCents + occasionalCents + topUpCents;
  // Who makes up what is still to come from suppliers not billed this week, so the figure can be checked by eye.
  const expectedFrom = [...usual].filter(([k, u]) => !by.has(k) && weeks >= 4 && u.weeks.size >= 2 && usualOf(k) > 0)
    .map(([k, u]) => ({ name: u.name, cents: usualOf(k), weeksPaid: u.weeks.size, ofWeeks: weeks, kind: u.weeks.size / weeks >= 0.6 ? 'weekly' : 'now and then' })).sort((a, b) => b.cents - a.cents).slice(0, 15);

  const salesSoFarCents = week.days.reduce((t, d) => t + (d.closed ? d.salesCents ?? 0 : 0), 0);
  const open = week.days.filter((d) => !d.closed), headingCents = open.every((d) => Number.isInteger(d.forecastCents)) ? salesSoFarCents + open.reduce((t, d) => t + d.forecastCents, 0) : null;
  const budgetCents = headingCents === null ? null : Math.round((headingCents * targetBp) / 10000);
  const roomCents = budgetCents === null ? null : budgetCents - countedCents;
  const state = budgetCents === null ? 'no-sales' : roomCents < 0 ? 'over' : roomCents < expectedCents ? 'tight' : 'ok';
  const over = suppliers.filter((s) => !s.stockCents && s.usualCents > 0).map((s) => ({ name: s.name, usualCents: s.usualCents, overUsualCents: s.invoicedCents + s.onOrderCents - s.usualCents })).sort((a, b) => b.overUsualCents - a.overUsualCents)[0];
  return { targetBp, salesSoFarCents, headingCents, budgetCents, invoicedCents, inMailboxCents, inXeroCents, notApprovedCents, xeroByStatus, onOrderCents, countedCents, stockCents, expectedCents, expectedOccasionalCents: occasionalCents, expectedTopUpCents: topUpCents, expectedRegularCents: regularCents, expectedFrom, roomCents, state,
    // A supplier a few dollars above its usual week is not a reason to trim: it has to be well over (15% and $150), seen live 4 Dec 2026.
    trim: state !== 'ok' && state !== 'no-sales' && over && over.overUsualCents >= 15000 && over.overUsualCents >= over.usualCents * 0.15 ? { name: over.name, overUsualCents: over.overUsualCents } : null, unpricedOrders,
    suppliers: suppliers.slice(0, 20).map(({ key, ...s }) => s) };
}
