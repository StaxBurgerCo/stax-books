import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { e4, amountCents, payslipFromXero, payRunFromXero, leaveFromEmployee } from '../src/xero-payroll.mjs';
import { expectedFromFeed, checkPayrollFeed, fetchPayrollFeed } from '../src/payroll-feed.mjs';
import { checkDraftPayRun } from '../src/payroll-match.mjs';
import { awardFlags, awardYearStart } from '../src/award-rates.mjs';
import { trackSuper, businessDaysBefore, superPaymentsFromXero } from '../src/super-tracker.mjs';
import { leaveOwed } from '../src/leave-owed.mjs';
import { createPayrollJob, createPayrollStore, payrollSnapshot } from '../src/payroll-run.mjs';
import { createXero, figureCents, xeroDay } from '../src/xero.mjs';
import { openAudit } from '../src/audit.mjs';
import { samplePayroll } from '../fixtures/payroll-sample.mjs';

// Made-up people, ids and rates only.
const ORD = '00000000-0000-4000-8000-0000000000a1';
const SAT = '00000000-0000-4000-8000-0000000000a2';
const OT = '00000000-0000-4000-8000-0000000000a3';
const SALARY = '00000000-0000-4000-8000-0000000000a4';
const CAL = '00000000-0000-4000-8000-0000000000c1';
const TENANT = '00000000-0000-4000-8000-0000000000d1';
const RUN = '00000000-0000-4000-8000-0000000000f1';
const emp = (n) => `00000000-0000-4000-8000-0000000000e${n}`;
const slipId = (n) => `00000000-0000-4000-8000-0000000000b${n}`;

function feed(change = (f) => f) {
  const f = {
    schema: 'stax-books-payroll', version: 1, site: 'grove', week: '2026-11-23', end: '2026-11-29', employer: 'Made Up Pty Ltd',
    xero: { tenantId: TENANT, calendarId: CAL }, approved: true, exportStage: 'verified', draft: { id: RUN }, award: { code: 'MA000003', tableFrom: '2026-07-01' }, blocking: [],
    people: [
      { staffId: 's1', name: 'Ada Example', employeeId: emp(1), mode: 'hourly', employment: 'Casual', classification: '1', ageBand: 'AD',
        lines: [{ date: '2026-11-24', band: 'ordinary', earningsRateId: ORD, hours: 6.5, rate: 32.06, minimumRate: 32.06 }, { date: '2026-11-25', band: 'ordinary', earningsRateId: ORD, hours: 5.25, rate: 32.06, minimumRate: 32.06 }, { date: '2026-11-28', band: 'saturday', earningsRateId: SAT, hours: 4, rate: 38.48, minimumRate: 38.48 }] },
      { staffId: 's2', name: 'Ben Sample', employeeId: emp(2), mode: 'hourly', employment: 'Casual', classification: '1', ageBand: 'JN17', under18: true, rateChangeOn: '2026-12-09',
        lines: [{ date: '2026-11-26', band: 'ordinary', earningsRateId: ORD, hours: 8, rate: 19.24, minimumRate: 19.24 }] },
      { staffId: 's3', name: 'Cy Pretend', employeeId: emp(3), mode: 'salary', weeklyCents: 120000, lines: [] },
    ],
  };
  return change(f) ?? f;
}
const xSlip = (n, name, lines, { tax, superAmount, salary } = {}) => {
  const wages = salary ?? lines.reduce((t, [, units, rate]) => t + Math.round(units * rate * 100) / 100, 0);
  const t = tax ?? Math.round(wages * 0.1 * 100) / 100;
  return { PayslipID: slipId(n), EmployeeID: emp(n), FirstName: name.split(' ')[0], LastName: name.split(' ')[1], Wages: wages, Tax: t, Super: superAmount ?? Math.round(wages * 0.12 * 100) / 100, NetPay: Math.round((wages - t) * 100) / 100, Deductions: 0, Reimbursements: 0,
    TimesheetEarningsLines: lines.map(([id, units, rate]) => ({ EarningsRateID: id, RatePerUnit: rate, NumberOfUnits: units })),
    EarningsLines: salary ? [{ EarningsRateID: SALARY, CalculationType: 'ANNUALSALARY', AnnualSalary: salary * 52, NumberOfUnitsPerWeek: 20 }] : [] };
};
function xeroSlips(change = (s) => s) {
  const slips = [
    xSlip(1, 'Ada Example', [[ORD, 11.75, 32.06], [SAT, 4, 38.48]]),
    xSlip(2, 'Ben Sample', [[ORD, 8, 19.24]], { superAmount: 0 }),
    xSlip(3, 'Cy Pretend', [], { salary: 1200 }),
  ];
  return change(slips) ?? slips;
}
function xeroRun(slips, { status = 'DRAFT', paymentDate = '2026-12-01', updated = '/Date(1795000000000+0000)/' } = {}) {
  const sum = (k) => Math.round(slips.reduce((t, s) => t + s[k], 0) * 100) / 100;
  return { PayRunID: RUN, PayrollCalendarID: CAL, PayRunStatus: status, PayRunPeriodStartDate: '/Date(1795392000000+0000)/', PayRunPeriodEndDate: '/Date(1795910400000+0000)/', PaymentDate: `${paymentDate}T00:00:00`, UpdatedDateUTC: updated,
    Wages: sum('Wages'), Tax: sum('Tax'), Super: sum('Super'), NetPay: sum('NetPay'), Deductions: 0, Reimbursement: 0,
    Payslips: slips.map((s) => ({ PayslipID: s.PayslipID, EmployeeID: s.EmployeeID, FirstName: s.FirstName, LastName: s.LastName })) };
}
const loaded = (slips, o) => ({ ...payRunFromXero(xeroRun(slips, o)), payslips: slips.map(payslipFromXero) });
const check = (slips = xeroSlips(), f = feed(), extra = {}) => checkDraftPayRun({ run: loaded(slips), expected: expectedFromFeed(f), today: '2026-11-30', tenantId: TENANT, ...extra });
const codes = (r) => r.holds.map((h) => h.code).sort();

test('figures: hours and rates are whole ten-thousandths, and an amount is whole cents', () => {
  assert.equal(e4(32.06), 320600);
  assert.equal(e4('11.75'), 117500);
  assert.equal(e4('abc'), null);
  assert.equal(amountCents(117500, 320600), 37671); // 11.75 h at $32.06 = $376.705, rounds up
  assert.equal(amountCents(40000, 384800), 15392);
  assert.equal(xeroDay('/Date(1795392000000+0000)/'), '2026-11-23');
});

test('feed: lines are grouped per Xero pay item, overtime earns no super, and a wrong feed is refused', () => {
  const x = expectedFromFeed(feed((f) => { f.people[0].lines.push({ date: '2026-11-28', band: 'ot1', earningsRateId: OT, hours: 1, rate: 48.09, minimumRate: 48.09 }); }));
  const ada = x.people[0];
  assert.equal(ada.lines.length, 3);
  assert.equal(ada.hours, 16.75);
  assert.equal(ada.grossCents, 37671 + 15392 + 4809);
  assert.equal(ada.ordinaryCents, 37671 + 15392);
  assert.equal(x.people[2].grossCents, 120000);
  assert.throws(() => checkPayrollFeed({ schema: 'other', version: 1, people: [] }), /Not a Workforce payroll feed/);
  assert.throws(() => checkPayrollFeed(feed(), { site: 'prospect', week: '2026-11-23' }), /different store or week/);
});

test('feed: the read is a GET with the key, https only', async () => {
  const asked = [];
  const fetcher = async (url, init) => { asked.push({ url, init }); return new Response(JSON.stringify(feed()), { status: 200 }); };
  const out = await fetchPayrollFeed({ baseUrl: 'https://workforce.example.com/', token: 'k'.repeat(40), site: 'grove', week: '2026-11-23', fetcher });
  assert.equal(out.people.length, 3);
  assert.equal(asked[0].url, 'https://workforce.example.com/api/books/payroll?site=grove&week=2026-11-23');
  assert.equal(asked[0].init.method, 'GET');
  await assert.rejects(fetchPayrollFeed({ baseUrl: 'http://workforce.example.com', token: 'k'.repeat(40), site: 'grove', week: '2026-11-23', fetcher }), /https/);
  await assert.rejects(fetchPayrollFeed({ baseUrl: 'https://workforce.example.com', token: 'short', site: 'grove', week: '2026-11-23', fetcher }), /key is missing/);
});

test('pay run check: a draft that agrees with Workforce on every line is ready', () => {
  const r = check();
  assert.deepEqual(r.holds, []);
  assert.equal(r.state, 'ready');
  assert.equal(r.canPost, true);
  assert.equal(r.totals.headCount, 3);
  assert.equal(r.totals.grossCents, 37671 + 15392 + 15392 + 120000);
});

test('pay run check: it waits, without a hold, until Workforce has approved and sent the week', () => {
  assert.equal(check(xeroSlips(), feed((f) => { f.approved = false; })).state, 'waiting');
  const r = check(xeroSlips(), feed((f) => { f.exportStage = 'paused'; }));
  assert.equal(r.state, 'waiting');
  assert.match(r.waiting, /sending this week's hours/);
  assert.equal(r.canPost, false);
});

test('pay run check: wrong hours, a wrong rate and a rate under the award each hold the run and name the person', () => {
  const hoursOff = check(xeroSlips((s) => { s[0] = xSlip(1, 'Ada Example', [[ORD, 12.75, 32.06], [SAT, 4, 38.48]]); }));
  assert.deepEqual(codes(hoursOff), ['line-hours']);
  assert.match(hoursOff.holds[0].message, /Ada Example: Xero has 12\.75 hours .* Workforce has 11\.75/);

  const rateOff = check(xeroSlips((s) => { s[0] = xSlip(1, 'Ada Example', [[ORD, 11.75, 31.06], [SAT, 4, 38.48]]); }));
  assert.deepEqual(codes(rateOff), ['rate-mismatch', 'super-short']); // the lower rate also leaves the super short
  assert.match(rateOff.holds.find((h) => h.code === 'rate-mismatch').message, /\$31\.06 an hour where Workforce says \$32\.06/);

  const under = check(xeroSlips((s) => { s[1] = xSlip(2, 'Ben Sample', [[ORD, 8, 18.5]], { superAmount: 0 }); }), feed((f) => { f.people[1].lines[0].rate = 18.5; }));
  assert.deepEqual(codes(under), ['below-award']);
  assert.match(under.holds[0].message, /Ben Sample: \$18\.50 an hour is below the award minimum of \$19\.24/);
});

test('pay run check: a missing payslip, an extra payslip and an unlinked person hold the run', () => {
  assert.deepEqual(codes(check(xeroSlips((s) => s.slice(0, 2)))), ['missing-payslip']);
  assert.deepEqual(codes(check(xeroSlips(), feed((f) => { f.people.pop(); }))), ['unexpected-payslip']);
  assert.deepEqual(codes(check(xeroSlips((s) => s.slice(1)), feed((f) => { f.people[0].employeeId = null; }))), ['not-linked']);
});

test('pay run check: super short of 12% holds; under 18s on 30 hours or less are owed none; super on overtime is a note', () => {
  const short = check(xeroSlips((s) => { s[0] = xSlip(1, 'Ada Example', [[ORD, 11.75, 32.06], [SAT, 4, 38.48]], { superAmount: 50 }); }));
  assert.deepEqual(codes(short), ['super-short']);
  const junior = check(xeroSlips((s) => { s[1] = xSlip(2, 'Ben Sample', [[ORD, 8, 19.24]], { superAmount: 18.47 }); }));
  assert.equal(junior.state, 'ready');
  assert.deepEqual(junior.notes.map((n) => n.code), ['super-not-owed']);
  const withOt = (superAmount) => check(xeroSlips((s) => { s[0] = xSlip(1, 'Ada Example', [[ORD, 11.75, 32.06], [SAT, 4, 38.48], [OT, 1, 48.09]], { superAmount }); }),
    feed((f) => { f.people[0].lines.push({ date: '2026-11-28', band: 'ot1', earningsRateId: OT, hours: 1, rate: 48.09, minimumRate: 48.09 }); }));
  assert.equal(withOt(63.68).state, 'ready'); // 12% of ordinary earnings only
  assert.deepEqual(withOt(69.45).notes.map((n) => n.code), ['super-on-overtime']);
  assert.deepEqual(codes(withOt(90)), ['super-rate']);
});

test('pay run check: a salary is checked against Workforce, or against the last posted pay when Workforce does not hold it', () => {
  const unknown = feed((f) => { f.people[2] = { staffId: 's3', name: 'Cy Pretend', employeeId: emp(3), mode: 'external-salary', lines: [] }; });
  assert.deepEqual(codes(check(xeroSlips(), unknown)), ['salary-unverified']);
  assert.equal(check(xeroSlips(), unknown, { knownSalaryCents: { [emp(3)]: 120000 } }).state, 'ready');
  assert.deepEqual(codes(check(xeroSlips(), unknown, { knownSalaryCents: { [emp(3)]: 110000 } })), ['gross-mismatch']);
});

test('pay run check: the wrong week, a past payment date, totals that do not add up and a Workforce block all hold', () => {
  assert.deepEqual(codes(check(xeroSlips(), feed((f) => { f.week = '2026-11-16'; f.end = '2026-11-22'; }))), ['period']);
  assert.deepEqual(codes(checkDraftPayRun({ run: loaded(xeroSlips(), { paymentDate: '2026-11-27' }), expected: expectedFromFeed(feed()), today: '2026-11-30' })), ['payment-date']);
  const run = loaded(xeroSlips()); run.wagesCents += 100;
  assert.deepEqual(codes(checkDraftPayRun({ run, expected: expectedFromFeed(feed()), today: '2026-11-30' })), ['run-totals']);
  assert.deepEqual(codes(check(xeroSlips(), feed((f) => { f.blocking = [{ name: 'Ada Example', message: 'Finish the active clock session before approval.' }]; f.people[1].firstPay = true; }))), ['blocked', 'first-pay']);
  assert.deepEqual(codes(checkDraftPayRun({ run: loaded(xeroSlips()), expected: expectedFromFeed(feed()), today: '2026-11-30', tenantId: 'another' })), ['wrong-organisation']);
});

test('pay run check: leave paid must be the leave Workforce approved', () => {
  const withLeave = xeroSlips((s) => { s[0].LeaveEarningsLines = [{ EarningsRateID: ORD, RatePerUnit: 25.65, NumberOfUnits: 7.6 }]; s[0].Wages = Math.round((s[0].Wages + 194.94) * 100) / 100; s[0].NetPay = Math.round((s[0].Wages - s[0].Tax) * 100) / 100; s[0].Super = Math.round(s[0].Wages * 0.12 * 100) / 100; });
  assert.deepEqual(codes(check(withLeave)), ['leave-mismatch']);
  assert.equal(check(withLeave, feed((f) => { f.people[0].leave = [{ kind: 'Annual Leave', hours: 7.6 }]; })).state, 'ready');
});

test('award rates: an old rate table holds from the first pay week on or after 1 July; birthdays and changes are flagged', () => {
  assert.equal(awardYearStart('2026-11-23'), '2026-07-01');
  assert.equal(awardYearStart('2027-06-28'), '2026-07-01');
  assert.equal(awardYearStart('2027-07-05'), '2027-07-01');
  const old = awardFlags({ expected: expectedFromFeed(feed((f) => { f.award.tableFrom = '2025-07-01'; })), today: '2026-11-30' });
  assert.deepEqual(old.holds.map((h) => h.code), ['award-table-old']);
  const x = expectedFromFeed(feed());
  const first = awardFlags({ expected: x, today: '2026-11-30' });
  assert.deepEqual(first.holds, []);
  assert.deepEqual(first.flags.map((f) => f.code), ['birthday-rate-soon']);
  const later = awardFlags({ expected: expectedFromFeed(feed((f) => { f.people[1].lines[0].rate = 21.5; f.people[1].lines[0].minimumRate = 21.5; })), today: '2026-11-30', previous: first.rates });
  assert.deepEqual(later.flags.map((f) => f.code).sort(), ['award-minimum-changed', 'birthday-rate-soon', 'rate-changed']);
  assert.deepEqual(awardFlags({ expected: x, today: '2027-06-10' }).flags.map((f) => f.code), ['award-review-due']);
});

test('super: due 7 business days after pay day, matched to payments, with warnings before it is late', () => {
  assert.equal(businessDaysBefore('2026-12-10', 3), '2026-12-07');
  const runs = [{ id: 'a', payDay: '2026-11-17', superCents: 50000 }, { id: 'b', payDay: '2026-11-24', superCents: 52000 }, { id: 'c', payDay: '2026-12-01', superCents: 51000 }];
  const t = trackSuper({ runs, payments: [{ date: '2026-11-19', cents: 50000 }], today: '2026-12-01' });
  assert.deepEqual(t.runs.map((r) => [r.id, r.status, r.dueOn]), [['a', 'sent', '2026-11-26'], ['b', 'urgent', '2026-12-03'], ['c', 'waiting', '2026-12-10']]);
  assert.equal(t.owingCents, 103000);
  assert.equal(t.nextDue.id, 'b');
  assert.equal(t.nextDue.sendBy, '2026-11-30');
  assert.deepEqual(t.alerts.map((a) => a.code), ['super-urgent']);
  // One payment covering two pay runs, and one that matches nothing.
  const both = trackSuper({ runs, payments: [{ date: '2026-11-25', cents: 102000 }, { date: '2026-12-02', cents: 999 }], today: '2026-12-02' });
  assert.deepEqual(both.runs.map((r) => r.status), ['sent-late', 'sent', 'waiting']);
  assert.deepEqual(both.alerts.map((a) => a.code), ['super-late', 'super-payment-unmatched']);
  // Past its date with no payment seen at all: Books cannot tell, so it is one warning and not "late".
  const blind = trackSuper({ runs, today: '2026-12-08' });
  assert.deepEqual(blind.runs.map((r) => r.status), ['unseen', 'unseen', 'urgent']);
  assert.deepEqual(blind.alerts.map((a) => [a.code, a.level, a.cents]), [['super-urgent', 'crit', 51000], ['super-not-seen', 'warn', 102000]]);
  // A later payment was seen, so the older pay run it did not cover really is late.
  assert.deepEqual(trackSuper({ runs, payments: [{ date: '2026-11-26', cents: 52000 }], today: '2026-12-08' }).runs.map((r) => r.status), ['late', 'sent', 'urgent']);
  // Xero's super payable balance settles what Books cannot see: only the pay run not yet due is owed.
  const settled = trackSuper({ runs, today: '2026-12-08', owedCents: 51000 });
  assert.deepEqual(settled.runs.map((r) => r.status), ['paid-in-xero', 'paid-in-xero', 'urgent']);
  assert.equal(settled.owingCents, 51000);
  assert.deepEqual(settled.alerts.map((a) => a.code), ['super-urgent']);
  // A lump payment that fits no pay run, with Xero's balance down to the pay run not yet due: paid, and no question about the lump.
  const lump = trackSuper({ runs, payments: [{ date: '2026-12-02', cents: 3454200 }], today: '2026-12-08', owedCents: 51000 });
  assert.deepEqual(lump.runs.map((r) => r.status), ['paid-in-xero', 'paid-in-xero', 'urgent']);
  assert.deepEqual(lump.alerts.map((a) => a.code), ['super-urgent']);
  // The same lump while Xero still shows one old pay run owed: that one stays late and the lump is still a question.
  const short = trackSuper({ runs, payments: [{ date: '2026-12-02', cents: 3454200 }], today: '2026-12-08', owedCents: 103000 });
  assert.deepEqual(short.runs.map((r) => r.status), ['paid-in-xero', 'late', 'urgent']);
  assert.deepEqual(short.alerts.map((a) => a.code), ['super-late', 'super-urgent', 'super-payment-unmatched']);
  // The balance is bigger than that by one pay run: the newest unseen one is still owed in Xero's books.
  const owing = trackSuper({ runs, today: '2026-12-08', owedCents: 103000 });
  assert.deepEqual(owing.runs.map((r) => r.status), ['paid-in-xero', 'unseen', 'urgent']);
  assert.deepEqual(owing.alerts.map((a) => [a.code, a.level, a.cents]), [['super-urgent', 'crit', 51000], ['super-owing-in-xero', 'warn', 52000]]);
  assert.match(owing.alerts[1].message, /\$520\.00 owed beyond/);
  const picked = superPaymentsFromXero([{ Type: 'SPEND', Status: 'AUTHORISED', Date: '/Date(1795392000000+0000)/', Reference: 'SUPER', LineItems: [{ AccountCode: '826', LineAmount: 500 }, { AccountCode: '400', LineAmount: 9 }] }, { Type: 'RECEIVE', LineItems: [{ AccountCode: '826', LineAmount: 1 }] }], ['826'], { toCents: figureCents, toDay: xeroDay });
  assert.deepEqual(picked, [{ date: '2026-11-23', cents: 50000, ref: 'SUPER' }]);
});

test('leave: owed in hours and at the ordinary rate, with casuals, negatives and too much leave flagged', () => {
  const person = (n, name, basis, rate, balances, weekly = null) => leaveFromEmployee({ EmployeeID: emp(n), FirstName: name, LastName: 'Example', Status: 'ACTIVE', OrdinaryEarningsRateID: ORD, TaxDeclaration: { EmploymentBasis: basis },
    PayTemplate: { EarningsLines: [{ EarningsRateID: ORD, CalculationType: 'ENTEREARNINGSRATE', RatePerUnit: rate, ...(weekly ? { NumberOfUnitsPerWeek: weekly } : {}) }] }, LeaveBalances: balances.map(([LeaveName, NumberOfUnits]) => ({ LeaveName, NumberOfUnits, TypeOfUnits: 'Hours' })) });
  const out = leaveOwed({ employees: [person(1, 'Ada', 'PARTTIME', 26.55, [['Annual Leave', 40], ['Personal/Carer\'s Leave', 12.5]], 20), person(2, 'Ben', 'CASUAL', 32.06, [['Annual Leave', 3]]), person(3, 'Cy', 'FULLTIME', 30, [['Annual Leave', -4]]), person(4, 'Di', 'PARTTIME', 30, [['Annual Leave', 200]], 20), person(5, 'Ed', 'CASUAL', 30, [])] });
  assert.equal(out.people.length, 4);
  assert.equal(out.people.find((p) => p.name === 'Ada Example').annualCents, 106200);
  assert.equal(out.annualCents, 106200 + 9618 + 600000);
  assert.deepEqual(out.flags.map((f) => f.code).sort(), ['leave-casual', 'leave-excess', 'leave-negative']);
  assert.equal(out.complete, true);
});

// A stand-in for Xero that answers the payroll reads and remembers every request.
function fakeXero({ slips = xeroSlips(), status = 'DRAFT', demo = true, superPaid = [], superOwed = null } = {}) {
  const world = { status, slips, calls: [], posts: 0 };
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const fetcher = async (url, init = {}) => {
    const u = new URL(url);
    world.calls.push(`${init.method ?? 'GET'} ${u.pathname}`);
    if (u.pathname === '/connections') return json([{ tenantId: TENANT }]);
    if (u.pathname.endsWith('/Organisation')) return json({ Organisations: [{ Name: demo ? 'Demo Company (AU)' : 'Made Up Pty Ltd', LegalName: 'Made Up Pty Ltd', TaxNumber: '11111111111', IsDemoCompany: demo }] });
    if (u.pathname.endsWith('/PayRuns')) return json({ PayRuns: [xeroRun(world.slips, { status: world.status })] });
    if (u.pathname.endsWith(`/PayRuns/${RUN}`)) {
      if (init.method === 'POST') { assert.deepEqual(JSON.parse(init.body), [{ PayRunStatus: 'POSTED' }]); world.status = 'POSTED'; world.posts += 1; }
      return json({ PayRuns: [xeroRun(world.slips, { status: world.status })] });
    }
    const slip = /\/Payslip\/(.+)$/.exec(u.pathname);
    if (slip) return json({ Payslip: world.slips.find((s) => s.PayslipID === slip[1]) });
    if (u.pathname.endsWith('/Settings')) return json({ Settings: { Accounts: [{ Type: 'SUPERANNUATIONLIABILITY', Code: '826', AccountID: 'acc-826' }, { Type: 'WAGESEXPENSE', Code: '477' }] } });
    if (u.pathname.endsWith('/Reports/TrialBalance') && superOwed !== null) return json({ Reports: [{ Rows: [{ RowType: 'Section', Title: 'Liabilities', Rows: [{ RowType: 'Row', Cells: [{ Value: 'Superannuation Payable (826)', Attributes: [{ Id: 'account', Value: 'acc-826' }] }, { Value: '' }, { Value: '' }, { Value: '' }, { Value: String(superOwed) }] }] }] }] });
    if (u.pathname.endsWith('/BankTransactions')) return json({ BankTransactions: superPaid.map(([date, amount]) => ({ Type: 'SPEND', Status: 'AUTHORISED', Date: `${date}T00:00:00`, LineItems: [{ AccountCode: '826', LineAmount: amount }] })) });
    if (u.pathname.endsWith('/Employees')) return json({ Employees: [{ EmployeeID: emp(3), Status: 'ACTIVE' }] });
    if (u.pathname.endsWith(`/Employees/${emp(3)}`)) return json({ Employees: [{ EmployeeID: emp(3), FirstName: 'Cy', LastName: 'Pretend', Status: 'ACTIVE', OrdinaryEarningsRateID: SALARY, TaxDeclaration: { EmploymentBasis: 'PARTTIME' }, PayTemplate: { EarningsLines: [{ EarningsRateID: SALARY, CalculationType: 'ANNUALSALARY', AnnualSalary: 62400, NumberOfUnitsPerWeek: 20 }] }, LeaveBalances: [{ LeaveName: 'Annual Leave', NumberOfUnits: 10, TypeOfUnits: 'Hours' }] }] });
    throw new Error(`The fake Xero has no answer for ${u.pathname}`);
  };
  return { world, fetcher };
}
function job({ xeroOptions = {}, env = {}, mode = 'live', readOnly = false, theFeed = feed(), clock = { ms: Date.parse('2026-11-30T01:00:00Z') } } = {}) {
  const { world, fetcher } = fakeXero(xeroOptions);
  const audit = openAudit();
  const settings = { mode, paused: false, pausedStores: [] };
  const xero = { ...createXero({ store: 'grove', tenantId: TENANT, expected: { legalName: 'Made Up Pty Ltd', abn: '11111111111' }, getAccessToken: async () => 'made-up', settings, audit, readOnly, fetcher }), tenantId: TENANT };
  const store = createPayrollStore({ file: join(mkdtempSync(join(tmpdir(), 'books-payroll-')), 'payroll.json') });
  const payroll = createPayrollJob({ linkFor: (site) => (site === 'grove' ? xero : null), loadFeed: async () => theFeed, store, audit, settings, env: { BOOKS_TODAY: '2026-11-30', ...env }, now: () => clock.ms });
  return { world, audit, store, payroll, clock };
}
const runState = async (j) => (await j.store.load()).stores.grove.runs[RUN];

test('payroll job: with posting off it checks everything, says what it would post, and never writes', async () => {
  const j = job({ env: { BOOKS_PAYRUN_WAIT_MINUTES: '0' } });
  const out = await j.payroll.runOnce();
  assert.deepEqual(out.failed, []);
  assert.equal((await runState(j)).state, 'would-post');
  assert.equal((await runState(j)).notPosted, 'posting is switched off');
  assert.equal(j.world.posts, 0);
  assert.ok(j.world.calls.every((c) => c.startsWith('GET ')));
  assert.match(j.payroll.status().detail, /1 draft pay run.*Posting is switched off/);
});

test('payroll job: a passing draft waits out the stop window, then is posted once and confirmed', async () => {
  const j = job({ env: { BOOKS_PAYRUN_POST: 'demo', BOOKS_PAYRUN_WAIT_MINUTES: '60' } });
  await j.payroll.runOnce();
  assert.equal((await runState(j)).state, 'ready');
  assert.equal((await runState(j)).postAfter, '2026-11-30T02:00:00.000Z');
  assert.equal(j.world.posts, 0);
  j.clock.ms += 30 * 60000;
  await j.payroll.runOnce();
  assert.equal(j.world.posts, 0);
  j.clock.ms += 31 * 60000;
  await j.payroll.runOnce();
  assert.equal(j.world.posts, 1);
  const state = await runState(j);
  assert.equal(state.state, 'posted');
  assert.equal(state.postedBy, 'books');
  await j.payroll.runOnce();
  assert.equal(j.world.posts, 1);
  const actions = j.audit.list().map((r) => r.action);
  assert.deepEqual(actions.filter((a) => /pay-run/.test(a)), ['pay-run-passed', 'start:post-pay-run', 'done:post-pay-run']);
  assert.equal(j.audit.verify().ok, true);
  // What it learned for next time, and the super it now tracks.
  const grove = (await j.store.load()).stores.grove;
  assert.equal(grove.salaryCents[emp(3)], 120000);
  assert.equal(grove.super.owingCents, state.superCents);
  assert.equal(grove.super.nextDue.dueOn, '2026-12-10');
  assert.equal(grove.leave.annualCents, 60000);
});

test('payroll job: demo-only posting refuses a real organisation; shadow mode and a read-only link write nothing', async () => {
  const real = job({ xeroOptions: { demo: false }, env: { BOOKS_PAYRUN_POST: 'demo', BOOKS_PAYRUN_WAIT_MINUTES: '0' } });
  await real.payroll.runOnce();
  assert.equal((await runState(real)).state, 'would-post');
  assert.match((await runState(real)).notPosted, /demo company only/);
  assert.equal(real.world.posts, 0);

  const shadow = job({ mode: 'shadow', env: { BOOKS_PAYRUN_POST: 'on', BOOKS_PAYRUN_WAIT_MINUTES: '0' } });
  await shadow.payroll.runOnce();
  assert.equal((await runState(shadow)).state, 'would-post');
  assert.equal(shadow.world.posts, 0);
  assert.ok(shadow.audit.list().some((r) => r.action === 'would:post-pay-run'));

  const look = job({ readOnly: true, env: { BOOKS_PAYRUN_POST: 'on', BOOKS_PAYRUN_WAIT_MINUTES: '0' } });
  await look.payroll.runOnce();
  assert.equal(look.world.posts, 0);
  assert.equal((await runState(look)).notPosted, 'this Xero link is read-only');
});

test('payroll job: a draft that does not match is held, never posted, and shows on the dashboard figures', async () => {
  const j = job({ xeroOptions: { slips: xeroSlips((s) => { s[0] = xSlip(1, 'Ada Example', [[ORD, 12.75, 32.06], [SAT, 4, 38.48]]); }) }, env: { BOOKS_PAYRUN_POST: 'demo', BOOKS_PAYRUN_WAIT_MINUTES: '0' } });
  await j.payroll.runOnce();
  await j.payroll.runOnce();
  assert.equal((await runState(j)).state, 'held');
  assert.equal(j.world.posts, 0);
  assert.equal(j.audit.list().filter((r) => r.action === 'pay-run-held').length, 1);
  const snap = payrollSnapshot(await j.store.load(), { today: '2026-11-30' });
  assert.equal(snap.stores.grove.next.state, 'held');
  const hold = snap.holds.find((h) => h.who.startsWith('Pay run'));
  assert.equal(hold.level, 'crit');
  assert.equal(hold.kind, 'Does not match Workforce');
  assert.match(hold.detail, /Ada Example/);
});

test('payroll job: a pay run posted by a person in Xero is picked up for super, and a late one is an alert', async () => {
  const j = job({ xeroOptions: { status: 'POSTED' }, env: { BOOKS_TODAY: '2026-12-11' } });
  await j.payroll.runOnce();
  const snap = payrollSnapshot(await j.store.load(), { today: '2026-12-11' });
  assert.equal(snap.stores.grove.last.postedBy, 'xero');
  assert.equal(snap.stores.grove.super.nextDue.status, 'unseen');
  assert.ok(snap.holds.some((h) => h.who === 'Super' && h.kind === 'Books cannot see the super payments' && h.level === 'warn'));
  assert.ok(!snap.holds.some((h) => h.kind === 'Late'));
  // With the super payable balance read from Xero's trial balance at nil, the pay run counts as paid.
  const nil = job({ xeroOptions: { status: 'POSTED', superOwed: 0 }, env: { BOOKS_TODAY: '2026-12-11' } });
  await nil.payroll.runOnce();
  const settled = payrollSnapshot(await nil.store.load(), { today: '2026-12-11' });
  assert.equal(settled.stores.grove.super.owingCents, 0);
  assert.ok(!settled.holds.some((h) => h.who === 'Super'));
  assert.deepEqual(snap.byHand.map((b) => b.step), ['super']);
  const paid = job({ xeroOptions: { status: 'POSTED', superPaid: [['2026-12-02', 207.68]] }, env: { BOOKS_TODAY: '2026-12-03' } });
  await paid.payroll.runOnce();
  const after = payrollSnapshot(await paid.store.load(), { today: '2026-12-03' });
  assert.equal(after.stores.grove.super.owingCents, 0);
  assert.deepEqual(after.byHand.map((b) => b.step), ['stp', 'wages']);
});

test('payroll job: someone never paid before, or with an end date in Xero, is held as a first or final pay', async () => {
  const j = job({ env: { BOOKS_PAYRUN_POST: 'demo', BOOKS_PAYRUN_WAIT_MINUTES: '0' } });
  const data = await j.store.load();
  data.stores.grove = { runs: {}, salaryCents: {}, rates: {}, paid: { [emp(1)]: '2026-11-24', [emp(3)]: '2026-11-24' }, leaving: {}, leaveReadOn: '2026-11-30', leave: null, super: null };
  data.stores.grove.leaving[emp(1)] = '2026-11-29';
  await j.payroll.runOnce();
  const state = await runState(j);
  assert.equal(state.state, 'held');
  assert.deepEqual(state.holds.map((h) => [h.code, h.employeeId]).sort(), [['final-pay', emp(1)], ['first-pay', emp(2)]]);
  assert.equal(j.world.posts, 0);
});

test('payroll job: with Xero not connected it waits and says so; a refused permission is said plainly', async () => {
  const audit = openAudit();
  const store = createPayrollStore({ file: join(mkdtempSync(join(tmpdir(), 'books-payroll-')), 'payroll.json') });
  const none = createPayrollJob({ linkFor: () => { throw new Error('not connected'); }, loadFeed: async () => null, store, audit, settings: { mode: 'test' }, env: {} });
  assert.deepEqual((await none.runOnce()).failed, []);
  assert.equal(none.status().state, 'waiting');
  const refused = createPayrollJob({ linkFor: (site) => (site === 'grove' ? { payRuns: async () => { const e = new Error('Xero answered 403'); e.notAllowed = true; throw e; } } : null), loadFeed: async () => null, store, audit, settings: { mode: 'test' }, env: {} });
  const out = await refused.runOnce();
  assert.match(out.failed[0].message, /permission to read payroll/);
  assert.equal(refused.status().state, 'failed');
});

test('sample payroll: the made-up figures draw a full dashboard block', () => {
  const snap = payrollSnapshot(samplePayroll('2026-11-28'), { today: '2026-11-28' });
  assert.deepEqual(Object.keys(snap.stores), ['prospect', 'grove']);
  assert.equal(snap.stores.prospect.next.state, 'ready');
  assert.equal(snap.stores.grove.next.state, 'held');
  assert.ok(snap.stores.prospect.super.nextDue.dueOn);
  assert.ok(snap.stores.grove.leave.annualCents > 0);
  assert.ok(snap.holds.length >= 2);
  assert.ok(snap.byHand.some((b) => b.step === 'super'));
});

test('payroll: one failed read is not the owner\'s job, a day without a read or a refused permission is', () => {
  const holds = (state, today = '2026-12-03') => payrollSnapshot({ stores: { prospect: { runs: {}, ...state } } }, { today }).holds.map((h) => [h.who, h.kind]);
  assert.deepEqual(holds({ error: 'Xero answered 429', checkedAt: '2026-12-03T01:00:00.000Z' }), []);
  assert.deepEqual(holds({ error: 'Xero answered 429', checkedAt: '2026-12-01T01:00:00.000Z' }), [['Payroll', 'Could not be checked']]);
  assert.deepEqual(holds({ error: 'Xero has not given Books permission to read payroll. Connect Xero again with the payroll permissions.', checkedAt: '2026-12-03T01:00:00.000Z' }), [['Payroll', 'Could not be checked']]);
  const leave = { flags: [{ code: 'leave-negative', level: 'warn', message: 'n' }, { code: 'leave-excess', level: 'warn', message: 'e' }, { code: 'leave-casual', level: 'warn', message: 'c' }] };
  assert.deepEqual(holds({ leave }), [['Leave', 'c']]);
  assert.equal(payrollSnapshot({ stores: { prospect: { runs: {}, leave } } }, { today: '2026-12-03' }).stores.prospect.flags.length, 3);
});

test('payroll feed: a worked week is broken down by day, kind of hour and person, salaries apart', async () => {
  const { workedFromFeed } = await import('../src/payroll-feed.mjs');
  const w = workedFromFeed({ week: '2026-11-16', end: '2026-11-22', people: [
    { name: 'Sample Alex', mode: 'hourly', lines: [{ date: '2026-11-16', band: 'ordinary', hours: 8, rate: 30 }, { date: '2026-11-17', band: 'ot1', hours: 2, rate: 45 }] },
    { name: 'Sample Billie', mode: 'hourly', lines: [{ date: '2026-11-16', band: 'ordinary', hours: 4, rate: 25 }] },
    { name: 'Sample Manager', mode: 'salary', weeklyCents: 150000, lines: [] },
    { name: 'Sample Owner', mode: 'excluded', lines: [] }] });
  assert.equal(w.grossCents, 24000 + 9000 + 10000 + 150000);
  assert.deepEqual(w.days, [{ date: '2026-11-16', cents: 34000, hours: 12 }, { date: '2026-11-17', cents: 9000, hours: 2 }]);
  assert.deepEqual(w.bands.map((b) => [b.band, b.cents, b.overtime]), [['ordinary', 34000, false], ['ot1', 9000, true]]);
  assert.deepEqual(w.people.map((p) => [p.name, p.cents, p.overtimeHours]), [['Sample Manager', 150000, 0], ['Sample Alex', 33000, 2], ['Sample Billie', 10000, 0]]);
  assert.equal(w.salaryCents, 150000);
});

test('the pay week feed key: its own setting, else a one-way step from the supplier feed secret (the same on the Workforce side)', async () => {
  const { payrollFeedKey } = await import('../src/payroll-run.mjs');
  const { createHmac } = await import('node:crypto');
  const shared = 'made-up-supplier-feed-secret-'.padEnd(40, 'y');
  assert.equal(payrollFeedKey('', shared), createHmac('sha256', shared).update('stax-books-pay-week-feed-v1').digest('hex'));
  assert.notEqual(payrollFeedKey('', shared), shared);
  assert.equal(payrollFeedKey('own-'.padEnd(40, 'z'), shared), 'own-'.padEnd(40, 'z'));
  assert.equal(payrollFeedKey('', ''), '');
});
