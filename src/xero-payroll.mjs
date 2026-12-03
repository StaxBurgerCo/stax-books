// Turns what Xero's payroll API says (pay runs, payslips, employees, leave balances) into the plain
// shapes the payroll checks use: whole cents, hours and rates as whole ten-thousandths, 'YYYY-MM-DD' days.
// Only reads. Field names follow Xero's published payroll AU definition (github.com/XeroAPI/Xero-OpenAPI,
// xero-payroll-au.yaml): PayRun, Payslip, EarningsLine, SuperannuationLine, LeaveBalance.

import { figureCents, xeroDay } from './xero.mjs';

/** A figure with up to four decimals (hours, hourly rates) as a whole number of ten-thousandths. Null when it is not a figure. */
export function e4(value) {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : NaN;
  if (!Number.isFinite(n)) return null;
  const scaled = Math.round(n * 10000);
  return Number.isSafeInteger(scaled) ? scaled : null;
}

/** Hours (ten-thousandths) times an hourly rate (ten-thousandths of a dollar), as whole cents. Halves round away from zero. */
export function amountCents(hoursE4, rateE4) {
  const product = BigInt(hoursE4) * BigInt(rateE4); // in 1e-8 dollars
  const sign = product < 0n ? -1n : 1n;
  return Number(sign * ((sign * product + 500000n) / 1000000n));
}

const cents = (value) => figureCents(value) ?? 0;
const lower = (id) => String(id ?? '').toLowerCase();

/** A pay run as the checks use it. `payslips` here are only the summaries Xero lists on the run. */
export function payRunFromXero(run) {
  if (!run?.PayRunID) throw new Error('Xero did not return a pay run.');
  return {
    id: lower(run.PayRunID),
    status: String(run.PayRunStatus ?? ''),
    calendarId: lower(run.PayrollCalendarID),
    periodStart: xeroDay(run.PayRunPeriodStartDate),
    periodEnd: xeroDay(run.PayRunPeriodEndDate),
    paymentDate: xeroDay(run.PaymentDate),
    updated: String(run.UpdatedDateUTC ?? ''),
    wagesCents: cents(run.Wages), taxCents: cents(run.Tax), superCents: cents(run.Super), netCents: cents(run.NetPay),
    deductionsCents: cents(run.Deductions), reimbursementsCents: cents(run.Reimbursement ?? run.Reimbursements),
    payslips: (run.Payslips ?? []).map((p) => ({ wagesCents: cents(p.Wages), payslipId: lower(p.PayslipID), employeeId: lower(p.EmployeeID), name: `${p.FirstName ?? ''} ${p.LastName ?? ''}`.trim() })),
  };
}

function earningsLines(lines) {
  return (lines ?? []).map((l) => {
    const hoursE4 = e4(l.NumberOfUnits ?? l.NormalNumberOfUnits ?? 0) ?? 0;
    const rateE4 = e4(l.RatePerUnit);
    return {
      earningsRateId: lower(l.EarningsRateID), calculation: String(l.CalculationType ?? ''), hoursE4, rateE4,
      annualSalaryCents: l.AnnualSalary != null ? cents(l.AnnualSalary) : null,
      weeklyUnitsE4: l.NumberOfUnitsPerWeek != null ? e4(l.NumberOfUnitsPerWeek) : null,
      fixedCents: l.FixedAmount != null ? cents(l.FixedAmount) : l.Amount != null ? cents(l.Amount) : null,
    };
  });
}

/** One whole payslip, from GET Payslip/{id}. */
export function payslipFromXero(slip) {
  if (!slip?.EmployeeID) throw new Error('Xero did not return a payslip.');
  // Hours from approved timesheets arrive as TimesheetEarningsLines; a pay template's own lines as EarningsLines.
  const timesheet = earningsLines(slip.TimesheetEarningsLines);
  const template = earningsLines(slip.EarningsLines);
  const leave = (slip.LeaveEarningsLines ?? []).map((l) => ({ earningsRateId: lower(l.EarningsRateID), hoursE4: e4(l.NumberOfUnits) ?? 0, rateE4: e4(l.RatePerUnit) }));
  const worked = [...timesheet, ...template.filter((l) => l.calculation !== 'ANNUALSALARY' && l.hoursE4 !== 0)];
  return {
    payslipId: lower(slip.PayslipID), employeeId: lower(slip.EmployeeID), name: `${slip.FirstName ?? ''} ${slip.LastName ?? ''}`.trim(),
    grossCents: cents(slip.Wages), taxCents: cents(slip.Tax), superCents: cents(slip.Super), netCents: cents(slip.NetPay),
    deductionsCents: cents(slip.Deductions), reimbursementsCents: cents(slip.Reimbursements),
    hours: worked.reduce((t, l) => t + l.hoursE4, 0) / 10000,
    lines: worked, salaryLines: template.filter((l) => l.calculation === 'ANNUALSALARY'), leaveLines: leave,
    leaveHours: leave.reduce((t, l) => t + l.hoursE4, 0) / 10000,
    superLines: (slip.SuperannuationLines ?? []).map((l) => ({ membershipId: lower(l.SuperMembershipID), type: String(l.ContributionType ?? ''), cents: l.Amount != null ? cents(l.Amount) : null })),
  };
}

/** Reads a pay run and every payslip on it. `xero` is one store's link from createXero. */
export async function loadPayRun(xero, id) {
  const run = payRunFromXero(await xero.payRun(id));
  const payslips = [];
  for (const summary of run.payslips) {
    const slip = await xero.payslip(summary.payslipId);
    if (!slip) throw new Error(`Xero did not return the payslip for ${summary.name || 'one person'}.`);
    payslips.push(payslipFromXero(slip));
  }
  return { ...run, payslips };
}

/**
 * What each employee is owed in leave, as Xero holds it. From GET Employees/{id}: LeaveBalances
 * [{ LeaveName, LeaveTypeID, NumberOfUnits, TypeOfUnits }] and the ordinary line of the pay template.
 */
export function leaveFromEmployee(employee) {
  const lines = employee?.PayTemplate?.EarningsLines ?? [];
  const ordinary = lines.find((l) => lower(l.EarningsRateID) === lower(employee?.OrdinaryEarningsRateID)) ?? lines[0] ?? null;
  let rateE4 = null;
  if (ordinary?.CalculationType === 'ANNUALSALARY' && Number(ordinary.NumberOfUnitsPerWeek) > 0) rateE4 = Math.round((cents(ordinary.AnnualSalary) * 100) / (Number(ordinary.NumberOfUnitsPerWeek) * 52));
  else if (ordinary?.RatePerUnit != null) rateE4 = e4(ordinary.RatePerUnit);
  return {
    employeeId: lower(employee?.EmployeeID), name: `${employee?.FirstName ?? ''} ${employee?.LastName ?? ''}`.trim(),
    status: String(employee?.Status ?? ''), employmentBasis: String(employee?.TaxDeclaration?.EmploymentBasis ?? employee?.EmploymentBasis ?? ''),
    weeklyHoursE4: ordinary?.NumberOfUnitsPerWeek != null ? e4(ordinary.NumberOfUnitsPerWeek) : null,
    ordinaryRateE4: rateE4,
    balances: (employee?.LeaveBalances ?? []).map((b) => ({ name: String(b.LeaveName ?? ''), leaveTypeId: lower(b.LeaveTypeID), hoursE4: e4(b.NumberOfUnits) ?? 0, units: String(b.TypeOfUnits ?? 'Hours') })),
  };
}
