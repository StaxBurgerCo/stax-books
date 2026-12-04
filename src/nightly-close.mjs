// The nightly till close, end to end: read the closes from Kitchen, keep them, then prove each night
// twice. First the count against the till, per way of paying. Then the counted money against the bank.
// A night is "proven" only when both hold to the cent. Reads only: nothing here changes Lightspeed,
// Kitchen, Xero or the bank.

import { closeToRows } from './lightspeed-close.mjs';
import { checkNightlyClose, reconcileTakings } from './takings.mjs';

const ZONE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Adelaide', year: 'numeric', month: '2-digit', day: '2-digit' });
const DAY = 86400000;
const utc = (date) => Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10));
export const addDays = (date, n) => new Date(utc(date) + n * DAY).toISOString().slice(0, 10);
export function datesBetween(from, to) {
  const list = [];
  for (let d = from; d <= to; d = addDays(d, 1)) list.push(d);
  return list;
}

/**
 * The trading day a close belongs to: its Adelaide date, with anything before the cutover hour
 * (default 5 am) counted as the night before, so a till closed at 12:20 am still belongs to that night.
 * Returns null when the time cannot be read.
 */
export function tradingDay(iso, cutoverHour = 5) {
  const at = Date.parse(iso ?? '');
  return Number.isNaN(at) ? null : ZONE.format(new Date(at - cutoverHour * 3600000));
}

/**
 * Lightspeed does not document which date a close made after midnight is filed under. So every stored
 * answer is pooled, each close is counted once (by its id), and placed on its own trading day by the
 * time it was made. A close with no readable time stays on the date Lightspeed filed it under.
 * @param {Array} feeds  raw 'stax-books-close' answers for one store
 * @returns {Map<string, Array>}  trading day → closes, each with filedUnder
 */
export function assignCloses(feeds, { cutoverHour = 5 } = {}) {
  const byId = new Map();
  for (const feed of [...feeds].sort((a, b) => a.date.localeCompare(b.date))) {
    for (const close of feed.reconciliations ?? []) {
      const id = close.id ?? `${feed.date}#${byId.size}`;
      const day = tradingDay(close.createdAt, cutoverHour) ?? feed.date;
      // The same close can show under two dates: the later read has the newer figures.
      byId.set(id, { ...close, filedUnder: byId.get(id)?.filedUnder ?? feed.date, tradingDay: day });
    }
  }
  const days = new Map();
  for (const close of byId.values()) {
    if (!days.has(close.tradingDay)) days.set(close.tradingDay, []);
    days.get(close.tradingDay).push(close);
  }
  return days;
}

/**
 * Reads the closes for each store and day from Kitchen and stores them. One failed read never stops
 * the rest. The day after `to` is read too (when it has started), for closes made after midnight.
 * @param {object} input
 * @param {(ask: {site, date}) => Promise<object>} input.fetchFeed  e.g. fetchCloseFeed bound to the Kitchen address and key
 * @returns {{ read: number, changed: Array, failed: Array }}
 */
export async function pullCloses({ sites, from, to, today, fetchFeed, store }) {
  const out = { read: 0, changed: [], failed: [] };
  const last = addDays(to, 1) <= today ? addDays(to, 1) : to;
  for (const site of sites) {
    for (const date of datesBetween(from, last)) {
      try {
        const saved = await store.save(await fetchFeed({ site, date }));
        out.read += 1;
        if (saved.changed) out.changed.push({ site, date, revisions: saved.revisions });
      } catch (error) {
        out.failed.push({ site, date, status: error.status ?? null, message: error.message });
      }
    }
  }
  await store.flush();
  return out;
}

/**
 * @param {object} input
 * @param {Array}  input.feeds   every stored feed answer for this store (raw)
 * @param {string[]} input.dates the trading days to report
 * @param {string} input.today
 * @param {Array}  [input.bank]  bank money in, as reconcileTakings takes it. Leave out and no night is proven.
 * @param {object} [input.rules] bank matching rules per tender
 * @param {object} [input.toleranceCents]  allowed count variance per tender (default 0: to the cent)
 * @param {string[]} [input.uncounted]  tenders nobody can count at the till (delivery apps, online):
 *                                      not counting them is not a fault, the bank alone proves them
 * Cash float: the stores count the float with the cash, and enter the float at close as "money in"
 * (Zaynn, 29 Nov 2026). So the cash "money in" is taken off the cash count before the count is compared
 * with the till or the bank. A night whose cash has no "money in" figure, or has money taken out, is
 * flagged `check` and never proven.
 * @returns {{ nights: Array, provenDays: number, varianceCents: number, allProven: boolean }}
 *   night: { date, status, lines, varianceCents, flags: string[], bank, proven }
 *   status: 'ok' | 'variance' | 'not-closed' | 'not-read' | 'check' | 'with-next' (no close of its own: its takings are in the next night's close)
 *   bank:   'matched' | 'waiting' | 'out' | 'missing' | 'unexplained' | null (no bank figures given)
 */
// The float left in each till every night, at both stores (Zaynn, 4 Dec 2026): $550, made up of 4 x $50, 5 x $20, 6 x $10, 10 x $5, 50 x $2 and 40 x $1.
export const STORE_FLOAT_CENTS = 55000;

export function nightlyReport({ feeds, dates, today, bank = null, rules = {}, toleranceCents = {}, tenders, uncounted = ['uber', 'doordash', 'menulog', 'online', 'loke'], cutoverHour = 5, floatCents = STORE_FLOAT_CENTS }) {
  const site = feeds[0]?.site ?? null;
  const readDates = new Set(feeds.map((f) => f.date));
  const assigned = assignCloses(feeds, { cutoverHour });
  const perDay = new Map();
  const pos = [], counted = [], banking = [];

  for (const date of dates) {
    const closes = assigned.get(date) ?? [];
    const rows = closeToRows({ schema: 'stax-books-close', version: 1, site, date, closed: closes.length > 0, reconciliations: closes }, { tenders });
    perDay.set(date, { rows, closes });
    // The cash count includes the float, entered as "money in": take it off so the count is takings only.
    const cash = rows.adjustments.cash;
    // No float entered at close: the count still holds the standing float, so that comes off instead. A count of nothing is no count.
    if (cash?.moneyInCents == null && floatCents != null) rows.counted = rows.counted.filter((c) => !(c.tender === 'cash' && c.countedCents === 0 && rows.pos.some((p) => p.tender === 'cash' && p.grossCents > 0))).map((c) => (c.tender === 'cash' ? { ...c, countedCents: c.countedCents - floatCents } : c));
    if (cash?.moneyInCents != null) rows.counted = rows.counted.map((c) => (c.tender === 'cash' ? { ...c, countedCents: c.countedCents - cash.moneyInCents } : c));
    // What nobody can count at the till (delivery apps, online) is never a count, whatever was typed in its box at close.
    rows.counted = rows.counted.filter((c) => !uncounted.includes(c.tender));
    pos.push(...rows.pos);
    counted.push(...rows.counted);
    // What should reach the bank is what was counted; where nothing can be counted, what the till recorded.
    const got = new Map(rows.counted.map((c) => [c.tender, c.countedCents]));
    for (const p of rows.pos) banking.push({ date, tender: p.tender, grossCents: got.get(p.tender) ?? p.grossCents });
    for (const c of rows.counted) if (!rows.pos.some((p) => p.tender === c.tender) && c.countedCents !== 0) banking.push({ date, tender: c.tender, grossCents: c.countedCents });
  }

  const count = checkNightlyClose({ pos, counted, dates, toleranceCents });
  const takings = bank ? reconcileTakings({ pos: banking, bank, rules, today }) : null;

  const nights = count.nights.map((night) => {
    const { rows, closes } = perDay.get(night.date);
    const lines = night.lines.map((l) => (l.status === 'not-counted' && uncounted.includes(l.tender) ? { ...l, status: 'bank-only' } : l));
    const flags = [];
    if (rows.unmapped.length) flags.push(`Payment types Books does not know yet: ${rows.unmapped.join(', ')}`);
    if (rows.mixedLevels) flags.push('Closes at more than one level (store, till or person) may count the same money twice');
    if (closes.some((c) => c.filedUnder !== night.date)) flags.push('Closed after midnight');
    const cashAdj = rows.adjustments.cash;
    const cashCounted = lines.some((l) => l.tender === 'cash' && l.countedCents !== null);
    if (cashCounted && cashAdj?.moneyInCents == null && floatCents == null) flags.push('Cash float unknown: no "money in" was entered at close');
    if (cashCounted && cashAdj?.moneyOutCents) flags.push('Money was taken out of the till: check the cash by hand');
    const missed = lines.filter((l) => l.status === 'not-counted').map((l) => l.tender);
    if (missed.length) flags.push(`Not counted: ${missed.join(', ')}`);

    let status;
    if (closes.length === 0) status = readDates.has(night.date) ? 'not-closed' : 'not-read';
    else if (rows.mixedLevels || rows.unmapped.length || flags.some((f) => f.startsWith('Cash float unknown') || f.startsWith('Money was taken out'))) status = 'check';
    // A night whose only gap is something nobody counted is a night to look at, not money over or short.
    else status = lines.every((l) => l.status === 'ok' || l.status === 'bank-only') ? 'ok' : lines.every((l) => ['ok', 'bank-only', 'not-counted'].includes(l.status)) ? 'check' : 'variance';

    const bankState = takings ? (takings.days[night.date] ?? (closes.length ? 'matched' : null)) : null;
    const varianceCents = lines.reduce((t, l) => t + (l.status === 'short' || l.status === 'over' ? l.varianceCents : 0), 0);
    return { date: night.date, status, lines, varianceCents, flags, bank: bankState, proven: status === 'ok' && bankState === 'matched' };
  });

  // A night with no close, followed by a close that holds about two nights of takings, was closed with the next night (the till was closed
  // once for both days). Its sales are in that close, so the night is not a missing one. Told from the takings: at least one and a half
  // times the usual closed night here, with three or more other nights to say what usual is.
  const took = (n) => n.lines.reduce((t, l) => t + (l.tillCents ?? 0), 0);
  const shut = nights.filter((n) => !['not-closed', 'not-read'].includes(n.status));
  for (const n of nights) {
    if (n.status !== 'not-closed') continue;
    const next = shut.find((x) => x.date === addDays(n.date, 1));
    const others = shut.filter((x) => x !== next).map(took).sort((a, b) => a - b);
    if (!next || others.length < 3) continue;
    const usual = others[Math.floor((others.length - 1) / 2)];
    if (usual > 0 && took(next) >= usual * 1.5) { n.status = 'with-next'; n.flags.push('Closed together with the next night'); next.flags.push('This close holds two nights of takings'); }
  }

  return {
    site, nights,
    bankLines: takings ? takings.lines : [],
    provenDays: nights.filter((n) => n.proven).length,
    varianceCents: nights.reduce((t, n) => t + n.varianceCents, 0),
    allProven: nights.length > 0 && nights.every((n) => n.proven),
  };
}
