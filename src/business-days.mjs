// Business-day counting for the Payday Super deadline.
// Rule (from 1 July 2026): super must be received by the fund within 7 business days
// after pay day. Pay day is day 0. A new employee's first contribution gets 20.
// Dates are plain YYYY-MM-DD strings (Australia/Adelaide calendar dates); no clocks involved.

function parse(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso));
  if (!m) throw new Error(`Date must be YYYY-MM-DD, got "${iso}"`);
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.toISOString().slice(0, 10) !== iso) throw new Error(`Not a real date: "${iso}"`);
  return d;
}
const fmt = (d) => d.toISOString().slice(0, 10);

export function isBusinessDay(iso, holidays = []) {
  const day = parse(iso).getUTCDay();
  return day !== 0 && day !== 6 && !holidays.includes(iso);
}

export function addBusinessDays(iso, count, holidays = []) {
  if (!Number.isInteger(count) || count < 0) throw new Error('count must be a whole number, 0 or more');
  const d = parse(iso);
  let left = count;
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (isBusinessDay(fmt(d), holidays)) left -= 1;
  }
  return fmt(d);
}

export function businessDaysBetween(fromIso, toIso, holidays = []) {
  const from = parse(fromIso);
  const to = parse(toIso);
  if (to < from) return -businessDaysBetween(toIso, fromIso, holidays);
  let n = 0;
  const d = new Date(from);
  while (d < to) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (isBusinessDay(fmt(d), holidays)) n += 1;
  }
  return n;
}

/**
 * Where a super payment stands against its deadline.
 * status: 'paid' | 'ok' | 'warn' | 'urgent' | 'late'
 */
export function superDeadline({ payDay, today, firstContribution = false, receivedOn = null, holidays = [] }) {
  const allowed = firstContribution ? 20 : 7;
  const dueOn = addBusinessDays(payDay, allowed, holidays);
  if (receivedOn) {
    return { dueOn, status: receivedOn <= dueOn ? 'paid' : 'late', daysLeft: 0 };
  }
  if (today > dueOn) return { dueOn, status: 'late', daysLeft: -businessDaysBetween(dueOn, today, holidays) };
  const used = businessDaysBetween(payDay, today, holidays);
  const daysLeft = allowed - used;
  // Funds can take a few days to receive money, so warn early.
  const status = daysLeft <= 2 ? 'urgent' : used >= 2 ? 'warn' : 'ok';
  return { dueOn, status, daysLeft };
}
