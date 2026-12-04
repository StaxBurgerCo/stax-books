// Which account each bank payee belongs to, worked out from how their bank lines have been coded in Xero. Pure.
// "Costco" coded to drinks nineteen times out of twenty is a rule Books can state; a payee split across
// accounts is shown as mixed and left for a person. Nothing here writes to Xero.

import { documentLines } from './xero-audit.mjs';
import { plainPayee } from './week-costs.mjs';

const KIND = { DIRECTCOSTS: 'Food, drinks, packaging', EXPENSE: 'Running cost', OVERHEADS: 'Running cost' };
const key = (name) => plainPayee(name).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * @param {object} o  { moneyInAndOut, accounts, minTimes = 3, sureShare = 90 }
 *   strays: lines from the last year where a payee with a usual account (7 in 10 lines or more) was coded somewhere else.
 * @returns {{ payees: Array<{ who, times, cents, lastDate, code, account, kind, share, sure, others: Array<{ code, account, times }> }>, sure: number, mixed: number, lines: number, sureLines: number }}
 *   one row per payee paid straight from the bank, biggest first. share is the whole percent of their lines on the main account.
 */
export function bankAllocation({ moneyInAndOut = [], accounts = [], minTimes = 3, sureShare = 90, mostlyShare = 70, today = null, strayDays = 365 }) {
  const recentFrom = today ? new Date(Date.parse(`${today}T00:00:00Z`) - strayDays * 86400000).toISOString().slice(0, 10) : null;
  const byCode = new Map(accounts.filter((a) => a.Code).map((a) => [String(a.Code), a]));
  const by = new Map();
  for (const l of documentLines({ moneyInAndOut })) {
    if (l.source !== 'spend money' || !l.date || !key(l.contact)) continue;
    const p = by.get(key(l.contact)) ?? { who: plainPayee(l.contact).slice(0, 60), times: 0, cents: 0, lastDate: l.date, codes: new Map(), recent: [] };
    by.set(key(l.contact), p);
    p.times += 1; p.cents += l.debitCents;
    if (l.date > p.lastDate) p.lastDate = l.date;
    p.codes.set(l.accountCode, (p.codes.get(l.accountCode) ?? 0) + 1);
    if (recentFrom && l.date >= recentFrom) p.recent.push({ date: l.date, code: l.accountCode, cents: l.debitCents });
  }
  const name = (code) => byCode.get(code)?.Name ?? code;
  // A settled payee's recent line that went somewhere else: most likely coded wrong.
  const strays = [];
  const payees = [...by.values()].map((p) => {
    const ranked = [...p.codes].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const [code, n] = ranked[0], share = Math.floor((n * 100) / p.times), type = byCode.get(code)?.Type;
    // Seven in ten lines on one account says where the payee belongs; the lines elsewhere are the ones to move in Xero.
    if (p.times >= minTimes && share >= mostlyShare) for (const r of p.recent) if (r.code !== code) strays.push({ who: p.who, date: r.date, cents: r.cents, account: name(r.code), usual: name(code) });
    return { who: p.who, times: p.times, cents: p.cents, lastDate: p.lastDate, code, account: name(code), kind: KIND[type] ?? 'Not a running cost', share,
      sure: p.times >= minTimes && share >= sureShare, few: p.times < minTimes,
      others: ranked.slice(1, 4).map(([c, times]) => ({ code: c, account: name(c), times })) };
  }).sort((a, b) => b.cents - a.cents || a.who.localeCompare(b.who));
  const lines = payees.reduce((t, p) => t + p.times, 0);
  strays.sort((a, b) => b.date.localeCompare(a.date));
  return { payees, strays, sure: payees.filter((p) => p.sure).length, mixed: payees.filter((p) => !p.sure && !p.few).length, lines, sureLines: payees.filter((p) => p.sure).reduce((t, p) => t + p.times, 0) };
}
