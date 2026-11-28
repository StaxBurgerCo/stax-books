// Matches what the till (POS) says was sold to the money that actually arrived in the bank,
// per store, per day, per way of paying. Sales on the dashboard count as "true" only for days
// where every line here is matched. Pure: figures in, result out.

import { assertCents } from './money.mjs';

/**
 * @param {object} input
 * @param {Array} input.pos   [{ date, tender, grossCents }]  till totals, one row per day and tender.
 *                            tender: 'eftpos' | 'cash' | 'online' | a delivery app name, e.g. 'uber'
 * @param {Array} input.bank  [{ id, date, tender, amountCents, coversFrom?, coversTo?, feeCents? }]
 *                            money in. A deposit may cover one day (date) or a range (coversFrom..coversTo).
 *                            feeCents is what the provider kept (merchant fee, commission) when it is known.
 * @param {object} [input.rules] { [tender]: { toleranceCents, maxFeeRate, settleDays } }
 * @param {string} input.today  YYYY-MM-DD
 * @returns {{ lines: Array, days: object, allMatched: boolean, outCents: number }}
 */
export function reconcileTakings({ pos, bank, rules = {}, today }) {
  const rule = (tender) => ({ toleranceCents: 0, maxFeeRate: 0, settleDays: 3, ...(rules[tender] ?? {}) });
  const used = new Set();
  const lines = [];

  // Group till totals so a deposit that covers several days can be compared with the sum.
  const posByTender = new Map();
  for (const row of pos) {
    assertCents(row.grossCents, 'Till total');
    if (!posByTender.has(row.tender)) posByTender.set(row.tender, new Map());
    const byDate = posByTender.get(row.tender);
    byDate.set(row.date, (byDate.get(row.date) ?? 0) + row.grossCents);
  }

  for (const [tender, byDate] of posByTender) {
    const r = rule(tender);
    const dates = [...byDate.keys()].sort();
    const covered = new Set();

    // 1. Deposits that name a range of days.
    for (const dep of bank.filter((b) => b.tender === tender && b.coversFrom && b.coversTo)) {
      const span = dates.filter((d) => d >= dep.coversFrom && d <= dep.coversTo);
      if (span.length === 0) continue;
      const expected = span.reduce((t, d) => t + byDate.get(d), 0);
      lines.push(compare({ tender, from: dep.coversFrom, to: dep.coversTo, expected, deposits: [dep], r }));
      used.add(dep.id);
      span.forEach((d) => covered.add(d));
    }

    // 2. Day by day.
    for (const date of dates) {
      if (covered.has(date)) continue;
      const expected = byDate.get(date);
      const deposits = bank.filter((b) => b.tender === tender && !b.coversFrom && b.date === date && !used.has(b.id));
      if (deposits.length === 0) {
        const late = daysBetween(date, today) > r.settleDays;
        lines.push({ tender, from: date, to: date, expectedCents: expected, receivedCents: 0, feeCents: 0, differenceCents: late ? -expected : 0,
          status: late ? 'missing' : 'waiting', note: late ? 'No money has arrived for this day.' : 'Not due in the bank yet.' });
        continue;
      }
      deposits.forEach((d) => used.add(d.id));
      lines.push(compare({ tender, from: date, to: date, expected, deposits, r }));
    }
  }

  // 3. Money in the bank that no till total explains.
  for (const dep of bank) {
    if (used.has(dep.id) || !dep.tender) continue;
    lines.push({ tender: dep.tender, from: dep.coversFrom ?? dep.date, to: dep.coversTo ?? dep.date, expectedCents: 0, receivedCents: dep.amountCents, feeCents: dep.feeCents ?? 0,
      differenceCents: dep.amountCents, status: 'unexplained', note: 'Money arrived that the till has no sales for.' });
  }

  const days = {};
  for (const line of lines) {
    for (const d of datesIn(line.from, line.to)) {
      const worst = rank(line.status) > rank(days[d] ?? 'matched') ? line.status : (days[d] ?? 'matched');
      days[d] = worst;
    }
  }
  const out = lines.filter((l) => l.status === 'out' || l.status === 'missing' || l.status === 'unexplained');
  return {
    lines: lines.sort((a, b) => a.from.localeCompare(b.from) || a.tender.localeCompare(b.tender)),
    days,
    allMatched: lines.every((l) => l.status === 'matched'),
    outCents: out.reduce((t, l) => t + Math.abs(l.differenceCents), 0),
  };
}

function compare({ tender, from, to, expected, deposits, r }) {
  const received = deposits.reduce((t, d) => t + assertCents(d.amountCents, 'Deposit'), 0);
  const knownFees = deposits.every((d) => d.feeCents != null);
  const fee = knownFees ? deposits.reduce((t, d) => t + d.feeCents, 0) : 0;
  let difference = received + fee - expected;
  let status = Math.abs(difference) <= r.toleranceCents ? 'matched' : 'out';
  let note = '';
  if (status === 'out' && !knownFees && difference < 0 && -difference <= Math.round(expected * r.maxFeeRate)) {
    // The provider kept a fee and did not say how much: accept it only inside the agreed fee rate, and record it as a fee.
    status = 'matched';
    note = 'Difference is the provider fee.';
    difference = 0;
    return { tender, from, to, expectedCents: expected, receivedCents: received, feeCents: expected - received, differenceCents: 0, status, note };
  }
  if (status === 'out') note = difference < 0 ? 'Less arrived than the till says was sold.' : 'More arrived than the till says was sold.';
  return { tender, from, to, expectedCents: expected, receivedCents: received, feeCents: fee, differenceCents: difference, status, note };
}

const rank = (s) => ({ matched: 0, waiting: 1, out: 2, unexplained: 2, missing: 3 })[s] ?? 0;
const day = (iso) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10));
const daysBetween = (a, b) => Math.round((day(b) - day(a)) / 86400000);
function datesIn(from, to) {
  const list = [];
  for (let t = day(from); t <= day(to); t += 86400000) list.push(new Date(t).toISOString().slice(0, 10));
  return list;
}

/**
 * A week's figures are "final" only when every day's takings are matched, the pay run for the
 * week is posted, and every expected supplier invoice has been entered. Otherwise it is "open"
 * and the dashboard must say so rather than show it as the true result.
 */
export function weekState({ takings, weekDates, payRunPosted, invoicesOutstanding = 0, stockCounted = true }) {
  const open = [];
  const bad = weekDates.filter((d) => (takings.days[d] ?? 'waiting') !== 'matched');
  if (bad.length) open.push(`${bad.length} day${bad.length === 1 ? '' : 's'} of takings not matched to the bank`);
  if (!payRunPosted) open.push('pay run not posted');
  if (invoicesOutstanding > 0) open.push(`${invoicesOutstanding} supplier invoice${invoicesOutstanding === 1 ? '' : 's'} not in yet`);
  if (!stockCounted) open.push('stock not counted');
  return { final: open.length === 0, open };
}

/**
 * The stores close the till every night. This compares that nightly count with what the till
 * recorded, per day and way of paying, so a variance is caught the next morning, days before
 * the bank would show it. The bank match above then proves the counted money arrived.
 *
 * @param {object} input
 * @param {Array} input.pos      [{ date, tender, grossCents }]
 * @param {Array} input.counted  [{ date, tender, countedCents, by? }]  what staff counted at close
 * @param {string[]} input.dates  the trading days to check
 * @param {object} [input.toleranceCents] { cash: 500 }  allowed variance per tender (default 0)
 * @returns {{ nights: Array, allClosed: boolean, varianceCents: number }}
 */
export function checkNightlyClose({ pos, counted, dates, toleranceCents = {} }) {
  const key = (r) => `${r.date}|${r.tender}`;
  const till = new Map();
  for (const r of pos) till.set(key(r), (till.get(key(r)) ?? 0) + assertCents(r.grossCents, 'Till total'));
  const count = new Map();
  for (const r of counted) count.set(key(r), { cents: (count.get(key(r))?.cents ?? 0) + assertCents(r.countedCents, 'Counted amount'), by: r.by ?? null });

  const nights = dates.map((date) => {
    const tenders = [...new Set([...till.keys(), ...count.keys()].filter((k) => k.startsWith(`${date}|`)).map((k) => k.split('|')[1]))].sort();
    const closed = tenders.some((t) => count.has(`${date}|${t}`));
    const lines = tenders.map((tender) => {
      const expected = till.get(`${date}|${tender}`) ?? 0;
      const got = count.get(`${date}|${tender}`);
      if (!got) return { tender, tillCents: expected, countedCents: null, varianceCents: null, status: closed ? 'not-counted' : 'not-closed' };
      const variance = got.cents - expected;
      return { tender, tillCents: expected, countedCents: got.cents, varianceCents: variance, by: got.by, status: Math.abs(variance) <= (toleranceCents[tender] ?? 0) ? 'ok' : variance < 0 ? 'short' : 'over' };
    });
    const status = !closed ? 'not-closed' : lines.every((l) => l.status === 'ok') ? 'ok' : 'variance';
    return { date, status, lines, varianceCents: lines.reduce((t, l) => t + (l.status === 'ok' ? 0 : (l.varianceCents ?? 0)), 0) };
  });
  return {
    nights,
    allClosed: nights.every((n) => n.status !== 'not-closed'),
    varianceCents: nights.reduce((t, n) => t + n.varianceCents, 0),
  };
}
