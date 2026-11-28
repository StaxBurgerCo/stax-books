// Tracks the super owed from each posted pay run against its deadline and against the money that left the bank.
// Payday Super (from 1 July 2026): super must reach the fund within 7 business days after pay day.
// Paying it is not something Books can do: Xero has no way for outside software to send a super payment, and
// Xero's own auto super asks an authorised person for a code sent to their phone. So Books watches and warns.
// Pure: no reads, no writes.

import { addBusinessDays, isBusinessDay, superDeadline } from './business-days.mjs';
import { assertCents } from './money.mjs';

const utc = (s) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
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
 * @returns {{ runs: Array, unmatchedPayments: Array, owingCents: number, nextDue: object|null, alerts: Array }}
 */
export function trackSuper({ runs, payments = [], today, holidays = [], clearingDays = 3 }) {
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
    const status = d.status === 'late' ? 'late' : today > sendBy ? 'urgent' : today >= businessDaysBefore(sendBy, 1, holidays) ? 'due' : 'waiting';
    if (status === 'late') alerts.push({ code: 'super-late', level: 'crit', runId: r.id, cents: r.superCents, message: `Super for the ${r.payDay} pay run was due in the funds by ${dueOn} and no payment has been seen.` });
    else if (status === 'urgent') alerts.push({ code: 'super-urgent', level: 'crit', runId: r.id, cents: r.superCents, message: `Super for the ${r.payDay} pay run must be in the funds by ${dueOn}. Approve it in Xero today: payments take about ${clearingDays} business days to arrive.` });
    else if (status === 'due') alerts.push({ code: 'super-due', level: 'warn', runId: r.id, cents: r.superCents, message: `Approve super for the ${r.payDay} pay run in Xero by ${sendBy} so it reaches the funds by ${dueOn}.` });
    return { id: r.id, payDay: r.payDay, superCents: r.superCents, dueOn, sendBy, sentOn: null, status, daysLeft: d.daysLeft };
  });
  for (const p of unmatched) alerts.push({ code: 'super-payment-unmatched', level: 'warn', cents: p.cents, message: `A super payment on ${p.date} does not equal any pay run's super, alone or together.` });

  const unpaid = out.filter((r) => !r.sentOn);
  return { runs: out, unmatchedPayments: unmatched, owingCents: unpaid.reduce((t, r) => t + r.superCents, 0), nextDue: unpaid[0] ?? null, alerts };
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
