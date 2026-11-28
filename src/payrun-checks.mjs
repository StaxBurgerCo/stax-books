// Compares a Xero draft pay run with what Workforce says each person should be paid.
// A pay run may post on its own only when this returns no holds.

import { assertCents } from './money.mjs';

/**
 * @param {object} input
 * @param {Array} input.payslips  from Xero: [{ employeeId, name, grossCents, taxCents, superCents, netCents, hours }]
 * @param {Array} input.expected  from Workforce: [{ employeeId, name, grossCents, hours, firstPay?, finalPay?, backPay?, blocked?, grossToleranceCents?, superExempt?, superBaseCents? }]
 * @param {number[]} [input.recentTotalsCents]  store gross for the last few pay runs
 * @param {number} [input.rosteredCostCents]
 * @param {object} [input.limits] { totalVariance: 0.15, superRate: 0.12 }
 */
export function checkPayRun({ payslips, expected, recentTotalsCents = [], rosteredCostCents = null, limits = {} }) {
  const variance = limits.totalVariance ?? 0.15;
  const superRate = limits.superRate ?? 0.12;
  const holds = [];
  const hold = (code, message, employeeId = null) => holds.push({ code, message, employeeId });

  const byId = new Map(payslips.map((p) => [p.employeeId, p]));
  const expectedIds = new Set(expected.map((e) => e.employeeId));

  for (const e of expected) {
    const slip = byId.get(e.employeeId);
    if (e.blocked) hold('blocked', `${e.name} is blocked in Workforce: ${e.blocked}`, e.employeeId);
    if (e.firstPay) hold('first-pay', `${e.name}'s first pay is always checked by a person.`, e.employeeId);
    if (e.finalPay) hold('final-pay', `${e.name}'s final pay is always checked by a person.`, e.employeeId);
    if (e.backPay) hold('back-pay', `${e.name} has back pay in this run.`, e.employeeId);
    if (!slip) { hold('missing-payslip', `${e.name} worked this week but has no payslip.`, e.employeeId); continue; }
    assertCents(slip.grossCents, 'Payslip gross');
    assertCents(e.grossCents, 'Expected gross');
    // grossToleranceCents: Xero rounds each earnings line by itself, so a caller that has matched every line's hours and
    // rate may allow a cent per line. Without it the two must be equal.
    if (Math.abs(slip.grossCents - e.grossCents) > (e.grossToleranceCents ?? 0)) {
      hold('gross-mismatch', `${e.name}: Xero says ${slip.grossCents} cents gross, Workforce says ${e.grossCents}.`, e.employeeId);
    }
    if (e.hours != null && slip.hours != null && Math.abs(slip.hours - e.hours) > 0.001) {
      hold('hours-mismatch', `${e.name}: Xero has ${slip.hours} hours, Workforce has ${e.hours}.`, e.employeeId);
    }
    if (slip.netCents !== slip.grossCents - slip.taxCents - (slip.deductionsCents ?? 0) + (slip.reimbursementsCents ?? 0)) {
      hold('net-sum', `${e.name}: net pay does not equal gross less tax and deductions.`, e.employeeId);
    }
    if (e.superExempt !== true) {
      const superBase = e.superBaseCents ?? slip.grossCents;
      if (Math.abs(slip.superCents - Math.round(superBase * superRate)) > 1) {
        hold('super-rate', `${e.name}: super is not ${superRate * 100}% of earnings.`, e.employeeId);
      }
    }
  }
  for (const slip of payslips) {
    if (!expectedIds.has(slip.employeeId)) hold('unexpected-payslip', `${slip.name} has a payslip but no approved hours in Workforce.`, slip.employeeId);
  }

  const totalCents = payslips.reduce((t, p) => t + p.grossCents, 0);
  if (recentTotalsCents.length >= 2) {
    const avg = recentTotalsCents.reduce((a, b) => a + b, 0) / recentTotalsCents.length;
    if (avg > 0 && Math.abs(totalCents - avg) / avg > variance) {
      hold('total-vs-average', `Store total is more than ${variance * 100}% away from the recent average.`);
    }
  }
  if (rosteredCostCents != null && rosteredCostCents > 0 && Math.abs(totalCents - rosteredCostCents) / rosteredCostCents > variance) {
    hold('total-vs-roster', `Store total is more than ${variance * 100}% away from the rostered cost.`);
  }

  return {
    canPost: holds.length === 0,
    holds,
    totals: {
      headCount: payslips.length,
      grossCents: totalCents,
      taxCents: payslips.reduce((t, p) => t + p.taxCents, 0),
      superCents: payslips.reduce((t, p) => t + p.superCents, 0),
      netCents: payslips.reduce((t, p) => t + p.netCents, 0),
    },
  };
}
