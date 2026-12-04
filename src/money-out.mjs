// What each store is known to owe and when, from real figures only: the unpaid bills in Xero, the next pay
// run, the super for each posted pay run, and the activity statement working. Pure. Nothing here is a
// forecast: there are no expected sales and no guessed bills, so it is money going out, not a cash balance.

import { xeroDay, figureCents } from './xero.mjs';

const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const nice = (date) => (/^\d{4}-\d{2}-\d{2}$/.test(date ?? '') ? new Date(`${date}T00:00:00Z`).toLocaleDateString('en-AU', { timeZone: 'UTC', day: 'numeric', month: 'short' }) : date);
const monday = (date) => addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));

/**
 * @param {object} o
 * @param {string} o.today
 * @param {Array|null} o.bills        Invoices as Xero returns them, or null when not read
 * @param {object|null} o.payroll     one store from payrollSnapshot().stores, or null
 * @param {Array|null} o.bas          the BAS page's periods for the store ([last, current]), or null
 * @param {number} [o.weeks]
 * @returns {{ items: Array, weeks: Array, totalCents: number, overdueCents: number, missing: string[] }}
 *   item: { date, kind: 'bills'|'pay'|'super'|'bas', what, detail, cents, overdue, firm }
 *   firm false = a figure still moving (a period not finished)
 */
export function moneyOut({ today, bills = null, payroll = null, bas = null, weeks = 13, superPaidTo = '2026-12-04' }) {
  const items = [], missing = [];

  if (!bills) missing.push('the unpaid bills in Xero');
  else {
    const byWeek = new Map();
    let overdue = 0, overdueN = 0, undated = 0, undatedN = 0, tax = 0, taxN = 0;
    for (const b of bills) {
      if (b?.Type !== 'ACCPAY' || b.Status !== 'AUTHORISED') continue;
      const cents = figureCents(b.AmountDue);
      if (!Number.isInteger(cents) || cents <= 0) continue;
      const due = xeroDay(b.DueDateString ?? b.DueDate);
      // Tax office bills past their date are owing under a payment plan the owner arranges (4 Dec 2026): one line, apart from the suppliers.
      if (due && due < today && /\b(ato|australian tax(ation)? office|tax office)\b/i.test(b.Contact?.Name ?? '')) { tax += cents; taxN += 1; continue; }
      if (!due) { undated += cents; undatedN += 1; } else if (due < today) { overdue += cents; overdueN += 1; } else {
        const w = byWeek.get(monday(due)) ?? { cents: 0, n: 0 };
        w.cents += cents; w.n += 1; byWeek.set(monday(due), w);
      }
    }
    const n = (count) => `${count} supplier bill${count === 1 ? '' : 's'}`;
    if (overdueN) items.push({ date: today, kind: 'bills', what: `${n(overdueN)} past their due date`, detail: 'Approved in Xero and not paid.', cents: overdue, overdue: true, firm: true });
    if (taxN) items.push({ date: today, kind: 'tax', what: `Tax office, ${taxN} bill${taxN === 1 ? '' : 's'} owing`, detail: 'Owing, for a payment plan with the tax office.', cents: tax, overdue: false, firm: true, plan: true });
    if (undatedN) items.push({ date: today, kind: 'bills', what: `${n(undatedN)} with no due date in Xero`, detail: 'Approved in Xero and not paid.', cents: undated, overdue: false, firm: true });
    for (const [week, w] of byWeek) items.push({ date: week < today ? today : week, kind: 'bills', what: `${n(w.n)} due in the week of ${week}`, detail: 'Approved in Xero and not paid.', cents: w.cents, overdue: false, firm: true });
  }

  if (!payroll) missing.push('the pay runs');
  else {
    if (payroll.next?.payDay >= today && Number.isInteger(payroll.next.netCents)) items.push({ date: payroll.next.payDay, kind: 'pay', what: 'Wages for the next pay run', detail: `Draft pay run in Xero for ${payroll.next.staff ?? 'the'} staff. It can still change until it is posted.`, cents: payroll.next.netCents, overdue: false, firm: false });
    if (!payroll.super) missing.push('super');
    else for (const r of payroll.super.runs ?? []) {
      if (!['waiting', 'due', 'urgent', 'late', 'unseen'].includes(r.status) || !(r.superCents > 0)) continue;
      const late = r.dueOn < today;
      // Paid and waiting to be matched in Xero (owner, 4 Dec 2026): not money to send again.
      if (late && superPaidTo && r.dueOn <= superPaidTo) continue;
      // Two pay runs paid on the same day are one super payment to make.
      const twin = items.find((i) => i.kind === 'super' && i.payDay === r.payDay && i.overdue === late);
      if (twin) { twin.cents += r.superCents; continue; }
      items.push({ payDay: r.payDay, date: late ? today : r.sendBy && r.sendBy >= today ? r.sendBy : today, kind: 'super', what: `Super for the pay day of ${nice(r.payDay)}`, detail: late ? `Was due in the funds by ${nice(r.dueOn)} and Books has not seen it paid.` : `Due in the funds by ${nice(r.dueOn)}; send it by ${nice(r.sendBy)}.`, cents: r.superCents, overdue: late, firm: true });
    }
  }

  if (!bas?.length) missing.push('the activity statement');
  else for (const p of bas) {
    if (p.due < today || !(p.figures?.net > 0)) continue;
    items.push({ date: p.due, kind: 'bas', what: `Activity statement for ${nice(p.from)} to ${nice(p.to)}`, detail: `${p.open ? 'So far this period: it will grow until the period ends. ' : ''}GST less credits, plus tax withheld from wages${p.complete ? '' : '. Not complete: see the BAS page'}.`, cents: p.figures.net * 100, overdue: false, firm: !p.open && p.complete });
  }

  items.sort((a, b) => a.date.localeCompare(b.date) || b.cents - a.cents);
  const first = monday(today);
  const buckets = Array.from({ length: weeks }, (_, i) => ({ week: addDays(first, i * 7), cents: 0, items: 0 }));
  let later = 0;
  for (const it of items) { if (it.plan) continue; /* a payment plan has no week yet */ const i = Math.floor((Date.parse(`${monday(it.date)}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / (7 * 86400000)); if (i >= 0 && i < weeks) { buckets[i].cents += it.cents; buckets[i].items += 1; } else later += it.cents; }
  return { items, weeks: buckets, laterCents: later, totalCents: items.reduce((t, i) => t + i.cents, 0), overdueCents: items.filter((i) => i.overdue).reduce((t, i) => t + i.cents, 0), missing };
}
