// How supplier bills reach one store's Xero file today: how many sit at each step, whether the PDF is
// attached, and who made and approved the newest ones (from Xero's own history notes). Pure and look-only.
// It exists so Books does not enter a bill that another tool (Dext, Hubdoc, a person) already enters.

import { xeroDay, figureCents } from './xero.mjs';

const STEPS = [['DRAFT', 'Draft'], ['SUBMITTED', 'Awaiting approval'], ['AUTHORISED', 'Approved, not paid'], ['PAID', 'Paid']];
const TOOLS = [[/dext|receipt\s*bank/i, 'Dext'], [/hubdoc/i, 'Hubdoc'], [/stax books/i, 'Stax Books']];
const toolIn = (text) => TOOLS.find(([re]) => re.test(String(text ?? '')))?.[1] ?? null;
const daysApart = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const localDay = (value) => {
  const ms = /\/Date\((-?\d+)/.exec(String(value ?? ''));
  const t = ms ? Number(ms[1]) : Date.parse(/Z|[+-]\d\d:?\d\d$/.test(String(value)) ? value : `${value}Z`);
  return Number.isFinite(t) ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Adelaide', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t)) : null;
};

/** The newest bills worth asking Xero for the history of. */
export function billsToTrace(bills = [], limit = 8) {
  return bills.filter((b) => b?.Type === 'ACCPAY' && STEPS.some(([s]) => s === b.Status) && b.InvoiceID)
    .sort((a, b) => String(xeroDay(b.DateString ?? b.Date)).localeCompare(String(xeroDay(a.DateString ?? a.Date)))).slice(0, limit);
}

/**
 * @param {object} o
 * @param {Array} o.bills       Invoices as Xero returns them (any status)
 * @param {object} o.histories  { [InvoiceID]: HistoryRecords[] } for the bills from billsToTrace
 * @param {string} o.today      YYYY-MM-DD
 * @param {number} [o.days]     how far back to count, by bill date
 */
export function billFlow({ bills = [], histories = {}, today, days = 60 }) {
  const from = new Date(Date.parse(`${today}T00:00:00Z`) - days * 86400000).toISOString().slice(0, 10);
  const recent = bills.filter((b) => b?.Type === 'ACCPAY' && (xeroDay(b.DateString ?? b.Date) ?? '') >= from);
  const steps = STEPS.map(([status, label]) => {
    const rows = recent.filter((b) => b.Status === status);
    return { status, label, count: rows.length, totalCents: rows.reduce((t, b) => t + (figureCents(b.Total) ?? 0), 0) };
  });
  const counted = recent.filter((b) => STEPS.some(([s]) => s === b.Status));
  const traced = billsToTrace(bills, Infinity).filter((b) => histories[b.InvoiceID]).map((b) => {
    const notes = [...histories[b.InvoiceID]].sort((x, y) => String(x.DateUTCString ?? x.DateUTC).localeCompare(String(y.DateUTCString ?? y.DateUTC)));
    const made = notes.find((n) => /creat/i.test(n.Changes ?? '')) ?? notes[0] ?? null;
    const approved = notes.find((n) => /approv/i.test(n.Changes ?? '')) ?? null;
    const date = xeroDay(b.DateString ?? b.Date), madeDay = made ? localDay(made.DateUTCString ?? made.DateUTC) : null;
    return {
      supplierName: String(b.Contact?.Name ?? 'Unknown supplier'), number: String(b.InvoiceNumber ?? '').trim() || '(no number)', date, status: b.Status, hasPdf: b.HasAttachments === true,
      madeBy: made?.User ?? null, madeDay, madeWith: toolIn(`${made?.Details ?? ''} ${made?.User ?? ''}`) ?? notes.map((n) => toolIn(`${n.Details ?? ''} ${n.User ?? ''}`)).find(Boolean) ?? null,
      // Xero can make and approve a bill in one step: then the first note is the approval too.
      approvedBy: approved?.User ?? (b.Status !== 'DRAFT' && b.Status !== 'SUBMITTED' && notes.length === 1 ? made?.User ?? null : null),
      approvedDay: approved ? localDay(approved.DateUTCString ?? approved.DateUTC) : null,
      daysToEnter: date && madeDay ? daysApart(date, madeDay) : null,
    };
  });
  const tally = (key) => Object.entries(traced.reduce((t, r) => (r[key] ? { ...t, [r[key]]: (t[r[key]] ?? 0) + 1 } : t), {})).sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count }));
  return { from, days, total: counted.length, withPdf: counted.filter((b) => b.HasAttachments === true).length, steps, traced, madeWith: tally('madeWith'), madeBy: tally('madeBy'), approvedBy: tally('approvedBy') };
}
