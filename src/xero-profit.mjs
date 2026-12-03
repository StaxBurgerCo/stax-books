// Xero's own profit and loss for a set of dates, boiled down to the few figures the dashboard shows. Pure.
// Every figure is Xero's: income, cost of sales, expenses (wages, bank and merchant fees, journals and all) and
// what is left. Books adds nothing and guesses nothing here; when the parts do not add up to Xero's own net
// profit line, it says so instead of showing a figure.

const FEE = /\b(bank|merchant|tyro|eftpos|card|paypal|stripe|square)\b.*\b(fee|fees|charge|charges)\b|\b(fee|fees|charge|charges)\b.*\b(bank|merchant|tyro|eftpos|card)\b/i;

const groupOf = (section) => {
  const s = String(section ?? '').toLowerCase();
  if (/cost of (sales|goods)/.test(s)) return 'costOfSales';
  if (/expense|overhead/.test(s)) return 'expenses';
  if (/income|revenue|sales/.test(s)) return 'income';
  return null;
};

/**
 * @param {Array<{ section, name, accountId, cents }>} rows   from reportRows (src/xero.mjs)
 * @param {object} [totals]  from reportTotals: Xero's own summary lines, used only to prove the sum
 * @returns {{ incomeCents, costOfSalesCents, expensesCents, netCents, feesCents, fees: Array<{ name, cents }>, proven: boolean, unplaced: string[] }}
 */
export function profitFromXero(rows = [], totals = null) {
  const sum = { income: 0, costOfSales: 0, expenses: 0 }, fees = [], unplaced = new Set();
  for (const row of rows) {
    const group = groupOf(row.section);
    if (!group) { unplaced.add(String(row.section ?? '')); continue; }
    sum[group] += row.cents;
    if (group !== 'income' && FEE.test(row.name) && row.cents) fees.push({ name: row.name, cents: row.cents });
  }
  const netCents = sum.income - sum.costOfSales - sum.expenses;
  const xeroNet = totals ? totals['Net Profit'] ?? totals['Net Profit (Loss)'] ?? totals['Net Loss'] ?? null : null;
  return { incomeCents: sum.income, costOfSalesCents: sum.costOfSales, expensesCents: sum.expenses, netCents, feesCents: fees.reduce((t, f) => t + f.cents, 0), fees,
    proven: unplaced.size === 0 && (xeroNet === null || xeroNet === netCents), unplaced: [...unplaced] };
}

const day = (ms) => new Date(ms).toISOString().slice(0, 10);

/** The last `count` whole Monday to Sunday weeks before `today`, oldest first, and the month to date. */
export function profitPeriods(today, count = 8) {
  const t = Date.parse(`${today}T00:00:00Z`), sinceMonday = (new Date(t).getUTCDay() + 6) % 7;
  const thisMonday = t - sinceMonday * 86400000;
  const weeks = Array.from({ length: count }, (_, i) => ({ from: day(thisMonday - (count - i) * 7 * 86400000), to: day(thisMonday - (count - i) * 7 * 86400000 + 6 * 86400000) }));
  return { weeks, month: { from: `${today.slice(0, 8)}01`, to: today } };
}

/** What Xero holds that is not matched to a bank line yet: a count and a total per kind. Amounts only. */
export function unreconciledSummary({ moneyInAndOut = [], payments: everyPayment = [], transfers = [] } = {}, accounts = null) {
  const cents = (v) => Math.round(Number(v ?? 0) * 100);
  // Only a payment through a bank account can ever be matched to a bank line. One made through a clearing or loan account never will be, so it is not waiting on anything.
  const banks = Array.isArray(accounts) ? new Set(accounts.filter((a) => a.Type === 'BANK').map((a) => a.AccountID)) : null;
  const payments = banks ? everyPayment.filter((p) => banks.has(p.Account?.AccountID)) : everyPayment;
  const day = (x) => { const s = String(x.DateString ?? ''); if (s) return s.slice(0, 10); const ms = Number(/\((-?\d+)/.exec(String(x.Date ?? ''))?.[1]); return Number.isFinite(ms) && ms ? new Date(ms).toISOString().slice(0, 10) : ''; };
  const live = moneyInAndOut.filter((b) => b.Status !== 'DELETED' && b.Status !== 'VOIDED');
  const out = live.filter((b) => String(b.Type ?? '').startsWith('SPEND')), inn = live.filter((b) => String(b.Type ?? '').startsWith('RECEIVE'));
  const dates = [...live, ...payments].map(day).filter(Boolean).sort();
  return { spend: { count: out.length, cents: out.reduce((t, b) => t + cents(b.Total), 0) }, receive: { count: inn.length, cents: inn.reduce((t, b) => t + cents(b.Total), 0) },
    payments: { count: payments.length, cents: payments.reduce((t, p) => t + cents(p.Amount), 0) }, notThroughBank: { count: everyPayment.length - payments.length }, transfers: { count: transfers.length },
    count: live.length + payments.length + transfers.length, oldest: dates[0] ?? null };
}
