// Till to bank, from real figures only. The sales money each store's Xero file records as received
// (one bank line per deposit, coded to a "Sales - Tyro / Loke / Cash / ..." account) is set against the
// card total staff closed the till with each night. Pure: figures in, result out.
//
// Only card (Tyro) days are matched, and only by the exact amount: a night's card total is proven when a
// card deposit of the same amount landed in the following days. No settlement rule is assumed. Loke, the
// delivery apps and cash are paid in batches, net of fees or when someone banks them, so a night cannot
// be tied to one deposit: for those the result only says what has been banked, and proves nothing.

import { xeroDay, figureCents } from './xero.mjs';
import { nightlyReport } from './nightly-close.mjs';

const TENDER_OF_ACCOUNT = [[/tyro|eftpos|card/i, 'eftpos'], [/loke/i, 'loke'], [/uber/i, 'uber'], [/door\s*dash/i, 'doordash'], [/menulog/i, 'menulog'], [/cash/i, 'cash']];
const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/**
 * The sales deposits in Xero's bank lines. No bank account details are kept: a day, a way of paying and an amount.
 * @param {Array} bankTransactions  as Xero returns them
 * @param {Array} accounts          Xero's chart, to read each line's account name
 * @returns {Array<{ id, date, tender, amountCents, reconciled }>}
 */
export function salesDeposits(bankTransactions = [], accounts = []) {
  const tenderByCode = new Map();
  for (const a of accounts) {
    if (!/^sales\b/i.test(String(a.Name ?? '').trim()) || !a.Code) continue;
    const tender = TENDER_OF_ACCOUNT.find(([re]) => re.test(a.Name))?.[1];
    if (tender) tenderByCode.set(String(a.Code), tender);
  }
  const out = [];
  for (const t of bankTransactions) {
    if (t?.Type !== 'RECEIVE' || t.Status !== 'AUTHORISED') continue;
    const date = xeroDay(t.DateString ?? t.Date);
    const inc = t.LineAmountTypes !== 'Exclusive';
    (t.LineItems ?? []).forEach((l, i) => {
      const tender = tenderByCode.get(String(l.AccountCode ?? ''));
      const line = figureCents(l.LineAmount), tax = figureCents(l.TaxAmount) ?? 0;
      if (!tender || !date || !Number.isInteger(line)) return;
      out.push({ id: `${t.BankTransactionID}#${i}`, date, tender, amountCents: inc ? line : line + tax, reconciled: t.IsReconciled === true });
    });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
}

/**
 * @param {object} o
 * @param {Array} o.feeds       the store's nightly close feeds
 * @param {Array} o.deposits    from salesDeposits
 * @param {string} o.today
 * @param {number} [o.days]     how many trading days back to look
 * @param {number} [o.within]   a card deposit must land within this many days after the night
 * @returns {{ nights: Array, matched, waiting, notFound, outCents, bankedTo: string|null, extra: Array, others: Array }}
 *   night: { date, cardCents, status: 'matched' | 'waiting' | 'not-found', bankedOn }
 *   bankedTo: the newest card deposit Xero holds: nights after it are waiting on Xero, not missing
 *   extra: card deposits in the same span that no night explains
 *   others: [{ tender, deposits, bankedCents, tillCents }] for the same span, shown and never matched
 */
export function tillToBank({ feeds = [], deposits = [], today, days = 28, within = 7 }) {
  const dates = Array.from({ length: days }, (_, i) => addDays(today, i - days));
  const report = feeds.length ? nightlyReport({ feeds, dates, today }) : { nights: [] };
  const cards = deposits.filter((d) => d.tender === 'eftpos');
  const bankedTo = cards.length ? cards[cards.length - 1].date : null;
  const used = new Set(), nights = [], tillBy = new Map();
  for (const n of report.nights) {
    if (['not-closed', 'not-read', 'with-next'].includes(n.status)) continue;
    for (const l of n.lines) if (l.tender !== 'eftpos') tillBy.set(l.tender, (tillBy.get(l.tender) ?? 0) + (l.countedCents ?? l.tillCents ?? 0));
    const card = n.lines.find((l) => l.tender === 'eftpos');
    const cardCents = card ? card.countedCents ?? card.tillCents : null;
    if (!cardCents) continue;
    // The same night's deposit can be dated the night itself only if the bank dated it so: look from the night on.
    const hit = cards.find((d) => !used.has(d.id) && d.amountCents === cardCents && d.date >= n.date && d.date <= addDays(n.date, within));
    if (hit) used.add(hit.id);
    // A night newer than the last deposit Xero holds, or still inside the wait, is not missing: Xero is behind.
    const waiting = !hit && (!bankedTo || addDays(n.date, within) > bankedTo);
    nights.push({ date: n.date, cardCents, status: hit ? 'matched' : waiting ? 'waiting' : 'not-found', bankedOn: hit?.date ?? null });
  }
  // Two nights next to each other can reach the bank as one deposit: try their sum before calling either not found.
  for (let i = 0; i + 1 < nights.length; i += 1) {
    const a = nights[i], b = nights[i + 1];
    if (a.status === 'matched' || b.status === 'matched' || addDays(a.date, 1) !== b.date) continue;
    const hit = cards.find((d) => !used.has(d.id) && d.amountCents === a.cardCents + b.cardCents && d.date >= a.date && d.date <= addDays(b.date, within));
    if (hit) { used.add(hit.id); for (const n of [a, b]) { n.status = 'matched'; n.bankedOn = hit.date; n.together = true; } continue; }
    // Or as two deposits that split the two nights at a different minute than the till did: the pair adds up to the same money.
    const open = cards.filter((d) => !used.has(d.id) && d.date >= a.date && d.date <= addDays(b.date, within));
    let pair = null;
    for (let x = 0; x < open.length && !pair; x += 1) for (let y = x + 1; y < open.length; y += 1) if (open[x].amountCents + open[y].amountCents === a.cardCents + b.cardCents) { pair = [open[x], open[y]]; break; }
    if (!pair) continue;
    for (const d of pair) used.add(d.id);
    a.status = 'matched'; a.bankedOn = pair[0].date; a.together = true;
    b.status = 'matched'; b.bankedOn = pair[1].date; b.together = true;
  }
  const first = nights[0]?.date ?? dates[0];
  const extra = cards.filter((d) => !used.has(d.id) && d.date > first && d.date <= (nights.filter((n) => n.status !== 'waiting').pop()?.date ?? first)).map((d) => ({ date: d.date, amountCents: d.amountCents }));
  const others = [...new Set([...tillBy.keys(), ...deposits.filter((d) => d.tender !== 'eftpos' && d.date >= first).map((d) => d.tender)])].sort().map((tender) => {
    const rows = deposits.filter((d) => d.tender === tender && d.date >= first);
    return { tender, deposits: rows.length, bankedCents: rows.reduce((t, d) => t + d.amountCents, 0), tillCents: tillBy.get(tender) ?? 0 };
  });
  const count = (s) => nights.filter((n) => n.status === s).length;
  return { nights, matched: count('matched'), waiting: count('waiting'), notFound: count('not-found'), outCents: nights.filter((n) => n.status === 'not-found').reduce((t, n) => t + n.cardCents, 0), bankedTo, extra, others };
}
