// Flags about award rates, worked out from the Workforce pay week. The award minimums themselves come from
// Workforce's rate table (it already applies level, age, casual loading and the day and time bands). Books does
// not keep a second copy of the table: it checks that the table is the right year, that nobody is paid under it
// (src/payroll-match.mjs), and it says when a rate changed or is about to.
//
// Award: Fast Food Industry Award (MA000003). The Fair Work Commission's yearly review changes the rates from
// the first full pay period on or after 1 July. Junior rates step up on a birthday.

const utc = (s) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
const addDays = (s, n) => new Date(utc(s) + n * 86400000).toISOString().slice(0, 10);
const rate = (e4) => `$${(e4 / 10000).toFixed(4).replace(/0{1,2}$/, '')}`;

/** The 1 July that the rates for a pay week starting `week` must come from. */
export function awardYearStart(week) {
  const year = Number(week.slice(0, 4));
  return week >= `${year}-07-01` ? `${year}-07-01` : `${year - 1}-07-01`;
}

/**
 * @param {object} o
 * @param {object} o.expected   from expectedFromFeed
 * @param {string} o.today
 * @param {object} [o.previous] what the last checked pay week had: { [`${employeeId}|${band}`]: { rateE4, minimumE4 } }
 * @returns {{ holds: Array, flags: Array, rates: object }}  holds stop the pay run; flags are alerts only
 */
export function awardFlags({ expected, today, previous = {} }) {
  const holds = [];
  const flags = [];
  const need = awardYearStart(expected.week);

  // The yearly review.
  if (expected.award.tableFrom && expected.award.tableFrom < need) {
    holds.push({ code: 'award-table-old', message: `This week must use the award rates from ${need}, but Workforce's rate table is from ${expected.award.tableFrom}. Update the rates before this pay run is posted.`, employeeId: null });
  } else if (!expected.award.tableFrom && expected.people.some((p) => p.lines?.length)) {
    flags.push({ code: 'award-table-unknown', level: 'warn', message: 'Workforce did not say which year its award rate table is from.' });
  }
  const nextJuly = `${Number(today.slice(0, 4)) + (today.slice(5) > '07-01' ? 1 : 0)}-07-01`;
  if (today >= addDays(nextJuly, -30) && today < nextJuly) {
    flags.push({ code: 'award-review-due', level: 'warn', message: `Award rates change from the first full pay week on or after ${nextJuly}. The new rates must be in Workforce and Xero before that week is paid.` });
  }

  // Birthdays that change a junior's rate.
  for (const p of expected.people) {
    if (!p.rateChangeOn) continue;
    if (p.rateChangeOn >= expected.week && p.rateChangeOn <= expected.end) flags.push({ code: 'birthday-rate', level: 'warn', employeeId: p.employeeId, message: `${p.name} had a birthday on ${p.rateChangeOn}. Their rate steps up from that day.` });
    else if (p.rateChangeOn > expected.end && p.rateChangeOn >= addDays(today, -7) && p.rateChangeOn <= addDays(today, 21)) flags.push({ code: 'birthday-rate-soon', level: 'info', employeeId: p.employeeId, message: `${p.name} has a birthday on ${p.rateChangeOn}. Their rate steps up from that day.` });
  }

  // What changed since the last pay week Books checked.
  const rates = {};
  for (const p of expected.people) {
    for (const l of p.lines ?? []) {
      const key = `${p.employeeId}|${l.band}`;
      if (rates[key] && rates[key].rateE4 >= l.rateE4) continue; // keep the highest in a week with a mid-week step
      rates[key] = { rateE4: l.rateE4, minimumE4: l.minimumE4 };
      const before = previous[key];
      if (!before) continue;
      if (before.minimumE4 !== null && l.minimumE4 !== null && before.minimumE4 !== l.minimumE4) flags.push({ code: 'award-minimum-changed', level: 'info', employeeId: p.employeeId, message: `${p.name}: the award minimum${l.band ? ` (${l.band})` : ''} went from ${rate(before.minimumE4)} to ${rate(l.minimumE4)}.` });
      if (before.rateE4 !== l.rateE4) flags.push({ code: 'rate-changed', level: l.rateE4 < before.rateE4 ? 'warn' : 'info', employeeId: p.employeeId, message: `${p.name}: the rate paid${l.band ? ` (${l.band})` : ''} went from ${rate(before.rateE4)} to ${rate(l.rateE4)}.` });
    }
  }
  return { holds, flags, rates };
}
