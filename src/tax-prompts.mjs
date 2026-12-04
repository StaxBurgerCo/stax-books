// Three lawful ways to lower or defer what a store pays the tax office, worked out from what is really in its Xero file. Pure.
// (Owner, 5 Dec 2026: "when doing bas/reconciling you need to have deep reasoning that allows you to push for BAS/tax mitigation".)
//   payBefore   on a cash basis a bill's GST credit counts in the quarter the bill is paid: the unpaid bills that carry GST, by supplier
//   unclaimed   lines entered with no GST that look like they carried it: a list to check against the tax invoice, never a claim by itself
//   instalment  the company tax on this year's profit so far, to set against the income tax instalment the tax office asks for on the BAS
// Books prompts; it lodges nothing and changes nothing. Every amount is whole cents.

import { documentLines } from './xero-audit.mjs';
import { xeroDay, figureCents } from './xero.mjs';
import { plainPayee } from './week-costs.mjs';

export const COMPANY_TAX_BP = 2500;
const TAX_OFFICE = /\b(ato|australian tax(ation)? office|tax office)\b/i;
// Tax rate classes that claim a credit, and those that claim none.
const WITH_GST = new Set(['INPUT', 'CAPEXINPUT', 'GSTONIMPORTS', 'GSTONCAPIMPORTS']);
const NO_GST = new Set(['EXEMPTEXPENSES', 'EXEMPTCAPITAL', 'BASEXCLUDED', 'NONE', 'INPUTTAXED']);
// What a takeaway shop buys that carries GST whoever sells it. Most fresh food carries none, so food words are left out on purpose.
const TAXABLE_WORDS = [
  [/\b(rent|rental|lease|outgoings|deft|real estate|property group|realty)\b/i, 'shop rent'],
  [/\b(packag\w*|carton|cartons|clamshell|napkin|napkins|serviette\w*|straws?|cups?|lids?|bags?|foil|cling|wrap|gloves?|paper towel\w*|tray|trays|labels?)\b/i, 'packaging'],
  [/\b(coca|coke|cca|sprite|fanta|pepsi|schweppes|soft drinks?|post ?mix|syrup|energy drink|red bull|iced tea|juice)\b/i, 'drinks'],
  [/\b(merchant|tyro|eftpos|terminal)\b/i, 'card fees'],
  [/\b(doordash|door dash|uber|menulog|commission)\b/i, 'delivery commission'],
  [/\b(clean\w*|sanitis\w*|detergent|degreas\w*|chemical\w*|pest|waste|bin hire|grease trap|laundry|linen)\b/i, 'cleaning and waste'],
  [/\b(electricity|gas|co2|lpg|energy|power|telstra|optus|internet|nbn|phone|mobile)\b/i, 'power, gas and phones'],
  [/\b(repair\w*|maintenance|service call|electrician|plumb\w*|refrigerat\w*|install\w*)\b/i, 'repairs'],
  [/\b(software|subscription|licen[cs]e|hosting|advertis\w*|marketing|printing|signage|uniforms?)\b/i, 'services'],
];
const key = (name) => plainPayee(name).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/**
 * @param {object} o
 * @param {'cash'|'accruals'} o.basis
 * @param {string} o.today
 * @param {{ from, to }} o.period         the open activity statement period
 * @param {Array} o.invoices, o.moneyInAndOut, o.taxRates   as Xero returns them
 * @param {{ from, to, netCents, proven }|null} [o.yearToDate]  Xero's own profit for the tax year so far
 */
export function taxPrompts({ basis, today, period, invoices = [], moneyInAndOut = [], taxRates = [], yearToDate = null }) {
  const cents = (v) => figureCents(v) ?? 0;
  const classOf = new Map(taxRates.map((t) => [String(t.TaxType), String(t.ReportTaxType ?? t.TaxType).toUpperCase()]));
  const cls = (taxType) => classOf.get(String(taxType)) ?? String(taxType ?? '').toUpperCase();

  // 1. Bills to pay before the period ends. Cash basis only: on accruals the credit already counted on the bill's date.
  let payBefore = null;
  if (basis === 'cash') {
    const by = new Map(), staleBefore = addDays(today, -60);
    for (const b of invoices) {
      if (b?.Type !== 'ACCPAY' || b.Status !== 'AUTHORISED' || TAX_OFFICE.test(b.Contact?.Name ?? '')) continue;
      const due = cents(b.AmountDue), total = cents(b.Total), gst = total > 0 ? Math.round((cents(b.TotalTax) * due) / total) : 0;
      if (!(due > 0) || !(gst > 0)) continue;
      const k = key(b.Contact?.Name) || 'unnamed', r = by.get(k) ?? { who: plainPayee(b.Contact?.Name ?? '').slice(0, 60) || 'No name in Xero', bills: 0, owingCents: 0, gstCents: 0, oldest: null, oldBills: 0, oldGstCents: 0 };
      const date = xeroDay(b.DateString ?? b.Date);
      r.bills += 1; r.owingCents += due; r.gstCents += gst; if (date && (!r.oldest || date < r.oldest)) r.oldest = date;
      // A bill still open two months on has most likely been paid (a direct debit, say) and never matched in Xero: the ask is to match it, not pay it.
      if (date && date < staleBefore) { r.oldBills += 1; r.oldGstCents += gst; }
      by.set(k, r);
    }
    const suppliers = [...by.values()].sort((a, b) => b.gstCents - a.gstCents || a.who.localeCompare(b.who));
    payBefore = { by: period.to, bills: suppliers.reduce((t, s) => t + s.bills, 0), owingCents: suppliers.reduce((t, s) => t + s.owingCents, 0), gstCents: suppliers.reduce((t, s) => t + s.gstCents, 0),
      oldBills: suppliers.reduce((t, s) => t + s.oldBills, 0), oldGstCents: suppliers.reduce((t, s) => t + s.oldGstCents, 0),
      // The cheapest credit first: the most GST for each dollar paid out.
      suppliers: suppliers.slice(0, 15) };
  }

  // 2. Lines entered with no GST that look like they carried it. Two tests, each stated on the row:
  //    "usually has GST": nine dollars in ten from this supplier carry GST, so the lines without it stand out;
  //    a word on the line (packaging, drinks, card fees and so on) that is taxable whoever sells it.
  const lines = documentLines({ invoices, moneyInAndOut }).filter((l) => (l.source === 'bill' || l.source === 'spend money') && l.taxType && l.date && !TAX_OFFICE.test(l.contact ?? ''));
  const supplier = new Map();
  for (const l of lines) {
    const k = key(l.contact); if (!k) continue;
    const s = supplier.get(k) ?? { who: plainPayee(l.contact).slice(0, 60), withCents: 0, withoutCents: 0, without: [] };
    const c = cls(l.taxType), amount = Math.abs(l.netCents + l.taxCents);
    if (WITH_GST.has(c) && l.taxCents !== 0) s.withCents += amount;
    else if (NO_GST.has(c) || l.taxCents === 0) { s.withoutCents += amount; if (l.netCents > 0) s.without.push(l); }
    supplier.set(k, s);
  }
  const rows = [];
  for (const s of supplier.values()) {
    const all = s.withCents + s.withoutCents, mostly = all > 0 && s.withCents * 10 >= all * 9 && s.withCents > 0;
    const hits = [];
    for (const l of s.without) {
      if (l.netCents < 2000) continue; // under $20 is not worth a look
      const word = TAXABLE_WORDS.find(([re]) => re.test(`${l.description} ${s.who}`))?.[1] ?? null;
      if (mostly || word) hits.push({ l, why: word ?? 'usually has GST' });
    }
    if (!hits.length) continue;
    const total = hits.reduce((t, h) => t + h.l.netCents, 0);
    // If the amount entered had GST inside it, one eleventh of it is the credit.
    rows.push({ who: s.who, lines: hits.length, cents: total, possibleGstCents: Math.round(total / 11), why: [...new Set(hits.map((h) => h.why))].slice(0, 3).join(', '), from: hits.map((h) => h.l.date).sort()[0], to: hits.map((h) => h.l.date).sort().at(-1) });
  }
  rows.sort((a, b) => b.possibleGstCents - a.possibleGstCents || a.who.localeCompare(b.who));
  const dates = lines.map((l) => l.date).sort();
  const unclaimed = { from: dates[0] ?? null, to: dates.at(-1) ?? null, linesRead: lines.length, suppliers: rows.slice(0, 20), lines: rows.reduce((t, r) => t + r.lines, 0), cents: rows.reduce((t, r) => t + r.cents, 0), possibleGstCents: rows.reduce((t, r) => t + r.possibleGstCents, 0),
    // A credit can be claimed for four years from the statement it belonged to; bills paid in the quarter four years back fall off after this statement.
    expiring: { paidFrom: `${Number(period.from.slice(0, 4)) - 4}${period.from.slice(4)}`, paidTo: `${Number(period.to.slice(0, 4)) - 4}${period.to.slice(4)}` } };

  // 3. Company tax on the year so far, to set against the income tax instalment on the statement. Xero's own profit, nothing projected into the
  //    figure itself; "pace" is the same profit carried to twelve months at the rate so far and is marked as that.
  let instalment = null;
  if (yearToDate && Number.isInteger(yearToDate.netCents)) {
    const days = Math.round((Date.parse(`${yearToDate.to}T00:00:00Z`) - Date.parse(`${yearToDate.from}T00:00:00Z`)) / 86400000) + 1;
    const taxSoFar = Math.max(0, Math.round((yearToDate.netCents * COMPANY_TAX_BP) / 10000));
    const paceTax = days >= 28 ? Math.max(0, Math.round((taxSoFar * 365) / days)) : null;
    instalment = { from: yearToDate.from, to: yearToDate.to, days, profitCents: yearToDate.netCents, proven: yearToDate.proven === true, rateBp: COMPANY_TAX_BP, taxSoFarCents: taxSoFar,
      paceTaxCents: paceTax, paceQuarterCents: paceTax === null ? null : Math.round(paceTax / 4),
      // A varied instalment is safe from interest when the year's estimate is at least 85% of the tax the year really ends on.
      safeFloorBp: 8500 };
  }
  return { asAt: today, periodEnd: period.to, daysLeft: Math.max(0, Math.round((Date.parse(`${period.to}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000)), nextDue: addDays(period.to, 59), payBefore, unclaimed, instalment };
}
