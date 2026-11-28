// The true result for one store for one week. No estimates: every figure comes from a
// matched or posted source, and a week that is not fully closed is marked open with the reason.
//
//   Sales      till sales less GST, counted only for days matched to the bank
//   Food cost  opening stock + purchases - closing stock (needs a stock count), otherwise
//              purchases only, and marked as such so it is never passed off as usage
//   Labour     wages and super from the posted pay run
//   Fees       what card and delivery providers kept, taken from the bank match
//   Running    bills dated in the week (rent, power, repairs and so on)

import { assertCents } from './money.mjs';
import { weekState } from './takings.mjs';

const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : null);

/**
 * @param {object} w
 * @param {string} w.weekEnding  YYYY-MM-DD (a Sunday)
 * @param {string[]} w.weekDates  the 7 dates
 * @param {Array} w.pos  till rows for the week [{ date, tender, grossCents }] including GST
 * @param {object} w.takings  result of reconcileTakings for a period covering the week
 * @param {number} [w.gstRate]  0.1
 * @param {object} w.stock  { openingCents, purchasesCents, closingCents | null }
 * @param {object} w.payRun  { posted, wagesCents, superCents }
 * @param {number} w.runningCents  bills dated in the week, GST excluded
 * @param {number} [w.invoicesOutstanding]
 */
export function weekResult(w) {
  const gstRate = w.gstRate ?? 0.1;
  const gross = w.pos.filter((r) => w.weekDates.includes(r.date)).reduce((t, r) => t + assertCents(r.grossCents, 'Till total'), 0);
  const salesCents = Math.round(gross / (1 + gstRate));

  const counted = w.stock.closingCents != null && w.stock.openingCents != null;
  const foodCents = counted ? w.stock.openingCents + w.stock.purchasesCents - w.stock.closingCents : w.stock.purchasesCents;

  const labourCents = w.payRun.posted ? w.payRun.wagesCents + w.payRun.superCents : null;

  const feesCents = w.takings.lines
    .filter((l) => l.status === 'matched' && l.to >= w.weekDates[0] && l.from <= w.weekDates[6])
    .reduce((t, l) => t + Math.round(l.feeCents / (1 + gstRate)), 0);

  const state = weekState({ takings: w.takings, weekDates: w.weekDates, payRunPosted: w.payRun.posted, invoicesOutstanding: w.invoicesOutstanding ?? 0, stockCounted: counted });

  const profitCents = labourCents == null ? null : salesCents - foodCents - labourCents - feesCents - w.runningCents;
  return {
    weekEnding: w.weekEnding,
    final: state.final,
    open: state.open,
    salesCents,
    foodCents,
    foodBasis: counted ? 'counted' : 'purchases',
    labourCents,
    feesCents,
    runningCents: w.runningCents,
    profitCents,
    marginPct: profitCents == null ? null : pct(profitCents, salesCents),
    foodPct: pct(foodCents, salesCents),
    labourPct: labourCents == null ? null : pct(labourCents, salesCents),
  };
}

/** Add stores together. The total is final only when every store is. */
export function combineWeeks(results) {
  const add = (key) => (results.some((r) => r[key] == null) ? null : results.reduce((t, r) => t + r[key], 0));
  const salesCents = add('salesCents');
  const foodCents = add('foodCents');
  const labourCents = add('labourCents');
  const profitCents = add('profitCents');
  return {
    weekEnding: results[0].weekEnding,
    final: results.every((r) => r.final),
    open: [...new Set(results.flatMap((r) => r.open))],
    salesCents, foodCents, labourCents, profitCents,
    foodBasis: results.every((r) => r.foodBasis === 'counted') ? 'counted' : 'purchases',
    feesCents: add('feesCents'),
    runningCents: add('runningCents'),
    marginPct: profitCents == null ? null : pct(profitCents, salesCents),
    foodPct: pct(foodCents, salesCents),
    labourPct: labourCents == null ? null : pct(labourCents, salesCents),
  };
}
