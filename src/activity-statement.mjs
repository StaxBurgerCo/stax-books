// Works out the figures for an activity statement (BAS or IAS) from books that are already closed,
// checks them against what was filed for payroll and matched to the bank, and says when it is due.
// Pure: figures in, result out. Books prepares and checks; it does not lodge by itself here.
//
// Labels used (ATO activity statement):
//   G1  total sales (including GST)        1A  GST on sales
//   G3  GST-free sales                     1B  GST on purchases
//   G10 capital purchases (incl GST)       G11 non-capital purchases (incl GST)
//   W1  total salary and wages paid        W2  amount withheld from W1
//   T7  PAYG instalment amount (option 1), or T1 x T2 (option 2) → T11.  5A = instalment payable
//   8A = 1A + W2 + 5A (owed to the ATO)    8B = 1B (owed by the ATO)     9 = 8A − 8B
// The ATO takes whole dollars: cents are dropped, not rounded.

import { assertCents } from './money.mjs';
import { isBusinessDay, addBusinessDays } from './business-days.mjs';

const dollars = (cents) => Math.trunc(assertCents(cents) / 100);
const total = (rows, pick) => rows.reduce((t, r) => t + assertCents(pick(r) ?? 0), 0);

/**
 * @param {object} input
 * @param {'bas'|'ias'} input.form  an IAS carries withholding (and any instalment) only, no GST
 * @param {Array} [input.sales]      [{ grossCents, gstCents }]  gstCents 0 = GST-free
 * @param {Array} [input.purchases]  [{ grossCents, gstCents, capital? }]
 * @param {object} [input.payroll]   { grossCents, withheldCents }  pay runs PAID in the period
 * @param {object} [input.instalment] { amountCents } or { incomeCents, rate }
 */
export function statementFigures({ form, sales = [], purchases = [], payroll = null, instalment = null }) {
  if (form !== 'bas' && form !== 'ias') throw new Error('form must be "bas" or "ias"');
  const labels = {};
  if (form === 'bas') {
    labels.G1 = dollars(total(sales, (r) => r.grossCents));
    labels.G3 = dollars(total(sales.filter((r) => !r.gstCents), (r) => r.grossCents));
    labels.G10 = dollars(total(purchases.filter((r) => r.capital), (r) => r.grossCents));
    labels.G11 = dollars(total(purchases.filter((r) => !r.capital), (r) => r.grossCents));
    labels['1A'] = dollars(total(sales, (r) => r.gstCents));
    labels['1B'] = dollars(total(purchases, (r) => r.gstCents));
  }
  if (payroll) {
    labels.W1 = dollars(payroll.grossCents);
    labels.W2 = dollars(payroll.withheldCents);
  }
  if (instalment) {
    if (instalment.amountCents != null) labels.T7 = dollars(instalment.amountCents);
    else {
      labels.T1 = dollars(instalment.incomeCents);
      labels.T2 = instalment.rate;
      labels.T11 = Math.trunc(labels.T1 * instalment.rate);
    }
    labels['5A'] = labels.T7 ?? labels.T11;
  }
  const owed = (labels['1A'] ?? 0) + (labels.W2 ?? 0) + (labels['5A'] ?? 0);
  const credit = labels['1B'] ?? 0;
  return { form, labels, '8A': owed, '8B': credit, net: owed - credit, direction: owed - credit >= 0 ? 'pay' : 'refund' };
}

/**
 * Nothing is lodged on a guess. Every hold must clear first.
 * @param {object} figures  from statementFigures
 * @param {object} proof
 * @param {string[]} [proof.openWeeks]         weeks in the period that are not final (takings, pay run, invoices)
 * @param {object}  [proof.stp]                { grossCents, withheldCents } filed to the ATO through STP for the period
 * @param {number}  [proof.matchedSalesCents]  sales (incl GST) matched to the bank for the period
 * @param {object}  [proof.xero]               the same labels as Xero's own activity statement shows them
 * @param {number[]} [proof.recentNets]        net amounts of the last few statements of this kind
 * @param {object}  [proof.limits]             { swingRate: 0.4 }
 */
export function checkStatement(figures, { openWeeks = [], stp = null, matchedSalesCents = null, xero = null, recentNets = [], limits = {} } = {}) {
  const holds = [];
  const L = figures.labels;
  const swingRate = limits.swingRate ?? 0.4;
  if (openWeeks.length) holds.push({ code: 'period-open', message: `${openWeeks.length} week${openWeeks.length === 1 ? ' is' : 's are'} not closed yet: ${openWeeks.join(', ')}.` });
  if (L.W1 != null) {
    if (!stp) holds.push({ code: 'stp-missing', message: 'No STP totals to check wages and tax withheld against.' });
    else {
      if (dollars(stp.grossCents) !== L.W1) holds.push({ code: 'w1-stp', message: `Wages (W1) $${L.W1} do not equal the $${dollars(stp.grossCents)} filed through STP.` });
      if (dollars(stp.withheldCents) !== L.W2) holds.push({ code: 'w2-stp', message: `Tax withheld (W2) $${L.W2} does not equal the $${dollars(stp.withheldCents)} filed through STP.` });
    }
    if (L.W2 > L.W1) holds.push({ code: 'w2-over', message: 'Tax withheld is more than wages paid.' });
  }
  if (figures.form === 'bas') {
    if (matchedSalesCents == null) holds.push({ code: 'sales-unproven', message: 'Sales for the period have not been matched to the bank.' });
    else if (dollars(matchedSalesCents) !== L.G1) holds.push({ code: 'g1-bank', message: `Total sales (G1) $${L.G1} do not equal the $${dollars(matchedSalesCents)} matched to the bank.` });
    if (L['1A'] > Math.ceil(L.G1 / 11)) holds.push({ code: 'gst-over', message: 'GST on sales is more than one eleventh of total sales.' });
    if (L['1B'] > Math.ceil((L.G10 + L.G11) / 11)) holds.push({ code: 'gst-credit-over', message: 'GST claimed is more than one eleventh of purchases.' });
  }
  if (xero) {
    for (const [label, value] of Object.entries(xero)) {
      if (L[label] != null && L[label] !== value) holds.push({ code: 'xero-differs', label, message: `${label}: Books has $${L[label]}, Xero has $${value}.` });
    }
  }
  if (recentNets.length >= 2) {
    const usual = recentNets.reduce((t, n) => t + n, 0) / recentNets.length;
    if (usual !== 0 && Math.abs(figures.net - usual) > Math.abs(usual) * swingRate) holds.push({ code: 'unusual', message: `Net amount $${figures.net} is well outside the usual $${Math.round(usual)}.` });
  }
  return { canLodge: holds.length === 0, holds };
}

/**
 * When a statement is due. A date that lands on a weekend or public holiday moves to the next business day.
 *   quarterly BAS: the 28th of the month after the quarter ends, except the December quarter (28 February)
 *   monthly BAS or IAS: the 21st of the following month
 * @param {object} input { cycle: 'quarterly' | 'monthly', periodEnd: 'YYYY-MM-DD' (last day of the period), holidays? }
 */
export function statementDue({ cycle, periodEnd, holidays = [] }) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(periodEnd));
  if (!m) throw new Error(`periodEnd must be YYYY-MM-DD, got "${periodEnd}"`);
  let year = +m[1];
  let month = +m[2] + 1; // the month after
  let day;
  if (cycle === 'monthly') day = 21;
  else if (cycle === 'quarterly') {
    if (![3, 6, 9, 12].includes(+m[2])) throw new Error('A quarter ends in March, June, September or December.');
    day = 28;
    if (+m[2] === 12) month += 1; // December quarter: 28 February
  } else throw new Error('cycle must be "quarterly" or "monthly"');
  while (month > 12) { month -= 12; year += 1; }
  const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return isBusinessDay(iso, holidays) ? iso : addBusinessDays(iso, 1, holidays);
}
