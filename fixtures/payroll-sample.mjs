// Made-up payroll for two stores, in the shape the payroll job keeps (src/payroll-run.mjs), so the dashboard
// can draw its payroll block before Xero's payroll is linked. Names and numbers are invented.

import { trackSuper } from '../src/super-tracker.mjs';
import { leaveOwed } from '../src/leave-owed.mjs';

const utc = (s) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
const addDays = (s, n) => new Date(utc(s) + n * 86400000).toISOString().slice(0, 10);

export function samplePayroll(today = '2026-11-28') {
  const dow = new Date(utc(today)).getUTCDay();
  const nextTuesday = addDays(today, ((2 - dow + 7) % 7) || 7);
  const weekStart = addDays(nextTuesday, -8); // the Monday of the week being paid
  const store = (key, { staff, grossCents, held }) => {
    const totals = (g) => ({ headCount: staff, grossCents: g, taxCents: Math.round(g * 0.11), superCents: Math.round(g * 0.12), netCents: g - Math.round(g * 0.11) });
    const posted = [3, 2, 1].map((n, i) => { const g = Math.round(grossCents * [0.97, 1.02, 0.99][i]); return { id: `${key}-run-${n}`, periodStart: addDays(weekStart, -7 * n), periodEnd: addDays(weekStart, -7 * n + 6), paymentDate: addDays(nextTuesday, -7 * n), status: 'POSTED', state: 'posted', postedBy: 'books', superCents: totals(g).superCents, totals: totals(g), holds: [] }; });
    const next = { id: `${key}-run-0`, periodStart: weekStart, periodEnd: addDays(weekStart, 6), paymentDate: nextTuesday, status: 'DRAFT', superCents: totals(grossCents).superCents, totals: totals(grossCents), checkedAt: `${today}T00:30:00.000Z`,
      state: held ? 'held' : 'ready', waiting: null, notes: [], flags: held ? [] : [{ code: 'birthday-rate-soon', level: 'info', employeeId: `${key}-4`, message: `Person 4 has a birthday on ${addDays(today, 9)}. Their rate steps up from that day.` }],
      holds: held ? [{ code: 'first-pay', message: 'Person 14\'s first pay is always checked by a person.', employeeId: `${key}-14` }, { code: 'line-hours', message: 'Person 6: Xero has 21.50 hours on one pay item where Workforce has 20.50.', employeeId: `${key}-6` }] : [],
      ...(held ? {} : { readyAt: `${today}T00:30:00.000Z`, postAfter: `${today}T01:30:00.000Z` }) };
    const runs = Object.fromEntries([...posted, next].map((r) => [r.id, r]));
    // The two older pay runs' super has left the bank; last week's has not been approved yet.
    const superState = trackSuper({ runs: posted.map((r) => ({ id: r.id, payDay: r.paymentDate, superCents: r.superCents })), payments: posted.slice(0, 2).map((r) => ({ date: addDays(r.paymentDate, 1), cents: r.superCents })), today });
    const person = (n, basis, rateE4, annual, personal, weekly) => ({ employeeId: `${key}-${n}`, name: `Person ${n}`, status: 'ACTIVE', employmentBasis: basis, weeklyHoursE4: weekly, ordinaryRateE4: rateE4,
      balances: [{ name: 'Annual Leave', leaveTypeId: 'annual', hoursE4: annual, units: 'Hours' }, { name: 'Personal/Carer\'s Leave', leaveTypeId: 'personal', hoursE4: personal, units: 'Hours' }] });
    const leave = leaveOwed({ employees: [person(1, 'FULLTIME', 316500, 1124000, 412000, 380000), person(2, 'PARTTIME', 265500, 386000, 120000, 200000), ...(held ? [person(3, 'PARTTIME', 265500, 1710000, 60000, 200000)] : [])] });
    return { runs, salaryCents: {}, rates: {}, super: { ...superState, accountFound: true }, leave, leaveReadOn: today, checkedAt: `${today}T00:30:00.000Z`, error: null };
  };
  return { version: 1, sample: true, stores: { prospect: store('prospect', { staff: 16, grossCents: 1184400, held: false }), grove: store('grove', { staff: 14, grossCents: 1011150, held: true }) } };
}
