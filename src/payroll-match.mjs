// Checks a Xero draft pay run, line by line, against the week Workforce approved. A pay run is posted
// only when this says 'ready'. Three answers:
//   waiting  Workforce has not finished its side yet. Nothing is wrong; look again later.
//   held     something does not match. The run is not posted and the reasons are listed in plain words.
//   ready    every person, hour, rate, award minimum, super amount and total agrees.
// Pure: no reads, no writes. `run` is from loadPayRun, `expected` from expectedFromFeed.

import { createHash } from 'node:crypto';
import { checkPayRun } from './payrun-checks.mjs';
import { amountCents } from './xero-payroll.mjs';
import { formatCents } from './money.mjs';

export const SUPER_PERCENT = 12; // the super guarantee rate since 1 July 2025
const HOURS_SLACK = 5; // ten-thousandths of an hour
const rate = (e4) => `$${(e4 / 10000).toFixed(4).replace(/0{1,2}$/, '')}`;
const hours = (e4) => `${(e4 / 10000).toFixed(2)}`;
const pct = (centsValue, percent) => Math.round((centsValue * percent) / 100);

/** A short print of exactly what was checked, so that what gets posted is what was checked. */
export function fingerprint(run) {
  const rows = run.payslips.map((p) => `${p.employeeId}:${p.grossCents}:${p.taxCents}:${p.superCents}:${p.netCents}`).sort();
  return createHash('sha256').update([run.id, run.status, run.updated, run.paymentDate, ...rows].join('|')).digest('hex').slice(0, 32);
}

/**
 * @param {object} o
 * @param {object} o.run        the Xero draft with whole payslips
 * @param {object} o.expected   the Workforce week
 * @param {string} o.today      'YYYY-MM-DD' in Adelaide
 * @param {string} [o.tenantId] the Xero organisation this store's link is for
 * @param {object} [o.knownSalaryCents] { [employeeId]: weekly cents } from the last pay run Books saw posted
 * @param {number[]} [o.recentTotalsCents]
 */
export function checkDraftPayRun({ run, expected, today, tenantId = null, knownSalaryCents = {}, recentTotalsCents = [], limits = {} }) {
  const holds = [];
  const notes = [];
  const hold = (code, message, employeeId = null) => holds.push({ code, message, employeeId });
  const note = (code, message, employeeId = null) => notes.push({ code, message, employeeId });
  const totals = {
    headCount: run.payslips.length,
    grossCents: run.payslips.reduce((t, p) => t + p.grossCents, 0), taxCents: run.payslips.reduce((t, p) => t + p.taxCents, 0),
    superCents: run.payslips.reduce((t, p) => t + p.superCents, 0), netCents: run.payslips.reduce((t, p) => t + p.netCents, 0),
  };
  const done = (state, waiting = null) => ({ state, waiting, canPost: state === 'ready', holds, notes, totals, fingerprint: fingerprint(run) });

  if (run.status !== 'DRAFT') return done('waiting', 'This pay run is no longer a draft.');
  if (!expected.approved) return done('waiting', 'Workforce has not approved this week yet.');
  if (expected.exportStage !== 'verified') return done('waiting', 'Workforce has not finished sending this week\'s hours to Xero.');

  // The run itself.
  if (run.periodStart !== expected.week || run.periodEnd !== expected.end) hold('period', `The pay run covers ${run.periodStart} to ${run.periodEnd}, but the Workforce week is ${expected.week} to ${expected.end}.`);
  if (expected.calendarId && run.calendarId !== expected.calendarId) hold('calendar', 'The pay run is on a different Xero pay calendar from the one Workforce uses.');
  if (tenantId && expected.tenantId && tenantId.toLowerCase() !== expected.tenantId) hold('wrong-organisation', 'Workforce sent this week to a different Xero organisation from the one Books is linked to.');
  if (expected.draftId && expected.draftId !== run.id) hold('other-draft', 'This is not the draft pay run Workforce made for the week.');
  if (!run.paymentDate || run.paymentDate < today) hold('payment-date', `The payment date (${run.paymentDate ?? 'none'}) has already passed.`);
  else if (run.paymentDate <= run.periodEnd) hold('payment-date', `The payment date (${run.paymentDate}) is not after the end of the week.`);
  for (const [label, a, b] of [['wages', run.wagesCents, totals.grossCents], ['tax', run.taxCents, totals.taxCents], ['super', run.superCents, totals.superCents], ['net pay', run.netCents, totals.netCents]]) {
    if (a !== b) hold('run-totals', `The pay run's ${label} (${formatCents(a)}) is not the sum of its payslips (${formatCents(b)}).`);
  }
  for (const b of expected.blocking) hold('blocked', `${b.name ? `${b.name}: ` : ''}${b.message}`);
  for (const p of expected.problems) hold('feed', p.message, p.employeeId);

  const slips = new Map(run.payslips.map((p) => [p.employeeId, p]));
  const people = [];
  for (const e of expected.people) {
    if (e.mode === 'excluded') continue; // paid outside this store's pay run; a payslip for them is flagged as unexpected below
    if (!e.employeeId) { hold('not-linked', `${e.name} has hours in Workforce but is not linked to a Xero employee.`); continue; }
    const slip = slips.get(e.employeeId);
    const entry = { employeeId: e.employeeId, name: e.name, hours: null, grossCents: 0, grossToleranceCents: 0, firstPay: e.firstPay, finalPay: e.finalPay, backPay: e.backPay, blocked: e.blocked, superExempt: true };
    people.push(entry);
    if (!slip) continue; // checkPayRun reports the missing payslip
    const id = e.employeeId;
    let leaveCents = 0;

    if (e.mode === 'salary' || e.mode === 'external-salary') {
      const weekly = e.grossCents ?? knownSalaryCents[id] ?? null;
      if (slip.lines.length) hold('salary-hours', `${e.name} is on a salary but the payslip also has timesheet hours.`, id);
      if (weekly === null) { hold('salary-unverified', `${e.name}'s salary has not been seen on a posted pay run yet, so Books cannot say this amount is right.`, id); entry.grossCents = slip.grossCents; }
      else entry.grossCents = weekly;
      entry.ordinaryCents = entry.grossCents;
    } else {
      entry.hours = e.hours;
      // Hours and rates per Xero pay item.
      const want = new Map();
      for (const l of e.lines) { const w = want.get(l.earningsRateId) ?? { hoursE4: 0, rates: new Set() }; w.hoursE4 += l.hoursE4; w.rates.add(l.rateE4); want.set(l.earningsRateId, w); }
      const got = new Map();
      for (const l of slip.lines) { const g = got.get(l.earningsRateId) ?? { hoursE4: 0, rates: new Set() }; g.hoursE4 += l.hoursE4; if (l.rateE4 !== null) g.rates.add(l.rateE4); got.set(l.earningsRateId, g); }
      for (const key of new Set([...want.keys(), ...got.keys()])) {
        const w = want.get(key) ?? { hoursE4: 0, rates: new Set() };
        const g = got.get(key) ?? { hoursE4: 0, rates: new Set() };
        if (Math.abs(w.hoursE4 - g.hoursE4) > HOURS_SLACK) hold('line-hours', `${e.name}: Xero has ${hours(g.hoursE4)} hours on one pay item where Workforce has ${hours(w.hoursE4)}.`, id);
        for (const r of g.rates) if (w.rates.size && !w.rates.has(r)) hold('rate-mismatch', `${e.name}: Xero pays ${rate(r)} an hour where Workforce says ${[...w.rates].map(rate).join(' or ')}.`, id);
      }
      for (const l of e.lines) {
        if (l.minimumE4 === null) hold('award-unknown', `${e.name}: Workforce has no award minimum for ${l.band || 'one of the rates'}.`, id);
        else if (l.rateE4 < l.minimumE4) hold('below-award', `${e.name}: ${rate(l.rateE4)} an hour is below the award minimum of ${rate(l.minimumE4)}${l.band ? ` (${l.band})` : ''}.`, id);
      }
      entry.grossCents = e.grossCents;
      entry.ordinaryCents = e.ordinaryCents;
      entry.grossToleranceCents = Math.max(1, slip.lines.length); // Xero rounds each line by itself
    }

    // Leave taken this week: the hours must be the ones approved in Workforce; the pay for them is Xero's own rate.
    const wantLeave = e.leave.reduce((t, l) => t + l.hoursE4, 0);
    const gotLeave = slip.leaveLines.reduce((t, l) => t + l.hoursE4, 0);
    if (Math.abs(wantLeave - gotLeave) > HOURS_SLACK) hold('leave-mismatch', `${e.name}: the payslip pays ${hours(gotLeave)} hours of leave, Workforce approved ${hours(wantLeave)}.`, id);
    for (const l of slip.leaveLines) {
      if (l.rateE4 === null) { hold('leave-mismatch', `${e.name}: the payslip has leave with no hourly rate.`, id); continue; }
      leaveCents += amountCents(l.hoursE4, l.rateE4);
    }
    if (e.mode === 'hourly' || !e.mode) { entry.grossCents += leaveCents; entry.grossToleranceCents += slip.leaveLines.length; }

    // Super. Under 18s are owed super only in a week they work more than 30 hours. Overtime earns none.
    const owed = !(e.under18 && (e.hours ?? 0) <= 30);
    const base = (entry.ordinaryCents ?? 0) + (e.mode === 'hourly' || !e.mode ? leaveCents : 0);
    if (!owed) {
      if (slip.superCents > 0) note('super-not-owed', `${e.name} is under 18 and worked 30 hours or less, so no super is owed, but the payslip has ${formatCents(slip.superCents)}.`, id);
    } else if (slip.superCents < pct(base, SUPER_PERCENT) - 1) {
      hold('super-short', `${e.name}: super is ${formatCents(slip.superCents)}, less than ${SUPER_PERCENT}% of ordinary earnings (${formatCents(pct(base, SUPER_PERCENT))}).`, id);
    } else if (slip.superCents > pct(slip.grossCents, SUPER_PERCENT) + 1) {
      hold('super-rate', `${e.name}: super is ${formatCents(slip.superCents)}, more than ${SUPER_PERCENT}% of everything earned.`, id);
    } else if (slip.superCents > pct(base, SUPER_PERCENT) + 1) {
      note('super-on-overtime', `${e.name}: super is being paid on overtime too (${formatCents(slip.superCents - pct(base, SUPER_PERCENT))} more than owed).`, id);
    }
    if (slip.netCents <= 0) hold('net-zero', `${e.name}: net pay is ${formatCents(slip.netCents)}.`, id);
    if (slip.taxCents < 0 || slip.taxCents >= slip.grossCents) { if (slip.grossCents > 0) hold('tax', `${e.name}: tax of ${formatCents(slip.taxCents)} on ${formatCents(slip.grossCents)} does not look right.`, id); }
  }

  const basic = checkPayRun({ payslips: run.payslips, expected: people, recentTotalsCents, rosteredCostCents: expected.rosteredCostCents, limits });
  const seen = new Set(holds.map((h) => `${h.code}|${h.employeeId}`));
  for (const h of basic.holds) {
    // The line checks above already explain a gross or hours difference in more detail.
    if ((h.code === 'gross-mismatch' || h.code === 'hours-mismatch') && [...seen].some((k) => k.endsWith(`|${h.employeeId}`) && /^(line-hours|rate-mismatch|leave-mismatch|salary-)/.test(k))) continue;
    if (h.code === 'gross-mismatch') { const slip = slips.get(h.employeeId); const e = people.find((x) => x.employeeId === h.employeeId); hold(h.code, `${e.name}: Xero says ${formatCents(slip.grossCents)} gross, Workforce's hours and rates come to ${formatCents(e.grossCents)}.`, h.employeeId); continue; }
    holds.push(h);
  }
  return done(holds.length ? 'held' : 'ready');
}
