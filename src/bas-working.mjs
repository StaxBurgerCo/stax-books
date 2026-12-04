// The activity statement working for one store, from what is really in its Xero file. Pure.
// Books follows the GST basis Xero itself holds for the company (cash or accruals) and never assumes one:
//   accruals  a bill or sale counts on its own date
//   cash      a bill or sale counts when it is paid, for the part that was paid
// Money straight in or out of the bank and journals count on their date either way. Every line is placed
// by its tax rate's own report class in Xero. A line Books cannot place is listed and the working says it
// is not complete, rather than leaving the line out quietly. Books prepares and checks; it lodges nothing.

import { documentLines } from './xero-audit.mjs';
import { xeroDay, figureCents } from './xero.mjs';
import { statementDue } from './activity-statement.mjs';

const SALE_SOURCES = new Set(['sales invoice', 'receive money', 'customer credit note']);
// Xero report class → where it lands. gst: counts on 1A or 1B. free: also counts on G3.
const CLASS = {
  OUTPUT: { side: 'sales', gst: true }, EXEMPTOUTPUT: { side: 'sales', free: true }, EXEMPTEXPORT: { side: 'sales' }, INPUTTAXEDSALES: { side: 'sales' },
  INPUT: { side: 'purchases', gst: true }, CAPEXINPUT: { side: 'purchases', gst: true, capital: true }, EXEMPTEXPENSES: { side: 'purchases' }, EXEMPTCAPITAL: { side: 'purchases', capital: true },
  INPUTTAXED: { side: 'purchases' }, GSTONIMPORTS: { side: 'purchases', gst: true, taxOnly: true }, GSTONCAPIMPORTS: { side: 'purchases', gst: true, taxOnly: true, capital: true },
  BASEXCLUDED: { side: 'none' }, NONE: { side: 'none' },
};
const BASIS = { CASH: 'cash', ACCRUALS: 'accruals', ACCRUAL: 'accruals' };
const pad = (n) => String(n).padStart(2, '0');
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** What Xero holds about the company's GST: the basis and how often it reports. Null where Xero does not say. */
export function taxSetup(org, { cycle: lodged = null } = {}) {
  const period = String(org?.SalesTaxPeriod ?? '').toUpperCase();
  const inXero = period === 'MONTHLY' ? 'monthly' : period.startsWith('QUARTERLY') ? 'quarterly' : null;
  return {
    basis: BASIS[String(org?.SalesTaxBasis ?? '').toUpperCase()] ?? null, basisInXero: org?.SalesTaxBasis ?? null,
    // How the owner lodges wins over Xero's setting; where the two differ the page says so, so the setting can be put right in Xero.
    cycle: lodged ?? inXero, periodInXero: org?.SalesTaxPeriod ?? null, ...(lodged && inXero && lodged !== inXero ? { cycleInXero: inXero } : {}),
  };
}

/** The period that holds `today` and the one before it. Quarters end in March, June, September and December. */
export function statementPeriods(cycle, today) {
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7)), size = cycle === 'monthly' ? 1 : 3;
  const first = m - ((m - 1) % size);
  const make = (year, start) => { while (start < 1) { start += 12; year -= 1; } const end = start + size - 1; return { from: `${year}-${pad(start)}-01`, to: `${year}-${pad(end)}-${pad(lastDay(year, end))}` }; };
  return { current: make(y, first), last: make(y, first - size) };
}

/**
 * @param {object} o
 * @param {'cash'|'accruals'} o.basis
 * @param {string} o.from, o.to           the period, both days included
 * @param {Array} o.invoices, o.creditNotes, o.moneyInAndOut, o.manualJournals   as Xero returns them
 * @param {Array} [o.payments]            as Xero returns them (cash basis only)
 * @param {Array} o.taxRates              Xero's tax rates, for each rate's report class
 * @param {Array} [o.payRuns]             Xero pay runs (W1 and W2 come from posted runs paid in the period)
 * @returns {{ figures, sales, purchases, months, notPlaced, notCounted, complete }}
 */
export function basWorking({ basis, from, to, invoices = [], creditNotes = [], moneyInAndOut = [], manualJournals = [], payments = [], taxRates = [], payRuns = [] }) {
  if (basis !== 'cash' && basis !== 'accruals') throw new Error('The GST basis must be cash or accruals, as Xero holds it.');
  const classOf = new Map(taxRates.map((t) => [String(t.TaxType), String(t.ReportTaxType ?? t.TaxType).toUpperCase()]));
  const inPeriod = (d) => Boolean(d) && d >= from && d <= to;
  const notCounted = [];
  // Each entry: a line and the share of it that counts in this period (1 for the whole line).
  const counted = [];
  const whole = (lines) => { for (const l of lines) if (inPeriod(l.date)) counted.push({ l, share: 1 }); };
  whole(documentLines({ moneyInAndOut, manualJournals }));

  if (basis === 'accruals') whole(documentLines({ invoices, creditNotes }));
  else {
    const linesOf = new Map();
    for (const l of documentLines({ invoices, creditNotes })) linesOf.set(l.id, [...(linesOf.get(l.id) ?? []), l]);
    const totalOf = new Map([...invoices.map((d) => [d.InvoiceID, figureCents(d.Total)]), ...creditNotes.map((d) => [d.CreditNoteID, figureCents(d.Total)])]);
    const paid = (id, cents, what) => {
      const lines = linesOf.get(id), total = totalOf.get(id);
      if (!lines || !total) { notCounted.push({ what, cents }); return; }
      for (const l of lines) counted.push({ l, share: cents / total });
    };
    for (const p of payments) {
      if (p.Status !== 'AUTHORISED' || !inPeriod(xeroDay(p.DateString ?? p.Date))) continue;
      const cents = figureCents(p.Amount) ?? 0, id = p.Invoice?.InvoiceID ?? p.CreditNote?.CreditNoteID;
      if (id) paid(id, cents, `A payment of ${p.Invoice?.InvoiceNumber ?? p.CreditNote?.CreditNoteNumber ?? 'an older bill or sale'} that Books has not read`);
    }
    // A credit note set against a bill or sale settles that much of both, on the day it was applied.
    for (const c of creditNotes) {
      if (!['AUTHORISED', 'PAID'].includes(c.Status)) continue;
      for (const a of c.Allocations ?? []) {
        if (!inPeriod(xeroDay(a.DateString ?? a.Date))) continue;
        const cents = figureCents(a.Amount) ?? 0;
        paid(c.CreditNoteID, cents, 'A credit note');
        if (a.Invoice?.InvoiceID) paid(a.Invoice.InvoiceID, cents, `Credit applied to ${a.Invoice.InvoiceNumber ?? 'an older bill or sale'} that Books has not read`);
      }
    }
  }

  const sales = [], purchases = [], odd = new Map();
  for (const { l, share } of counted) {
    if (!l.taxType) continue;
    const cls = CLASS[classOf.get(l.taxType) ?? String(l.taxType).toUpperCase()];
    // Debit-positive, as the ledger has it: a sale is a credit, a purchase a debit, whatever kind of document carried it.
    const side = SALE_SOURCES.has(l.source) ? -1 : 1;
    const tax = Math.round(side * l.taxCents * share), gross = Math.round(side * (l.netCents + l.taxCents) * share);
    if (!cls) { const k = l.taxType; const had = odd.get(k) ?? { taxType: k, lines: 0, grossCents: 0 }; had.lines += 1; had.grossCents += Math.abs(gross); odd.set(k, had); continue; }
    if (cls.side === 'sales') sales.push({ grossCents: cls.taxOnly ? 0 : -gross, gstCents: cls.gst ? -tax : 0, free: cls.free === true });
    else if (cls.side === 'purchases') purchases.push({ grossCents: cls.taxOnly ? 0 : gross, gstCents: cls.gst ? tax : 0, capital: cls.capital === true });
  }

  const runs = payRuns.filter((r) => r.PayRunStatus === 'POSTED' && inPeriod(xeroDay(r.PaymentDate)));
  const pay = (list) => ({ grossCents: list.reduce((t, r) => t + (figureCents(r.Wages) ?? 0), 0), withheldCents: list.reduce((t, r) => t + (figureCents(r.Tax) ?? 0), 0), payRuns: list.length });
  const months = [...new Set(runs.map((r) => xeroDay(r.PaymentDate).slice(0, 7)))].sort().map((month) => ({ month, ...pay(runs.filter((r) => xeroDay(r.PaymentDate).startsWith(month))) }));
  // The ATO takes whole dollars: cents are dropped, not rounded.
  const sum = (rows, f) => Math.trunc(rows.reduce((t, r) => t + f(r), 0) / 100);
  const wages = pay(runs);
  const labels = { G1: sum(sales, (r) => r.grossCents), G3: sum(sales.filter((r) => r.free), (r) => r.grossCents), G10: sum(purchases.filter((r) => r.capital), (r) => r.grossCents), G11: sum(purchases.filter((r) => !r.capital), (r) => r.grossCents),
    '1A': sum(sales, (r) => r.gstCents), '1B': sum(purchases, (r) => r.gstCents), W1: Math.trunc(wages.grossCents / 100), W2: Math.trunc(wages.withheldCents / 100) };
  const owed = labels['1A'] + labels.W2, figures = { form: 'bas', labels, '8A': owed, '8B': labels['1B'], net: owed - labels['1B'], direction: owed - labels['1B'] >= 0 ? 'pay' : 'refund' };
  const notPlaced = [...odd.values()];
  return { basis, from, to, figures, lines: counted.length, months, payRuns: runs.length, notPlaced, notCounted, complete: notPlaced.length === 0 && notCounted.length === 0 };
}

export { statementDue };
