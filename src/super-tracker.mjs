// Tracks the super owed from each posted pay run against its deadline and against the money that left the bank.
// Payday Super (from 1 July 2026): super must reach the fund within 7 business days after pay day.
// Paying it is not something Books can do: Xero has no way for outside software to send a super payment, and
// Xero's own auto super asks an authorised person for a code sent to their phone. So Books watches and warns.
// Pure: no reads, no writes.

import { addBusinessDays, isBusinessDay, superDeadline } from './business-days.mjs';
import { assertCents } from './money.mjs';

const utc = (s) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
const dollars = (cents) => `$${(cents / 100).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const addDays = (s, n) => new Date(utc(s) + n * 86400000).toISOString().slice(0, 10);

/** `count` business days before a day. */
export function businessDaysBefore(iso, count, holidays = []) {
  let day = iso;
  for (let left = count; left > 0;) { day = addDays(day, -1); if (isBusinessDay(day, holidays)) left -= 1; }
  return day;
}

/**
 * @param {object} o
 * @param {Array} o.runs       posted pay runs: [{ id, payDay, superCents }]
 * @param {Array} o.payments   super payments seen leaving the bank: [{ date, cents, ref? }]
 * @param {string} o.today
 * @param {string[]} [o.holidays]
 * @param {number} [o.clearingDays]  business days a payment takes to reach the funds (the clearing house's own time)
 * @param {number|null} [o.owedCents]  the balance of Xero's super payable account today (what Xero's own books say is still owed), or null if not read
 * @returns {{ runs: Array, unmatchedPayments: Array, owingCents: number, nextDue: object|null, alerts: Array }}
 */
export function trackSuper({ runs, payments = [], today, holidays = [], clearingDays = 3, owedCents = null }) {
  const open = runs.filter((r) => assertCents(r.superCents, 'super') > 0).sort((a, b) => a.payDay.localeCompare(b.payDay) || a.id.localeCompare(b.id)).map((r) => ({ ...r, sentOn: null }));
  const unmatched = [];
  for (const pay of [...payments].sort((a, b) => a.date.localeCompare(b.date))) {
    assertCents(pay.cents, 'super payment');
    const waiting = open.filter((r) => !r.sentOn && r.payDay <= pay.date);
    // One payment for one pay run, or one payment covering the oldest few together.
    const single = waiting.find((r) => r.superCents === pay.cents);
    if (single) { single.sentOn = pay.date; continue; }
    let sum = 0;
    const batch = [];
    for (const r of waiting) { sum += r.superCents; batch.push(r); if (sum >= pay.cents) break; }
    if (sum === pay.cents && batch.length > 1) for (const r of batch) r.sentOn = pay.date;
    else unmatched.push(pay);
  }

  // "Late" needs proof that Books can see super payments at all: a payment dated on or after that pay day that
  // did not cover it. A pay run with no payment seen since is "unseen": Books cannot tell, so it does not accuse.
  const lastSeen = payments.reduce((latest, p) => (p.date > latest ? p.date : latest), '');
  const alerts = [];
  const out = open.map((r) => {
    const dueOn = addBusinessDays(r.payDay, 7, holidays);
    const sendBy = businessDaysBefore(dueOn, clearingDays, holidays);
    if (r.sentOn) {
      const arrives = addBusinessDays(r.sentOn, clearingDays, holidays);
      const status = arrives <= dueOn ? 'sent' : 'sent-late';
      if (status === 'sent-late') alerts.push({ code: 'super-late', level: 'crit', runId: r.id, cents: r.superCents, message: `Super for the ${r.payDay} pay run left the bank on ${r.sentOn}, too late to reach the funds by ${dueOn}.` });
      return { id: r.id, payDay: r.payDay, superCents: r.superCents, dueOn, sendBy, sentOn: r.sentOn, status, daysLeft: 0 };
    }
    const d = superDeadline({ payDay: r.payDay, today, holidays });
    const status = d.status === 'late' ? (lastSeen >= r.payDay ? 'late' : 'unseen') : today > sendBy ? 'urgent' : today >= businessDaysBefore(sendBy, 1, holidays) ? 'due' : 'waiting';
    return { id: r.id, payDay: r.payDay, superCents: r.superCents, dueOn, sendBy, sentOn: null, status, daysLeft: d.daysLeft };
  });

  // Xero's own books settle the unseen ones where they can: the super payable balance is what Xero says is still
  // owed. If it is no more than the pay runs not yet due, the older ones were paid, however Xero recorded it.
  // The same goes for one Books called late because a payment it saw did not match: the balance is the last word.
  const unseen = out.filter((r) => r.status === 'unseen' || r.status === 'late');
  const sumOf = (list) => list.reduce((t, r) => t + r.superCents, 0);
  let overdueInXeroCents = null;
  if (owedCents !== null) {
    overdueInXeroCents = Math.max(0, assertCents(owedCents, 'super owed') - sumOf(out.filter((r) => ['urgent', 'due', 'waiting'].includes(r.status))));
    // Newest first: whatever is owed beyond the pay runs not yet due belongs to the newest overdue ones.
    let left = overdueInXeroCents;
    for (const r of [...unseen].reverse()) {
      if (left <= 0) r.status = 'paid-in-xero';
      left -= r.superCents;
    }
  }
  const stillUnseen = out.filter((r) => r.status === 'unseen');
  for (const r of out) {
    if (r.status === 'late') alerts.push({ code: 'super-late', level: 'crit', runId: r.id, cents: r.superCents, message: `Super for the ${r.payDay} pay run was due in the funds by ${r.dueOn} and no payment has been seen.` });
    else if (r.status === 'urgent') alerts.push({ code: 'super-urgent', level: 'crit', runId: r.id, cents: r.superCents, message: `Super for the ${r.payDay} pay run must be in the funds by ${r.dueOn}. Approve it in Xero today: payments take about ${clearingDays} business days to arrive.` });
    else if (r.status === 'due') alerts.push({ code: 'super-due', level: 'warn', runId: r.id, cents: r.superCents, message: `Approve super for the ${r.payDay} pay run in Xero by ${r.sendBy} so it reaches the funds by ${r.dueOn}.` });
  }
  if (stillUnseen.length) {
    const n = stillUnseen.length;
    const runsText = `${n} pay run${n === 1 ? '' : 's'} (${stillUnseen[0].payDay}${n > 1 ? ` to ${stillUnseen[n - 1].payDay}` : ''})`;
    const since = lastSeen ? `since ${lastSeen}` : 'at all';
    if (overdueInXeroCents !== null && overdueInXeroCents > 0) alerts.push({ code: 'super-owing-in-xero', level: 'warn', cents: overdueInXeroCents, message: `Xero's super payable account shows ${dollars(overdueInXeroCents)} owed beyond the pay runs not yet due, which reaches back over ${runsText}. Books has seen no super payment in Xero ${since}. Either that super is unpaid, or the payments have not been reconciled in Xero yet.` });
    else if (overdueInXeroCents === null) alerts.push({ code: 'super-not-seen', level: 'warn', cents: sumOf(stillUnseen), message: `Books has seen no super payment in Xero ${since}, so it cannot tell whether super for ${runsText} was paid. This is about how the payments are recorded in Xero, not proof that super is unpaid.` });
  }
  // A payment that fits no pay run is a question only while Xero still shows super overdue: a lump that clears the balance explains itself.
  if (overdueInXeroCents !== 0) for (const p of unmatched) alerts.push({ code: 'super-payment-unmatched', level: 'warn', cents: p.cents, message: `A super payment on ${p.date} does not equal any pay run's super, alone or together.` });

  const unpaid = out.filter((r) => !r.sentOn && r.status !== 'paid-in-xero');
  return { runs: out, unmatchedPayments: unmatched, owingCents: sumOf(unpaid), nextDue: unpaid[0] ?? null, alerts, lastPaymentSeen: lastSeen || null, owedInXeroCents: owedCents, unseen: stillUnseen.length };
}

/**
 * Super payments out of the bank, picked from Xero's spend-money lines coded to the super liability account.
 * @param {Array} transactions  from xero.moneyInAndOut
 * @param {string[]} liabilityCodes  the account codes Xero payroll posts super owed to
 */
export function superPaymentsFromXero(transactions, liabilityCodes, { toCents, toDay }) {
  const codes = new Set(liabilityCodes.map(String));
  const out = [];
  for (const t of transactions ?? []) {
    if (!String(t.Type ?? '').startsWith('SPEND') || t.Status === 'DELETED' || t.Status === 'VOIDED') continue;
    const cents = (t.LineItems ?? []).filter((l) => codes.has(String(l.AccountCode))).reduce((sum, l) => sum + (toCents(l.LineAmount) ?? 0), 0);
    if (cents > 0) out.push({ date: toDay(t.Date), cents, ref: String(t.Reference ?? '') });
  }
  return out;
}
