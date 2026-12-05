// Reads one store's pay week from Workforce's look-only payroll feed
// (GET /api/books/payroll?site=…&week=… in StaxBurgerCo/stax, server/books-payroll-feed.mjs). GET only.
// Change both sides or neither. The feed says who worked, for how long, at what rate and what the award
// minimum was. It carries no tax file numbers, bank details, addresses or phone numbers.

import { e4, amountCents } from './xero-payroll.mjs';

export const PAYROLL_FEED_SCHEMA = 'stax-books-payroll';
const DAY = /^\d{4}-\d{2}-\d{2}$/;
// Overtime is not "ordinary time earnings", so no super is owed on it.
const OVERTIME = new Set(['ot1', 'ot2', 'sundayOT', 'holidayOT']);

/** The feed as Workforce sent it, checked for shape. */
export async function fetchPayrollFeed({ baseUrl, token, site, week, fetcher = fetch }) {
  const base = new URL(baseUrl);
  if (base.protocol !== 'https:') throw new Error('The Workforce address must be https.');
  if (typeof token !== 'string' || token.length < 32) throw new Error('The Workforce payroll feed key is missing.');
  if (!['prospect', 'grove'].includes(site)) throw new Error('Unknown store.');
  if (!DAY.test(week)) throw new Error('week must be YYYY-MM-DD');
  const url = new URL(`${base.pathname.replace(/\/$/, '')}/api/books/payroll?site=${site}&week=${week}`, base);
  const response = await fetcher(url.href, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(30000), headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
  if (!response.ok) { const error = new Error(`Workforce answered ${response.status} for the pay week.`); error.status = response.status; throw error; }
  return checkPayrollFeed(await response.json(), { site, week });
}

/** The week as Workforce planned it: each store and day's sales forecast (GST included) and roster cost. Totals only. */
export async function fetchWeekPlan({ baseUrl, token, week, fetcher = fetch }) {
  const base = new URL(baseUrl);
  if (base.protocol !== 'https:') throw new Error('The Workforce address must be https.');
  if (typeof token !== 'string' || token.length < 32) throw new Error('The Workforce payroll feed key is missing.');
  if (!DAY.test(week)) throw new Error('week must be YYYY-MM-DD');
  const url = new URL(`${base.pathname.replace(/\/$/, '')}/api/books/week?week=${week}`, base);
  const response = await fetcher(url.href, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(30000), headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
  if (!response.ok) throw new Error(`Workforce answered ${response.status} for the planned week.`);
  const feed = await response.json();
  if (feed?.schema !== 'stax-books-week' || feed.week !== week || !Array.isArray(feed.days)) throw new Error('Workforce sent a planned week Books could not read.');
  const whole = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
  return { week, days: feed.days.filter((d) => ['prospect', 'grove'].includes(d?.site) && DAY.test(String(d?.date ?? ''))).slice(0, 14)
    .map((d) => ({ site: d.site, date: d.date, forecastIncCents: whole(d.forecastIncCents), wagesCents: whole(d.wagesCents), superCents: whole(d.superCents), minutes: whole(d.minutes),
      // A finished day's clocked shifts, costed by Workforce through the pay rules; null while a day is running or nobody clocked.
      workedWagesCents: whole(d.workedWagesCents), workedSuperCents: whole(d.workedSuperCents), workedMinutes: whole(d.workedMinutes), notClocked: whole(d.notClocked) ?? 0, asRostered: whole(d.asRostered) ?? 0 })) };
}

export function checkPayrollFeed(feed, { site, week } = {}) {
  if (feed?.schema !== PAYROLL_FEED_SCHEMA || feed.version !== 1 || !Array.isArray(feed.people)) throw new Error('Not a Workforce payroll feed this version understands.');
  if ((site && feed.site !== site) || (week && feed.week !== week)) throw new Error('Workforce answered for a different store or week.');
  if (!DAY.test(feed.week ?? '') || !DAY.test(feed.end ?? '')) throw new Error('The Workforce pay week has no dates.');
  return feed;
}

/**
 * The feed as the pay run checks use it: one entry per person with whole cents and whole ten-thousandths.
 * Hours and rates are grouped by Xero earnings rate, the way a payslip lists them.
 */
export function expectedFromFeed(feed) {
  const problems = [];
  const people = feed.people.map((p) => {
    const groups = new Map();
    let ordinaryCents = 0;
    for (const line of p.lines ?? []) {
      const hoursE4 = e4(line.hours);
      const rateE4 = e4(line.rate);
      const minimumE4 = line.minimumRate == null ? null : e4(line.minimumRate);
      if (hoursE4 === null || rateE4 === null || !line.earningsRateId) { problems.push({ employeeId: p.employeeId ?? null, name: p.name, message: `${p.name}: Workforce sent a line without hours, a rate or its Xero pay item.` }); continue; }
      const key = `${String(line.earningsRateId).toLowerCase()}|${rateE4}`;
      const g = groups.get(key) ?? { earningsRateId: String(line.earningsRateId).toLowerCase(), band: line.band ?? '', rateE4, minimumE4, hoursE4: 0, from: line.date ?? null };
      g.hoursE4 += hoursE4;
      if (minimumE4 !== null && (g.minimumE4 === null || minimumE4 > g.minimumE4)) g.minimumE4 = minimumE4;
      groups.set(key, g);
    }
    const lines = [...groups.values()].map((g) => ({ ...g, cents: amountCents(g.hoursE4, g.rateE4) }));
    for (const l of lines) if (!OVERTIME.has(l.band)) ordinaryCents += l.cents;
    const salaried = p.mode === 'salary' || p.mode === 'external-salary';
    return {
      staffId: p.staffId ?? null, employeeId: p.employeeId ? String(p.employeeId).toLowerCase() : null, name: String(p.name ?? ''),
      mode: p.mode ?? 'hourly', employment: p.employment ?? '', classification: p.classification ?? '', ageBand: p.ageBand ?? '',
      under18: p.under18 === true, firstPay: p.firstPay === true, finalPay: p.finalPay === true, backPay: p.backPay === true,
      blocked: p.blocked || null, rateChangeOn: DAY.test(p.rateChangeOn ?? '') ? p.rateChangeOn : null,
      lines,
      hours: lines.reduce((t, l) => t + l.hoursE4, 0) / 10000,
      grossCents: salaried ? (Number.isSafeInteger(p.weeklyCents) ? p.weeklyCents : null) : lines.reduce((t, l) => t + l.cents, 0),
      ordinaryCents: salaried ? (Number.isSafeInteger(p.weeklyCents) ? p.weeklyCents : null) : ordinaryCents,
      leave: (p.leave ?? []).map((l) => ({ kind: String(l.kind ?? ''), hoursE4: e4(l.hours) ?? 0 })),
    };
  });
  return {
    site: feed.site, week: feed.week, end: feed.end, employer: feed.employer ?? '',
    tenantId: String(feed.xero?.tenantId ?? '').toLowerCase(), calendarId: String(feed.xero?.calendarId ?? '').toLowerCase(),
    approved: feed.approved === true, exportStage: feed.exportStage ?? null,
    draftId: feed.draft?.id ? String(feed.draft.id).toLowerCase() : null,
    award: { code: feed.award?.code ?? '', tableFrom: DAY.test(feed.award?.tableFrom ?? '') ? feed.award.tableFrom : null },
    blocking: (feed.blocking ?? []).map((b) => ({ name: String(b.name ?? ''), message: String(b.message ?? '') })),
    rosteredCostCents: Number.isSafeInteger(feed.rosteredCostCents) ? feed.rosteredCostCents : null,
    people, problems,
  };
}

/**
 * What a pay week cost as it was worked, from the Workforce feed: by day, by kind of hour and by person.
 * Gross pay only (hours times the rate Workforce holds), whole cents. Salaries have no days and are one figure.
 * @returns {{ week, end, grossCents, hours, salaryCents, days: Array<{ date, cents, hours }>, bands: Array<{ band, cents, hours }>, people: Array<{ name, cents, hours, overtimeHours, overtimeCents }> }}
 */
export function workedFromFeed(feed) {
  const days = new Map(), bands = new Map(), people = [];
  let salaryCents = 0;
  for (const p of feed.people ?? []) {
    if (p.mode === 'excluded') continue;
    if (p.mode === 'salary' || p.mode === 'external-salary') { if (Number.isSafeInteger(p.weeklyCents)) { salaryCents += p.weeklyCents; people.push({ name: String(p.name ?? ''), cents: p.weeklyCents, hours: null, overtimeHours: 0, overtimeCents: 0, salary: true }); } continue; }
    const mine = { name: String(p.name ?? ''), cents: 0, hoursE4: 0, otE4: 0, overtimeCents: 0 };
    for (const line of p.lines ?? []) {
      const hoursE4 = e4(line.hours), rateE4 = e4(line.rate);
      if (hoursE4 === null || rateE4 === null) continue;
      const cents = amountCents(hoursE4, rateE4), band = String(line.band ?? '') || 'other';
      mine.cents += cents; mine.hoursE4 += hoursE4;
      if (OVERTIME.has(band)) { mine.otE4 += hoursE4; mine.overtimeCents += cents; }
      if (DAY.test(line.date ?? '')) { const d = days.get(line.date) ?? { date: line.date, cents: 0, hoursE4: 0 }; d.cents += cents; d.hoursE4 += hoursE4; days.set(line.date, d); }
      const b = bands.get(band) ?? { band, cents: 0, hoursE4: 0 }; b.cents += cents; b.hoursE4 += hoursE4; bands.set(band, b);
    }
    if (mine.hoursE4 > 0) people.push({ name: mine.name, cents: mine.cents, hours: mine.hoursE4 / 10000, overtimeHours: mine.otE4 / 10000, overtimeCents: mine.overtimeCents });
  }
  const hourly = people.filter((x) => !x.salary);
  return {
    week: feed.week, end: feed.end, grossCents: hourly.reduce((t, x) => t + x.cents, 0) + salaryCents, hours: hourly.reduce((t, x) => t + x.hours, 0), salaryCents,
    days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)).map((d) => ({ date: d.date, cents: d.cents, hours: d.hoursE4 / 10000 })),
    bands: [...bands.values()].sort((a, b) => b.cents - a.cents).map((b) => ({ band: b.band, cents: b.cents, hours: b.hoursE4 / 10000, overtime: OVERTIME.has(b.band) })),
    people: people.sort((a, b) => b.cents - a.cents),
  };
}
