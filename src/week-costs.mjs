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

// Money that leaves the bank without being a running cost: loan and finance repayments, drawings, equipment.
// Payments of GST, tax withheld, super and wages are left out because the week already carries those in full,
// and so are payments between the two Stax companies, which do not leave the business.
const OFF_PL = new Set(['CURRLIAB', 'LIABILITY', 'TERMLIAB', 'EQUITY', 'FIXED', 'NONCURRENT', 'CURRENT', 'PREPAYMENT', 'INVENTORY']);
const ALREADY_COUNTED = /gst|payg|withh|super|wage|payroll|integrated client|\bato\b|rounding|suspense|historical/i;
const BETWEEN_STORES = /\b(stax|prospect|golden grove)\b/i;

/**
 * @returns {Array<{ date, group: 'bank' | 'gst', netCents }>} one row per day and group, oldest first
 *   bank: bills and bank payments coded off the profit and loss. gst: the GST on that day's running costs.
 */
export function dailyBankOut({ invoices = [], creditNotes = [], moneyInAndOut = [], accounts = [] }) {
  const kind = new Map();
  for (const a of accounts) {
    if (!a.Code) continue;
    if (GROUP[a.Type] && !PAYROLL.test(a.Name ?? '')) kind.set(String(a.Code), 'gst');
    else if (OFF_PL.has(a.Type) && !ALREADY_COUNTED.test(a.Name ?? '') && !BETWEEN_STORES.test(a.Name ?? '')) kind.set(String(a.Code), 'bank');
  }
  const by = new Map();
  for (const l of documentLines({ invoices, creditNotes, moneyInAndOut })) {
    const group = kind.get(l.accountCode);
    // Only what goes out: bills, bank payments and the credits against them. Money received is not counted here.
    if (!group || !l.date || !['bill', 'spend money', 'supplier credit note'].includes(l.source)) continue;
    const k = `${l.date}|${group}`;
    by.set(k, (by.get(k) ?? 0) + (group === 'gst' ? l.taxCents : l.debitCents));
  }
  return [...by].map(([k, netCents]) => ({ date: k.slice(0, 10), group: k.slice(11), netCents })).sort((a, b) => a.date.localeCompare(b.date) || a.group.localeCompare(b.group));
}

/**
 * The same costs by who was paid, so a week's total can be opened up. Names and amounts only.
 * @returns {Array<{ date, group: 'cos' | 'other' | 'bank', who, netCents }>}
 */
export function costsByPayee({ invoices = [], creditNotes = [], moneyInAndOut = [], accounts = [] }) {
  const kind = new Map();
  for (const a of accounts) {
    if (!a.Code) continue;
    if (GROUP[a.Type] && !PAYROLL.test(a.Name ?? '')) kind.set(String(a.Code), { group: GROUP[a.Type], name: a.Name ?? '' });
    else if (OFF_PL.has(a.Type) && !ALREADY_COUNTED.test(a.Name ?? '') && !BETWEEN_STORES.test(a.Name ?? '')) kind.set(String(a.Code), { group: 'bank', name: a.Name ?? '' });
  }
  const by = new Map();
  for (const l of documentLines({ invoices, creditNotes, moneyInAndOut })) {
    const k = kind.get(l.accountCode);
    if (!k || !l.date || (k.group === 'bank' && !['bill', 'spend money', 'supplier credit note'].includes(l.source))) continue;
    // A bank line with no contact is named by the account it was coded to.
    const who = String(l.contact ?? k.name ?? '').trim().slice(0, 60) || 'No name in Xero', key = `${l.date}|${k.group}|${who}`;
    by.set(key, (by.get(key) ?? 0) + l.debitCents);
  }
  return [...by].filter(([, c]) => c !== 0).map(([key, netCents]) => { const [date, group, ...who] = key.split('|'); return { date, group, who: who.join('|'), netCents }; }).sort((a, b) => a.date.localeCompare(b.date) || b.netCents - a.netCents);
}
