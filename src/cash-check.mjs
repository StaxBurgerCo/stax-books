// The cash facts for one store, from what Books has really read: each night's till close (cash the till
// expected, cash counted less the float, the difference), the cash bankings Xero records, and every way of
// paying against what reached Xero. Pure. Dates and amounts only: no staff names, and no conclusion drawn.

import { nightlyReport, STORE_FLOAT_CENTS } from './nightly-close.mjs';

const FLOAT_STEADY_CENTS = 2000;
const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/**
 * @param {object} o
 * @param {Array} o.feeds        the store's nightly close feeds
 * @param {Array|null} o.deposits  sales deposits from Xero ([{ date, tender, amountCents }]), or null when not read
 * @param {string|null} o.depositsFrom  the day the Xero read starts
 * @param {string} o.today
 * @param {number} [o.days]
 * @param {object|null} [o.people]  from Workforce, by night: { count: { name, at, takingsCents }, lastOut: { name, at } } (src/till-counts.mjs)
 */
export function cashCheck({ feeds = [], deposits = null, depositsFrom = null, today, days = 70, floatCents = STORE_FLOAT_CENTS, people = null }) {
  const dates = Array.from({ length: days }, (_, i) => addDays(today, i - days));
  const report = feeds.length ? nightlyReport({ feeds, dates, today, floatCents }) : { nights: [] };
  const nights = [], tillBy = new Map();
  let running = 0;
  for (const n of report.nights) {
    if (n.status === 'with-next') continue;
    if (['not-closed', 'not-read'].includes(n.status)) { if (n.status === 'not-closed') nights.push({ date: n.date, closed: false }); continue; }
    for (const l of n.lines) tillBy.set(l.tender, (tillBy.get(l.tender) ?? 0) + (l.tillCents ?? 0));
    const cash = n.lines.find((l) => l.tender === 'cash');
    // A count of nothing against cash the till took is a count that was never entered, not a till that was empty.
    if (cash && cash.countedCents === 0 && cash.tillCents > 0) { cash.countedCents = null; cash.status = 'not-counted'; }
    if (!cash) { nights.push({ date: n.date, closed: true, tillCents: 0, countedCents: null, differenceCents: null, note: 'No cash line in the close.' }); continue; }
    const floatUnknown = n.flags.some((f) => f.startsWith('Cash float unknown')), takenOut = n.flags.some((f) => f.startsWith('Money was taken out'));
    // A difference is only a fact when the count is clean: the float was entered and nothing was taken out at close.
    const clean = cash.countedCents !== null && !floatUnknown && !takenOut;
    const difference = clean ? cash.countedCents - cash.tillCents : null;
    if (difference !== null) running += difference;
    nights.push({ date: n.date, closed: true, tillCents: cash.tillCents, countedCents: cash.countedCents, differenceCents: difference, runningCents: difference !== null ? running : null,
      ...(cash.countedCents !== null && floatUnknown && !takenOut ? { gapCents: cash.countedCents - cash.tillCents } : {}),
      note: cash.countedCents === null ? 'not counted' : takenOut ? 'money taken out at close' : floatUnknown ? 'no float entered' : '' });
  }
  const closed = nights.filter((n) => n.closed);
  const first = closed[0]?.date ?? null, last = closed.at(-1)?.date ?? null;
  const counted = closed.filter((n) => n.differenceCents !== null);
  const summary = { nights: closed.length, notClosed: nights.length - closed.length, compared: counted.length, notCompared: closed.length - counted.length,
    shortCents: counted.filter((n) => n.differenceCents < 0).reduce((t, n) => t + n.differenceCents, 0), overCents: counted.filter((n) => n.differenceCents > 0).reduce((t, n) => t + n.differenceCents, 0),
    netCents: running, shortNights: counted.filter((n) => n.differenceCents < 0).length, overNights: counted.filter((n) => n.differenceCents > 0).length, from: first, to: last };

  // Where no float is entered, the count holds the float. Books does not ask what the float is: it reads the gap between
  // count and till on those nights. When most nights sit within $20 of the middle gap, that gap is the float left in the
  // till, and the nights that sit away from it are listed with how far. Otherwise only the spread is shown.
  let float = null;
  const gaps = closed.filter((n) => n.gapCents != null);
  if (gaps.length) {
    const sorted = gaps.map((n) => n.gapCents).sort((a, b) => a - b), usual = sorted[Math.floor((sorted.length - 1) / 2)];
    const off = gaps.filter((n) => Math.abs(n.gapCents - usual) > FLOAT_STEADY_CENTS);
    const steady = usual > 0 && gaps.length >= 7 && (gaps.length - off.length) / gaps.length >= 0.5;
    float = { nights: gaps.length, lowCents: sorted[0], highCents: sorted.at(-1), usualCents: usual, withinNights: gaps.length - off.length, steady,
      offNights: steady ? off.map((n) => ({ date: n.date, gapCents: n.gapCents, offCents: n.gapCents - usual })) : [],
      offShortCents: steady ? off.filter((n) => n.gapCents < usual).reduce((t, n) => t + n.gapCents - usual, 0) : null, offOverCents: steady ? off.filter((n) => n.gapCents > usual).reduce((t, n) => t + n.gapCents - usual, 0) : null };
  }

  // Cash the till took against cash banked. Bankings are irregular, so this is a running total, never a night to a deposit.
  let banking = null, tenders = null;
  const xeroCovers = deposits && depositsFrom && first && depositsFrom <= first;
  if (deposits && first) {
    const cashIn = deposits.filter((d) => d.tender === 'cash' && d.date >= first);
    const tillCash = closed.reduce((t, n) => t + (n.tillCents ?? 0), 0);
    const lastBanked = cashIn.at(-1)?.date ?? null;
    // Books sees a banking only once it is matched in Xero (Xero does not give unmatched bank lines to outside software). So cash the till
    // took after the last banking Xero holds is "not in Xero yet", which is not the same as not banked (owner, 4 Dec 2026).
    const xeroTo = deposits.filter((d) => d.date >= first).at(-1)?.date ?? null;
    const tillToLast = lastBanked ? closed.filter((n) => n.date <= lastBanked).reduce((t, n) => t + (n.tillCents ?? 0), 0) : 0;
    banking = { covers: Boolean(xeroCovers), tillCashCents: tillCash, bankedCents: cashIn.reduce((t, d) => t + d.amountCents, 0), lastBanked, tillCashToLastBankingCents: tillToLast,
      sinceLastBankingCents: tillCash - tillToLast, xeroTo, bankings: cashIn.map((d) => ({ date: d.date, amountCents: d.amountCents })) };
    // Week by week (Monday to Sunday): the cash the till took, what was banked in that week, and what should still be on hand.
    const monday = (date) => addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));
    const weekOf = new Map();
    const week = (date) => { const start = monday(date); if (!weekOf.has(start)) weekOf.set(start, { weekStart: start, weekEnd: addDays(start, 6), nights: 0, notClosed: 0, tillCents: 0, countCents: 0, notCompared: 0, bankedCents: 0, bankings: 0 }); return weekOf.get(start); };
    for (const n of nights) {
      const w = week(n.date);
      if (!n.closed) { w.notClosed += 1; continue; }
      w.nights += 1; w.tillCents += n.tillCents ?? 0;
      if (n.differenceCents === null || n.differenceCents === undefined) w.notCompared += 1; else w.countCents += n.differenceCents;
    }
    for (const d of cashIn) { const w = week(d.date); w.bankedCents += d.amountCents; w.bankings += 1; }
    let onHand = 0;
    banking.weeks = [...weekOf.values()].sort((x, y) => x.weekStart.localeCompare(y.weekStart)).map((w) => { onHand += w.tillCents - w.bankedCents; return { ...w, onHandCents: onHand }; }).reverse();
    banking.onHandCents = tillCash - banking.bankedCents;
    tenders = [...new Set([...tillBy.keys(), ...deposits.filter((d) => d.date >= first).map((d) => d.tender)])].sort().map((tender) => {
      const rows = deposits.filter((d) => d.tender === tender && d.date >= first);
      const till = tillBy.get(tender) ?? 0, xero = rows.reduce((t, d) => t + d.amountCents, 0);
      return { tender, tillCents: till, xeroCents: xero, deposits: rows.length, gapCents: till - xero };
    });
  }
  // Who closed and the second count typed into Stax, set beside the same night. Facts only: a name, a time, a figure.
  if (people) for (const n of nights) {
    const p = people[n.date]; if (!p) continue;
    if (p.lastOut) { n.closedBy = p.lastOut.name; n.closedAt = p.lastOut.at; }
    if (p.count) n.staxCount = { name: p.count.name, at: p.count.at, takingsCents: p.count.takingsCents,
      differenceCents: p.count.takingsCents == null || !n.closed || n.tillCents == null ? null : p.count.takingsCents - n.tillCents };
  }
  return { nights: nights.reverse(), summary, banking, tenders, float, people: Boolean(people) };
}
