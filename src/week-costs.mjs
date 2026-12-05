// What each day cost, from the bills and bank spending really recorded in a store's Xero file. Pure.
// A cost counts on the date of its bill (or of the bank line), before GST. Wages and super are left out:
// they come from the posted pay run, and counting Xero's wage lines too would count them twice.
// Nothing is spread or averaged: a monthly bill lands whole in the week it is dated.

import { documentLines } from './xero-audit.mjs';
import { xeroDay } from './xero.mjs';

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
// A payment to the tax office is GST or tax withheld leaving, whatever account it was coded to: the week already carries both.
// Money to the other Stax company is a loan between the two, not a cost, whatever account it sits in off the profit and loss.
const OTHER_STAX = /\bstax\b/i;
const notACost = (who) => TAX_OFFICE.test(who ?? '') || OTHER_STAX.test(who ?? '');
const TAX_OFFICE = /\b(ato|australian tax(ation)? office|tax office|deputy commissioner of taxation)\b/i;
// Running costs that cannot go away, by the name of the Xero account they are coded to.
const FIXED_ACCOUNT = /rent|lease|electric|power|\bgas\b|water|insurance|subscription|software|cleaning|accounting|bookkeep|advertis|marketing|bank fee|merchant|interest|\bhire\b|telephone|internet|waste|pest|licen[cs]e|council|rates|security|workcover/i;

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
    if (group === 'bank' && notACost(l.contact)) continue;
    const k = `${l.date}|${group}`;
    by.set(k, (by.get(k) ?? 0) + (group === 'gst' ? l.taxCents : l.debitCents));
  }
  return [...by].map(([k, netCents]) => ({ date: k.slice(0, 10), group: k.slice(11), netCents })).sort((a, b) => a.date.localeCompare(b.date) || a.group.localeCompare(b.group));
}

/**
 * Bills that are in Xero but not approved yet (Draft, or Awaiting approval), by who and day, before GST. Dext drops a supplier's invoice
 * into Xero as one of these, so it is an invoice that has arrived, never an estimate, but it is not in the books until it is approved.
 * For the week in progress only (owner, 5 Dec 2026: "How does xero have them in bills but you don't have them?").
 * @returns {Array<{ date, who, netCents, status: 'draft' | 'awaiting approval', group: 'cos' | 'other' | null }>}  group null: no account on the bill yet
 */
export function unapprovedBills({ bills = [], accounts = [], from }) {
  const kind = new Map(accounts.filter((a) => a.Code && GROUP[a.Type] && !PAYROLL.test(a.Name ?? '')).map((a) => [String(a.Code), GROUP[a.Type]]));
  const cents = (v) => Math.round(Number(v ?? 0) * 100), out = [];
  for (const b of bills) {
    if (b?.Type !== 'ACCPAY' || !['DRAFT', 'SUBMITTED'].includes(b.Status)) continue;
    const date = xeroDay(b.DateString ?? b.Date); if (!date || (from && date < from)) continue;
    const net = Number.isFinite(Number(b.SubTotal)) ? cents(b.SubTotal) : cents(b.Total) - cents(b.TotalTax);
    if (!Number.isInteger(net) || net === 0) continue;
    const groups = new Set((b.LineItems ?? []).map((l) => kind.get(String(l.AccountCode ?? ''))).filter(Boolean));
    out.push({ date, who: plainPayee(b.Contact?.Name ?? '').slice(0, 60) || 'No name in Xero', netCents: net, status: b.Status === 'DRAFT' ? 'draft' : 'awaiting approval', group: groups.size === 1 ? [...groups][0] : groups.has('cos') ? 'cos' : null });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || b.netCents - a.netCents);
}

/**
 * The same costs by who was paid, so a week's total can be opened up. Names and amounts only.
 * @returns {Array<{ date, group: 'cos' | 'other' | 'bank', who, netCents, fixedKind? }>}  fixedKind: coded to an account that is a fixed cost by its name
 */
export function costsByPayee({ invoices = [], creditNotes = [], moneyInAndOut = [], accounts = [] }) {
  const kind = new Map();
  for (const a of accounts) {
    if (!a.Code) continue;
    if (GROUP[a.Type] && !PAYROLL.test(a.Name ?? '')) kind.set(String(a.Code), { group: GROUP[a.Type], name: a.Name ?? '', fixedKind: GROUP[a.Type] === 'other' && FIXED_ACCOUNT.test(a.Name ?? '') });
    else if (OFF_PL.has(a.Type) && !ALREADY_COUNTED.test(a.Name ?? '') && !BETWEEN_STORES.test(a.Name ?? '')) kind.set(String(a.Code), { group: 'bank', name: a.Name ?? '' });
  }
  const by = new Map();
  for (const l of documentLines({ invoices, creditNotes, moneyInAndOut })) {
    const k = kind.get(l.accountCode);
    if (!k || !l.date || (k.group === 'bank' && (!['bill', 'spend money', 'supplier credit note'].includes(l.source) || notACost(l.contact)))) continue;
    // A bank line with no contact is named by the account it was coded to.
    const who = plainPayee(l.contact ?? k.name ?? '').slice(0, 60) || 'No name in Xero', key = `${l.date}|${k.group}${k.fixedKind ? '+' : ''}|${who}`;
    by.set(key, (by.get(key) ?? 0) + l.debitCents);
  }
  return [...by].filter(([, c]) => c !== 0).map(([key, netCents]) => { const [date, group, ...who] = key.split('|'); return { date, group: group.replace('+', ''), who: who.join('|'), netCents, ...(group.endsWith('+') ? { fixedKind: true } : {}) }; }).sort((a, b) => a.date.localeCompare(b.date) || b.netCents - a.netCents);
}

// Zaynn, 2 Dec 2026: fryer oil is weekly and cannot go away, so it is a fixed cost even though Xero holds it with food.
// Fixed whatever the pattern of payments: the fryer oil, card machine fees (never stock, whichever account they are coded to), and insurance and workers compensation cover (paid in uneven instalments).
const ALWAYS_FIXED = [/\bfatman\b/i, /\btyro\b/i, /\breturn to work\b/i, /\bwork ?cover\b/i, /\binsurance\b/i, /\bnrma\b/i, /\bland tax\b/i, /\brevenue ?sa\b/i, /\bcouncil\b/i, /\bcity of\b/i];
const ALWAYS_COS = [/coca.?cola|\bccep\b|\bmycca\b|\bcca\b/i];
const payeeKey = (who) => String(who ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** A payee's name as the owner knows it: no "[Direct Debit]" or company suffix, and Coca-Cola under one name. */
export function plainPayee(name) {
  const s = String(name ?? '').replace(/\s*\[(direct debit|bpay|eftpos|card|osko|transfer)\]\s*/gi, ' ').replace(/\s+/g, ' ').trim();
  if (/coca.?cola|\bccep\b|\bmycca\b|\bcca\b/i.test(s)) return 'Coca-Cola (CCA)';
  return s.replace(/\s+(australia\s+)?pty\.?\s+(ltd|limited)\.?$/i, '').trim() || s;
}

const yearBack = (today) => new Date(Date.parse(`${today}T00:00:00Z`) - 365 * 86400000).toISOString().slice(0, 10);

/**
 * Who is paid regularly and for a steady amount (or regularly for a fixed kind of cost): a payee with running costs or bank payments dated in at least four different
 * months of the last year (or four different weeks of the last ten), where most payments sit within a quarter of the usual one.
 * A lease, a loan repayment, a subscription. A shop bought from often for different amounts each time is not one of these.
 * @returns {string[]} payee keys (lower case, letters and digits)
 */
export function regularPayees({ invoices = [], creditNotes = [], moneyInAndOut = [], accounts = [], today, minMonths = 4, payees = null }) {
  const recent = new Date(Date.parse(`${today}T00:00:00Z`) - 70 * 86400000).toISOString().slice(0, 10), from = yearBack(today);
  const seen = new Map();
  for (const p of payees ?? costsByPayee({ invoices, creditNotes, moneyInAndOut, accounts })) {
    if (p.group === 'cos' || p.netCents <= 0 || p.date < from) continue;
    const s = seen.get(payeeKey(p.who)) ?? { months: new Set(), weeks: new Set(), byDay: new Map(), kindMonths: new Set() };
    seen.set(payeeKey(p.who), s);
    s.months.add(p.date.slice(0, 7));
    if (p.fixedKind) s.kindMonths.add(p.date.slice(0, 7));
    s.byDay.set(p.date, (s.byDay.get(p.date) ?? 0) + p.netCents);
    if (p.date >= recent) s.weeks.add(Math.floor(Date.parse(`${p.date}T00:00:00Z`) / (7 * 86400000)));
  }
  const steady = (s) => { const v = [...s.byDay.values()].sort((x, y) => x - y), mid = v[Math.floor(v.length / 2)]; return v.filter((x) => Math.abs(x - mid) <= mid * 0.25).length >= v.length * 0.6; };
  // Or coded to a fixed kind of account (rent, power, insurance, repairs under contract) in at least three different months: a one-off job is not fixed.
  return [...seen].filter(([, s]) => ((s.months.size >= minMonths || s.weeks.size >= 4) && steady(s)) || s.kindMonths.size >= Math.min(3, minMonths)).map(([k]) => k).sort();
}

/** Payees whose spend is mostly food, drinks and packaging: all of their running costs count as COGS, whichever account a line was coded to. */
export function cosHeavyPayees(payees) {
  const by = new Map();
  for (const p of payees) { if (p.group === 'bank') continue; const t = by.get(payeeKey(p.who)) ?? { cos: 0, other: 0 }; t[p.group] += p.netCents; by.set(payeeKey(p.who), t); }
  return [...by].filter(([, t]) => t.cos > t.other && t.other !== 0).map(([k]) => k).sort();
}

/** Which of the three piles a payee's line belongs to: 'cos', 'fixed' or 'extras'. */
export function pileOf(group, who, regular, { fixedKind = false, cosHeavy = null } = {}) {
  if (ALWAYS_FIXED.some((r) => r.test(who ?? ''))) return 'fixed';
  // Drinks are stock, however steadily the direct debit comes out and whichever account a line was coded to (Zaynn, 4 Dec 2026).
  if (ALWAYS_COS.some((r) => r.test(who ?? ''))) return 'cos';
  // Paying the other store back for what it bought is never a fixed cost: it moves with what was bought.
  if (OTHER_STAX.test(who ?? '')) return group === 'cos' ? 'cos' : 'extras';
  if (group === 'cos' || (group === 'other' && cosHeavy?.has(payeeKey(who)))) return 'cos';
  return regular.has(payeeKey(who)) ? 'fixed' : 'extras';
}

/**
 * Every fixed cost with its weekly share, from a year of payees, for anyone still being paid in the last hundred days.
 * Each payment covers the time until the next one, so the share is what was paid over the time those payments span:
 * - paid across most of the year (46 weeks or more from first to last): the year's total over 52 weeks;
 * - a shorter history: the payments before the latest, over the weeks from the first to the latest (a monthly bill comes out at a month's worth over a month);
 * - one payment, or a payment more than three times the usual one (a whole year billed at once): spread over 52 weeks.
 * Dividing a short history's total by a flat thirteen weeks made a yearly premium look weekly (found 4 Dec 2026).
 * @returns {Array<{ who, cents, paid, yearCents }>} biggest first; paid is how many pay days, yearCents what they add up to
 */
export function fixedShare({ payees, regular, cosHeavy = [], today }) {
  const reg = new Set(regular), heavy = new Set(cosHeavy), from = yearBack(today), live = new Date(Date.parse(`${today}T00:00:00Z`) - 100 * 86400000).toISOString().slice(0, 10);
  const by = new Map();
  for (const p of payees) {
    if (p.date < from || p.date > today || pileOf(p.group, p.who, reg, { fixedKind: p.fixedKind, cosHeavy: heavy }) !== 'fixed') continue;
    const days = by.get(p.who) ?? new Map();
    days.set(p.date, (days.get(p.date) ?? 0) + p.netCents);
    by.set(p.who, days);
  }
  const WEEK = 7 * 86400000, YEAR = 365 / 7, at = (d) => Date.parse(`${d}T00:00:00Z`);
  const weekly = (days) => {
    const all = [...days].filter(([, c]) => c > 0).sort((x, y) => x[0].localeCompare(y[0]));
    if (!all.length) return 0;
    const sorted = all.map(([, c]) => c).sort((x, y) => x - y), usual = sorted[Math.floor((sorted.length - 1) / 2)];
    const lumps = all.length >= 3 ? all.filter(([, c]) => c > usual * 3) : [], rest = all.filter((x) => !lumps.includes(x));
    const sum = (list) => list.reduce((t, [, c]) => t + c, 0);
    let share = sum(lumps) / YEAR;
    if (rest.length === 1) share += rest[0][1] / YEAR;
    else if (rest.length > 1) {
      const span = (at(rest[rest.length - 1][0]) - at(rest[0][0])) / WEEK;
      share += span >= 46 ? sum(rest) / YEAR : (sum(rest) - rest[rest.length - 1][1]) / Math.max(span, 1);
    }
    return Math.round(share);
  };
  return [...by].map(([who, days]) => ({ who, days, last: [...days.keys()].sort().pop(), yearCents: [...days.values()].reduce((t, c) => t + c, 0) }))
    .filter((x) => x.last >= live && x.yearCents > 0)
    .map(({ who, days, yearCents }) => ({ who, cents: weekly(days), paid: days.size, yearCents })).filter((x) => x.cents > 0).sort((a, b) => b.cents - a.cents);
}
