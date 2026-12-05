// Books beside Dext (owner, 5 Dec 2026: is there a smoother and cheaper way than Dext?). Before anything changes, every bill Books
// would enter is laid beside the bill that is really in the store's Xero (entered by Dext or a person): total, GST, date and the amount
// on each account. Look-only and pure: nothing is entered, and nothing here decides anything. It only keeps score.

import { xeroBillOf } from './xero-history.mjs';
import { formatCents } from './money.mjs';

const flat = (v) => String(v ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase();

/** What Books would put on each account for one bill, before GST where the lines are before GST. Null when a line has no single account. */
function booksAccounts(bill) {
  const by = {};
  for (const l of (bill?.lines ?? []).filter((x) => Number.isInteger(x.lineCents) && x.lineCents !== 0)) {
    const codes = l.account?.storeCodes ?? [];
    if (codes.length !== 1) return null;
    by[codes[0]] = (by[codes[0]] ?? 0) + l.lineCents;
  }
  return Object.keys(by).length ? by : null;
}

/**
 * @param {object} o { results: stored invoice results (rejudged), history: this store's Xero history, store, from: first day counted }
 * @returns {{ from, compared, same, sameMoney, differs: Array, notInXero: number, booksCould: number, booksCouldNot: number, rate: number|null, moneyRate: number|null }}
 *   compared: invoices Books read that Xero also holds. same: total, GST, date and accounts all equal. sameMoney: total and GST equal.
 *   booksCould: of those compared, the ones Books had ready to enter by itself (no question outstanding).
 */
export function booksAgainstXero({ results = [], history = null, store, from = null }) {
  const out = { from, compared: 0, same: 0, sameMoney: 0, differs: [], notInXero: 0, booksCould: 0, booksCouldNot: 0, rate: null, moneyRate: null };
  if (!history) return out;
  const seen = new Set();
  for (const r of results) {
    if (r?.kind !== 'invoice' || r.store !== store || !r.invoice?.number || !Number.isInteger(r.invoice.totalCents)) continue;
    const date = String(r.invoice.date ?? '').slice(0, 10);
    if (from && date < from) continue;
    const who = r.supplier?.name ?? r.decision?.supplier?.name ?? r.issuer?.name ?? 'Unknown', id = `${flat(who)}|${flat(r.invoice.number)}`;
    if (seen.has(id) || r.decision?.action === 'file') continue;
    seen.add(id);
    const x = xeroBillOf(r, history);
    if (!x) { out.notInXero += 1; continue; }
    out.compared += 1;
    const could = Boolean(r.bill && (r.bill.status === 'ready' || r.decision?.ready === true) && booksAccounts(r.bill));
    out[could ? 'booksCould' : 'booksCouldNot'] += 1;
    const diffs = [];
    if (x.totalCents !== r.invoice.totalCents) diffs.push({ field: 'total', books: formatCents(r.invoice.totalCents), xero: Number.isInteger(x.totalCents) ? formatCents(x.totalCents) : 'none' });
    const gst = Number.isInteger(r.invoice.gstCents) ? r.invoice.gstCents : null;
    if (gst !== null && Number.isInteger(x.taxCents) && x.taxCents !== gst) diffs.push({ field: 'GST', books: formatCents(gst), xero: formatCents(x.taxCents) });
    const money = !diffs.length;
    if (date && x.date && x.date !== date) diffs.push({ field: 'date', books: date, xero: x.date });
    // Accounts are compared only where both sides have them and state amounts on the same footing (before or including GST).
    const mine = booksAccounts(r.bill);
    if (mine && x.accounts && (r.bill.pricesIncludeGst === true) === (x.incGst === true)) {
      const codes = [...new Set([...Object.keys(mine), ...Object.keys(x.accounts)])].sort();
      const off = codes.filter((c) => (mine[c] ?? 0) !== (x.accounts[c] ?? 0));
      if (off.length) diffs.push({ field: 'account', books: codes.filter((c) => mine[c]).map((c) => `${c} ${formatCents(mine[c])}`).join(', '), xero: codes.filter((c) => x.accounts[c]).map((c) => `${c} ${formatCents(x.accounts[c])}`).join(', ') });
    } else if (mine && x.accounts) {
      const a = Object.keys(mine).sort().join(','), b = Object.keys(x.accounts).sort().join(',');
      if (a !== b) diffs.push({ field: 'account', books: a, xero: b });
    }
    if (money) out.sameMoney += 1;
    if (!diffs.length) out.same += 1;
    else if (out.differs.length < 40) out.differs.push({ who, ref: r.invoice.number, date, differs: diffs, booksReady: could });
  }
  if (out.compared) { out.rate = Math.round((out.same / out.compared) * 1000) / 10; out.moneyRate = Math.round((out.sameMoney / out.compared) * 1000) / 10; }
  return out;
}
