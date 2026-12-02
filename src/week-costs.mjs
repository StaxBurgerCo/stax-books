// What each day cost, from the bills and bank spending really recorded in a store's Xero file. Pure.
// A cost counts on the date of its bill (or of the bank line), before GST. Wages and super are left out:
// they come from the posted pay run, and counting Xero's wage lines too would count them twice.
// Nothing is spread or averaged: a monthly bill lands whole in the week it is dated.

import { documentLines } from './xero-audit.mjs';

const GROUP = { DIRECTCOSTS: 'cos', EXPENSE: 'other', OVERHEADS: 'other' };
const PAYROLL = /wage|salar|payroll|super/i;

/**
 * @returns {Array<{ date, group: 'cos' | 'other', netCents }>} one row per day and group, oldest first
 *   cos: accounts Xero holds as direct costs (food, drinks, packaging). other: every other running cost.
 */
export function dailyCosts({ invoices = [], creditNotes = [], moneyInAndOut = [], accounts = [] }) {
  const groupOf = new Map();
  for (const a of accounts) if (a.Code && GROUP[a.Type] && !PAYROLL.test(a.Name ?? '')) groupOf.set(String(a.Code), GROUP[a.Type]);
  const by = new Map();
  for (const l of documentLines({ invoices, creditNotes, moneyInAndOut })) {
    const group = groupOf.get(l.accountCode);
    if (!group || !l.date) continue;
    const k = `${l.date}|${group}`;
    by.set(k, (by.get(k) ?? 0) + l.debitCents);
  }
  return [...by].map(([k, netCents]) => ({ date: k.slice(0, 10), group: k.slice(11), netCents })).sort((a, b) => a.date.localeCompare(b.date) || a.group.localeCompare(b.group));
}
