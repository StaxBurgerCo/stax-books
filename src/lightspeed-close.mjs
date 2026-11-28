// Turns the Kitchen "books-feed" answer (the nightly till close staff record in Lightspeed) into the
// rows the takings checks use: what the till recorded (pos) and what staff counted (counted).
// Pure: figures in, rows out. Nothing here talks to Lightspeed.

import { assertCents } from './money.mjs';

// Lightspeed payment method name → the tender Books matches to the bank. Checked in order.
// The stores' real names, read 29 Nov 2026: App Payments, Cash, DoorDash, Loke, Tyro (both stores).
// "App Payments" is Loke too (Zaynn, 29 Nov 2026), so both are the one tender, paid into the income accounts.
const DEFAULT_TENDERS = [
  [/cash/i, 'cash'],
  [/uber/i, 'uber'],
  [/door\s*dash/i, 'doordash'],
  [/menulog/i, 'menulog'],
  [/loke|app\s*payments?/i, 'loke'],
  [/eftpos|card|visa|master|amex|tyro|credit|debit/i, 'eftpos'],
  [/online|web/i, 'online'],
];

const add = (values) => {
  const known = values.filter((v) => v !== null && v !== undefined);
  return known.length ? known.reduce((t, v) => t + assertCents(v, 'Till close amount'), 0) : null;
};

/**
 * @param {object} feed  { schema: 'stax-books-close', version: 1, site, date, closed, reconciliations: [...] }
 * @param {object} [options]
 * @param {Array}  [options.tenders]  extra [pattern, tender] pairs tried before the defaults
 * @returns {{ date, site, closed, pos: Array, counted: Array, unmapped: string[], notCounted: string[], levels: string[], mixedLevels: boolean }}
 *   pos:     [{ date, tender, grossCents }]
 *   counted: [{ date, tender, countedCents }]
 *   unmapped: payment method names Books does not recognise (kept under their own name, and flagged)
 *   notCounted: tenders the till recorded but nobody counted
 *   adjustments: { [tender]: { moneyInCents, moneyOutCents } } money put in or taken out at close (null = unknown).
 *     At Stax the cash "money in" is the float (Zaynn, 29 Nov 2026).
 *   mixedLevels: the day has closes at more than one level (whole store, per till, per person). Lightspeed
 *     does not say whether those overlap, so the sums may count the same money twice: treat the day as unproven.
 */
export function closeToRows(feed, { tenders = [] } = {}) {
  if (feed?.schema !== 'stax-books-close' || feed.version !== 1) throw new Error('Not a Books till-close feed this version understands.');
  const rules = [...tenders, ...DEFAULT_TENDERS];
  const recorded = new Map();
  const counted = new Map();
  const unmapped = new Set();
  const adjustments = new Map();

  for (const close of feed.reconciliations ?? []) {
    for (const method of close.payments ?? []) {
      const name = String(method.name ?? '').trim();
      let tender = rules.find(([pattern]) => pattern.test(name))?.[1];
      if (!tender) { tender = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'unknown'; unmapped.add(name || 'Unnamed'); }
      const parts = [method.sales, method.accounts, method.laybys];
      const rec = add(parts.map((p) => p?.recordedCents));
      const cnt = add(parts.map((p) => p?.countedCents));
      // Money put in or taken out of the till at close, per tender. Unknown stays null.
      const adj = adjustments.get(tender) ?? { moneyInCents: null, moneyOutCents: null };
      for (const key of ['moneyInCents', 'moneyOutCents']) if (method[key] !== null && method[key] !== undefined) adj[key] = (adj[key] ?? 0) + assertCents(method[key], 'Till adjustment');
      adjustments.set(tender, adj);
      if (rec !== null) recorded.set(tender, (recorded.get(tender) ?? 0) + rec);
      if (cnt !== null) counted.set(tender, (counted.get(tender) ?? 0) + cnt);
    }
  }

  const levels = [...new Set((feed.reconciliations ?? []).map((c) => c.level ?? 'unknown'))].sort();
  const date = feed.date;
  return {
    date, site: feed.site, closed: Boolean(feed.closed) && (feed.reconciliations ?? []).length > 0,
    pos: [...recorded].filter(([, cents]) => cents !== 0).map(([tender, grossCents]) => ({ date, tender, grossCents })),
    counted: [...counted].map(([tender, countedCents]) => ({ date, tender, countedCents })),
    unmapped: [...unmapped].sort(),
    notCounted: [...recorded.keys()].filter((t) => recorded.get(t) !== 0 && !counted.has(t)).sort(),
    levels, mixedLevels: levels.length > 1,
    adjustments: Object.fromEntries(adjustments),
  };
}
