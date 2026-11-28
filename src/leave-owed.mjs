// Leave owed to staff, from the balances Xero holds. The dollar figure is hours times the person's ordinary
// hourly rate, before any leave loading, and says so: it is a floor, not a forecast.
// Only annual leave is money owed on leaving. Personal (sick) leave is shown in hours only.
// Pure: no reads, no writes. `employees` are from leaveFromEmployee in src/xero-payroll.mjs.

import { amountCents } from './xero-payroll.mjs';

const kind = (name) => (/annual/i.test(name) ? 'annual' : /personal|sick|carer/i.test(name) ? 'personal' : /long service/i.test(name) ? 'longService' : 'other');
const hrs = (e4) => (e4 / 10000).toFixed(1);

/**
 * @param {object} o
 * @param {Array} o.employees
 * @param {number} [o.excessWeeks]  annual leave beyond this many weeks of ordinary hours is "excessive" under the award (8)
 */
export function leaveOwed({ employees, excessWeeks = 8 }) {
  const people = [];
  const flags = [];
  for (const e of employees) {
    if (e.status && e.status !== 'ACTIVE') continue;
    const sum = { annual: 0, personal: 0, longService: 0, other: 0 };
    for (const b of e.balances) if (/hour/i.test(b.units)) sum[kind(b.name)] += b.hoursE4;
    if (!sum.annual && !sum.personal && !sum.longService && !sum.other) continue;
    const annualCents = e.ordinaryRateE4 !== null && sum.annual > 0 ? amountCents(sum.annual, e.ordinaryRateE4) : sum.annual > 0 ? null : 0;
    people.push({ employeeId: e.employeeId, name: e.name, annualHours: sum.annual / 10000, personalHours: sum.personal / 10000, longServiceHours: sum.longService / 10000, annualCents });
    if (annualCents === null) flags.push({ code: 'leave-no-rate', level: 'warn', employeeId: e.employeeId, message: `${e.name} has ${hrs(sum.annual)} hours of annual leave but no ordinary rate in Xero, so it has no dollar figure.` });
    for (const [k, label] of [['annual', 'annual'], ['personal', 'personal']]) {
      if (sum[k] < 0) flags.push({ code: 'leave-negative', level: 'warn', employeeId: e.employeeId, message: `${e.name} has taken ${hrs(-sum[k])} more hours of ${label} leave than they have earned.` });
    }
    if (/casual/i.test(e.employmentBasis) && (sum.annual > 0 || sum.personal > 0)) flags.push({ code: 'leave-casual', level: 'warn', employeeId: e.employeeId, message: `${e.name} is casual in Xero but is building up leave. Casuals are paid a loading instead.` });
    if (e.weeklyHoursE4 && sum.annual > e.weeklyHoursE4 * excessWeeks) flags.push({ code: 'leave-excess', level: 'warn', employeeId: e.employeeId, message: `${e.name} has ${hrs(sum.annual)} hours of annual leave, more than ${excessWeeks} weeks. The award lets you direct some of it to be taken.` });
  }
  people.sort((a, b) => (b.annualCents ?? 0) - (a.annualCents ?? 0));
  return {
    people, flags,
    annualHours: people.reduce((t, p) => t + p.annualHours, 0),
    annualCents: people.reduce((t, p) => t + (p.annualCents ?? 0), 0),
    complete: people.every((p) => p.annualCents !== null), // false when someone's leave could not be given a dollar figure
  };
}
