// Checks on the balances Xero's own trial balance holds for one store, against what Books worked out
// from the documents and the pay runs. Pure and look-only. A check that cannot be proven says so in
// plain words: it is never passed on a guess.

const owed = (r) => r.creditCents - r.debitCents; // a liability: what the books say is still owed
const total = (rows) => rows.reduce((t, r) => t + owed(r), 0);

/**
 * @param {object} o
 * @param {Array} o.rows       trial balance rows: [{ name, accountId, debitCents, creditCents }]
 * @param {Array} o.accounts   Xero's chart (for each row's code, type and system role)
 * @param {object|null} o.bas  { basis, periods: [last, current] } from the BAS working, or null
 * @param {object|null} o.payroll  one store from payrollSnapshot().stores, or null
 * @param {string} o.today
 * @returns {Array<{ code, title, state: 'ok'|'look'|'unknown', xeroCents: number|null, booksCents: number|null, note: string }>}
 */
export function balanceChecks({ rows = [], accounts = [], bas = null, payroll = null, today }) {
  const byId = new Map(accounts.map((a) => [a.AccountID, a]));
  const pick = (test) => rows.filter((r) => { const a = byId.get(r.accountId); return a && a.Status !== 'ARCHIVED' && test(a); });
  const out = [];

  const gst = pick((a) => a.SystemAccount === 'GST' || /^gst$/i.test(String(a.Name).trim()));
  if (!gst.length) out.push({ code: 'gst', title: 'GST owed', state: 'unknown', xeroCents: null, booksCents: null, note: 'Books could not find the GST account in Xero\'s balances.' });
  else {
    const xero = total(gst), [last, current] = bas?.periods ?? [];
    const now = current ? (current.figures.labels['1A'] - current.figures.labels['1B']) * 100 : null, both = now !== null && last ? now + (last.figures.labels['1A'] - last.figures.labels['1B']) * 100 : null;
    // The working is in whole dollars per label, so two figures within a few dollars agree.
    const near = (a, b) => b !== null && Math.abs(a - b) <= 400;
    if (bas?.basis !== 'accruals' || now === null) out.push({ code: 'gst', title: 'GST owed', state: 'unknown', xeroCents: xero, booksCents: now, note: bas?.basis === 'cash' ? 'This company reports GST on a cash basis, so the balance in Xero (which counts unpaid bills and sales too) is not expected to equal the BAS working. Shown for information.' : 'There is no BAS working to compare it with.' });
    else if (near(xero, now)) out.push({ code: 'gst', title: 'GST owed', state: 'ok', xeroCents: xero, booksCents: now, note: 'Xero\'s GST balance equals the BAS working for this period so far.' });
    else if (near(xero, both)) out.push({ code: 'gst', title: 'GST owed', state: 'ok', xeroCents: xero, booksCents: both, note: 'Xero\'s GST balance equals the BAS working for last period and this period together, so last period\'s BAS payment is not recorded in Xero yet.' });
    else out.push({ code: 'gst', title: 'GST owed', state: 'look', xeroCents: xero, booksCents: now, note: 'Xero\'s GST balance does not equal the BAS working for this period, or for this and last period together. The difference is an older unpaid period, a BAS payment coded elsewhere, or a journal to the GST account.' });
  }

  const sup = pick((a) => /super/i.test(a.Name) && /payable|liabilit/i.test(`${a.Name} ${a.Type}`) && !/EXPENSE|OVERHEAD|DIRECTCOSTS/i.test(String(a.Type)));
  if (!sup.length) out.push({ code: 'super', title: 'Super owed', state: 'unknown', xeroCents: null, booksCents: null, note: 'Books could not find the super payable account in Xero\'s balances.' });
  else {
    const xero = total(sup), runs = payroll?.super?.runs ?? null;
    const unpaid = runs ? runs.filter((r) => ['waiting', 'due', 'urgent', 'late', 'unseen'].includes(r.status)).reduce((t, r) => t + (r.superCents ?? 0), 0) : null;
    out.push(unpaid === null ? { code: 'super', title: 'Super owed', state: 'unknown', xeroCents: xero, booksCents: null, note: 'The pay runs have not been read, so there is nothing to compare Xero\'s balance with.' }
      : xero === unpaid ? { code: 'super', title: 'Super owed', state: 'ok', xeroCents: xero, booksCents: unpaid, note: 'Xero\'s super payable balance equals the super on the pay runs Books has not seen paid.' }
        : { code: 'super', title: 'Super owed', state: 'look', xeroCents: xero, booksCents: unpaid, note: 'Xero\'s super payable balance does not equal the super on the pay runs Books has not seen paid (Books follows the last eight pay runs only).' });
  }

  const wages = pick((a) => /wages?\s*(and salaries\s*)?payable/i.test(a.Name) || a.SystemAccount === 'WAGESPAYABLE');
  if (wages.length) {
    const xero = total(wages);
    out.push(xero === 0 ? { code: 'wages', title: 'Wages owed to staff', state: 'ok', xeroCents: 0, booksCents: 0, note: 'Nothing is sitting in wages payable: every posted pay run has been paid out in Xero.' }
      : { code: 'wages', title: 'Wages owed to staff', state: 'look', xeroCents: xero, booksCents: 0, note: 'Xero shows wages posted and not yet matched to money leaving the bank. Right after a pay run is posted that is normal; if it stays, a wages payment has been coded somewhere else.' });
  }

  const payg = pick((a) => /payg\s*withh/i.test(a.Name) && !/EXPENSE|OVERHEAD/i.test(String(a.Type)));
  if (payg.length) out.push({ code: 'payg', title: 'Tax withheld from wages, not yet paid', state: 'unknown', xeroCents: total(payg), booksCents: null, note: 'Shown for information: Books cannot see what has been paid to the ATO, only what Xero says is still owed.' });
  return out.map((c) => ({ ...c, asAt: today }));
}

/**
 * The loan between the two companies must mirror: what one file says it is owed, the other must say it owes.
 * @param {object} stores  { prospect: { rows, accounts }, grove: { rows, accounts } }
 */
/**
 * The lines each file holds on its loan account with the other company, paired off: a line in one file is answered by the same
 * amount the other way in the other file within ten days. What is left on either side is what the two files disagree about.
 * @param {Array} prospect  [{ date, cents }]  cents: + is a debit on the loan account
 * @param {Array} grove
 */
export function loanUnmatched(prospect = [], grove = []) {
  const left = grove.map((l) => ({ ...l })), only = [];
  const near = (a, b) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) <= 10 * 86400000;
  for (const l of [...prospect].sort((a, b) => a.date.localeCompare(b.date))) {
    const i = left.findIndex((g) => g.cents === -l.cents && near(g.date, l.date));
    if (i >= 0) left.splice(i, 1); else only.push({ date: l.date, cents: l.cents });
  }
  return { prospect: only, grove: left.map(({ date, cents }) => ({ date, cents })).sort((a, b) => a.date.localeCompare(b.date)) };
}

export function loanMirror(stores) {
  const side = (key, other) => {
    const s = stores[key];
    if (!s) return null;
    const byId = new Map(s.accounts.map((a) => [a.AccountID, a]));
    const rows = s.rows.filter((r) => { const a = byId.get(r.accountId); return a && a.Status !== 'ARCHIVED' && /loan/i.test(a.Name) && other.test(a.Name); });
    return rows.length ? rows.reduce((t, r) => t + r.debitCents - r.creditCents, 0) : null;
  };
  const p = side('prospect', /golden\s*grove|\bgg\b/i), g = side('grove', /prospect/i);
  if (p === null || g === null) return { code: 'loan', title: 'Loan between the two companies', state: 'unknown', prospectCents: p, groveCents: g, note: 'Books could not find the loan account in both Xero files.' };
  if (p + g === 0) return { code: 'loan', title: 'Loan between the two companies', state: 'ok', prospectCents: p, groveCents: g, note: 'The two files agree.' };
  const lines = stores.prospect.loanLines && stores.grove.loanLines ? loanUnmatched(stores.prospect.loanLines, stores.grove.loanLines) : null;
  let sum = lines ? [...lines.prospect, ...lines.grove].reduce((t, l) => t + l.cents, 0) : null;
  // A line can be answered in the other file in a way the pairing cannot see (split over several lines, or weeks apart). When some of
  // the left-over lines add up to the gap exactly, those are the gap and the others are not shown (4 Dec 2026: a $7,700.00 line from
  // June was named beside the one $220.00 line that was the whole $220.00 gap).
  if (lines && sum !== p + g) {
    const all = [...lines.prospect.map((l) => ({ ...l, side: 'prospect' })), ...lines.grove.map((l) => ({ ...l, side: 'grove' }))];
    if (all.length <= 16) {
      let best = null;
      for (let m = 1; m < 1 << all.length; m++) {
        let t = 0, n = 0;
        for (let i = 0; i < all.length; i++) if (m & (1 << i)) { t += all[i].cents; n += 1; }
        if (t === p + g && (!best || n < best.n)) best = { m, n };
      }
      if (best) { const pickOf = (side) => all.filter((l, i) => best.m & (1 << i) && l.side === side).map(({ date, cents }) => ({ date, cents })); lines.prospect = pickOf('prospect'); lines.grove = pickOf('grove'); sum = p + g; }
    }
  }
  return { ...(lines ? { unmatched: lines, unmatchedExplains: sum === p + g } : {}), code: 'loan', title: 'Loan between the two companies', state: 'look', prospectCents: p, groveCents: g, differenceCents: p + g, note: 'The two files do not agree: a payment between the companies is recorded in one file and not the other, or coded to a different account.' };
}
