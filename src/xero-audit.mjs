// Looks over how a Xero organisation is set up and lists what to change so the profit and loss
// reads clearly for a burger shop: sales, then food cost, then labour, then the rest.
// Read-only and pure: Xero data in, findings out. Nothing is changed in Xero by this file.

const P_AND_L = new Set(['REVENUE', 'SALES', 'OTHERINCOME', 'DIRECTCOSTS', 'EXPENSE', 'OVERHEADS', 'DEPRECIATN']);
const INCOME = new Set(['REVENUE', 'SALES']);
const COSTS = new Set(['DIRECTCOSTS', 'EXPENSE', 'OVERHEADS']);
const WORDS = {
  food: /food|ingredient|meat|produce|grocer|bakery|bun|dairy|cost of goods|cogs|purchases/i,
  drinks: /drink|beverage|soft\s*drink|coffee/i,
  packaging: /packag|consumable|takeaway/i,
  wages: /wage|salar|payroll/i,
  superannuation: /super/i,
  delivery: /uber|door\s*dash|menulog|delivery|commission/i,
  merchant: /merchant|eftpos|card fee|tyro|square|bank fee/i,
  dump: /\bgeneral (expenses?|costs?|purchases?)\b|^general$|sundry|miscellaneous|^other\b|suspense|uncoded|unallocated|ask my accountant/i,
};
const GST_ON_INCOME = new Set(['OUTPUT', 'OUTPUT2']);
const NO_GST = new Set(['BASEXCLUDED', 'NONE']);
const tidy = (name) => String(name ?? '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').replace(/\b(expenses?|costs?|fees?|and|the)\b/g, '').replace(/\s+/g, ' ').trim();

/**
 * @param {object} input
 * @param {string} input.store
 * @param {Array}  input.accounts   Xero Accounts
 * @param {Array}  [input.pnl]      rows from reportRows for the last 12 months
 * @param {Array}  [input.otherAccounts]  the other store's accounts, to compare line by line
 * @param {object} [input.limits]   { dumpRate: 0.02 }
 * @returns {{ store, findings: Array, counts: { fix, improve, note } }}
 *   finding: { code, level: 'fix'|'improve'|'note', title, why, accounts: string[] }
 */
export function auditSetup({ store, accounts, pnl = null, otherAccounts = null, limits = {} }) {
  const findings = [];
  const add = (level, code, title, why, list = []) => findings.push({ code, level, title, why, accounts: list.map(label) });
  const label = (a) => (a.Code ? `${a.Code} ${a.Name}` : a.Name);
  const live = accounts.filter((a) => a.Status !== 'ARCHIVED' && a.Status !== 'DELETED' && P_AND_L.has(a.Type));
  const of = (types) => live.filter((a) => types.has(a.Type));
  const named = (list, pattern) => list.filter((a) => pattern.test(a.Name ?? ''));
  const spend = new Map((pnl ?? []).map((r) => [r.accountId, r.cents]));

  // 1. Food cost has to sit above the line so the report shows a gross profit.
  const direct = of(new Set(['DIRECTCOSTS']));
  if (direct.length === 0) add('fix', 'no-direct-costs', 'No cost of sales accounts', 'Without them the report cannot show gross profit: food sits mixed in with rent and power.');
  for (const [key, title] of [['food', 'food'], ['drinks', 'drinks'], ['packaging', 'packaging']]) {
    const anywhere = named(of(COSTS), WORDS[key]);
    if (named(direct, WORDS[key]).length === 0) {
      if (anywhere.length) add('fix', `${key}-below-line`, `Move ${title} into cost of sales`, `It is set as an overhead, so food cost % and gross profit are wrong.`, anywhere);
      else add('improve', `${key}-missing`, `Add a cost of sales account for ${title}`, `So ${title} cost shows on its own line each week.`);
    }
  }

  // 2. Labour: wages and super each on their own line.
  const wages = named(of(COSTS), WORDS.wages).filter((a) => !WORDS.superannuation.test(a.Name));
  const superAccounts = named(of(COSTS), WORDS.superannuation);
  if (wages.length === 0) add('fix', 'wages-missing', 'No wages account', 'Labour % cannot be worked out.');
  if (superAccounts.length === 0) add('improve', 'super-missing', 'No superannuation expense account', 'Super is part of labour cost and should show beside wages.');
  const gstOnWages = [...wages, ...superAccounts].filter((a) => a.TaxType && !NO_GST.has(a.TaxType));
  if (gstOnWages.length) add('fix', 'wages-tax', 'Wages or super carry a GST code', 'Wages and super are outside GST. A GST code here puts wrong figures on the BAS.', gstOnWages);

  // 3. Sales: in store and each delivery app apart, all with GST on income.
  const sales = of(INCOME);
  if (sales.length === 0) add('fix', 'no-sales', 'No sales account', 'Nothing to report sales against.');
  else if (named(sales, WORDS.delivery).length === 0) add('improve', 'sales-not-split', 'Split sales by channel', 'One sales line hides how much comes through delivery apps, which keep a commission.', sales);
  const salesTax = sales.filter((a) => a.TaxType && !GST_ON_INCOME.has(a.TaxType));
  if (salesTax.length) add('fix', 'sales-tax', 'Sales accounts without GST on income', 'Burger sales carry GST. Another code under-reports GST on the BAS.', salesTax);

  // 4. What the delivery apps and card providers keep.
  if (named(of(COSTS), WORDS.delivery).length === 0) add('improve', 'delivery-fees-missing', 'Add an account for delivery app commission', 'So sales show in full and the commission shows as a cost, instead of only the net payout.');
  if (named(of(COSTS), WORDS.merchant).length === 0) add('improve', 'merchant-fees-missing', 'Add an account for card and bank fees', 'So the difference between the till and the bank has a home.');

  // 5. Catch-all accounts that swallow detail.
  const dumps = named(of(COSTS), WORDS.dump);
  if (pnl) {
    const totalCosts = of(COSTS).reduce((t, a) => t + Math.abs(spend.get(a.AccountID) ?? 0), 0);
    const heavy = dumps.filter((a) => totalCosts > 0 && Math.abs(spend.get(a.AccountID) ?? 0) / totalCosts > (limits.dumpRate ?? 0.02));
    if (heavy.length) add('fix', 'catch-all', 'Too much sits in catch-all accounts', 'Money coded to general or sundry cannot be explained on the report.', heavy);
    const unused = live.filter((a) => !a.SystemAccount && !(spend.get(a.AccountID)));
    if (unused.length) add('note', 'unused', `${unused.length} account${unused.length === 1 ? '' : 's'} with nothing in 12 months`, 'Archiving them shortens the report and stops mis-coding.', unused);
  } else if (dumps.length) add('note', 'catch-all', 'Catch-all accounts exist', 'Check how much is coded to them.', dumps);

  // 6. Housekeeping.
  const seen = new Map();
  for (const a of live) { const key = `${a.Type}|${tidy(a.Name)}`; seen.set(key, [...(seen.get(key) ?? []), a]); }
  const twins = [...seen.values()].filter((list) => list.length > 1).flat();
  if (twins.length) add('improve', 'duplicates', 'Accounts that look like duplicates', 'The same cost split across two lines.', twins);
  const uncoded = live.filter((a) => !a.Code);
  if (uncoded.length) add('note', 'no-code', 'Accounts without a code', 'Codes keep the report in a fixed order.', uncoded);

  // 7. Both stores should use the same chart so they compare line by line.
  if (otherAccounts) {
    const otherKeys = new Set(otherAccounts.filter((a) => a.Status !== 'ARCHIVED' && P_AND_L.has(a.Type)).map((a) => `${a.Code ?? ''}|${tidy(a.Name)}`));
    const only = live.filter((a) => !otherKeys.has(`${a.Code ?? ''}|${tidy(a.Name)}`));
    if (only.length) add('improve', 'stores-differ', 'Accounts the other store does not have', 'With the same accounts in both, the two stores compare line by line.', only);
  }

  const order = { fix: 0, improve: 1, note: 2 };
  findings.sort((a, b) => order[a.level] - order[b.level]);
  return { store, findings, counts: { fix: findings.filter((f) => f.level === 'fix').length, improve: findings.filter((f) => f.level === 'improve').length, note: findings.filter((f) => f.level === 'note').length } };
}

// ---------------------------------------------------------------------------------------------
// The rest of the setup audit: do the two stores match, how things have been coded, what is not
// reconciled, and the profit and loss laid out the clear way. All pure: Xero data in, findings
// out, every figure a sum of Xero's own figures in whole cents. Nothing here guesses.
// ---------------------------------------------------------------------------------------------

const LABOUR = /wage|salar|payroll|superannuation|\bsuper\b|work\s*cover|workers?\s*comp|return\s*to\s*work|leave|staff (meal|amenit|train|uniform)/i;
const CHANNELS = [['Loke', /loke/i], ['Uber Eats', /uber/i], ['DoorDash', /door\s*dash/i], ['Menulog', /menulog/i], ['Online orders', /online|loke|web\s*order|app order/i], ['Catering', /cater/i]];
const TEN_PERCENT = new Set(['OUTPUT', 'INPUT', 'CAPEXINPUT', 'OUTPUT2', 'INPUT2']);
const CLEARING = /clearing|suspense|rounding|unallocated|historical adjustment|tracking transfers/i;
const liveAccount = (a) => a.Status !== 'ARCHIVED' && a.Status !== 'DELETED';
const cents = (value) => { const n = Number(value); if (!Number.isFinite(n)) return 0; return Math.round(n * 100); };
const day = (value) => { const ms = /\/Date\((-?\d+)/.exec(String(value ?? '')); if (ms) return new Date(Number(ms[1])).toISOString().slice(0, 10); const t = /^(\d{4}-\d{2}-\d{2})/.exec(String(value ?? '')); return t ? t[1] : null; };

const CSV_TYPES = { 'revenue': 'REVENUE', 'sales': 'SALES', 'other income': 'OTHERINCOME', 'direct costs': 'DIRECTCOSTS', 'expense': 'EXPENSE', 'overhead': 'OVERHEADS', 'depreciation': 'DEPRECIATN', 'bank': 'BANK', 'current asset': 'CURRENT', 'fixed asset': 'FIXED', 'inventory': 'INVENTORY', 'non-current asset': 'NONCURRENT', 'prepayment': 'PREPAYMENT', 'current liability': 'CURRLIAB', 'liability': 'LIABILITY', 'non-current liability': 'TERMLIAB', 'equity': 'EQUITY', 'accounts receivable': 'CURRENT', 'accounts payable': 'CURRLIAB', 'gst': 'CURRLIAB', 'historical': 'CURRLIAB', 'retained earnings': 'EQUITY', 'rounding': 'CURRLIAB', 'tracking': 'CURRLIAB', 'unpaid expense claims': 'CURRLIAB', 'wages payable': 'PAYGLIABILITY', 'wages expense': 'WAGESEXPENSE', 'superannuation expense': 'SUPERANNUATIONEXPENSE', 'superannuation liability': 'SUPERANNUATIONLIABILITY', 'payg liability': 'PAYGLIABILITY' };
const CSV_TAX = { 'gst on income': 'OUTPUT', 'gst on expenses': 'INPUT', 'gst on capital': 'CAPEXINPUT', 'gst free income': 'EXEMPTOUTPUT', 'gst free expenses': 'EXEMPTEXPENSES', 'gst free capital': 'EXEMPTCAPITAL', 'gst free exports': 'EXEMPTEXPORT', 'bas excluded': 'BASEXCLUDED', 'input taxed': 'INPUTTAXED', 'gst on imports': 'GSTONIMPORTS', 'gst on capital imports': 'GSTONCAPIMPORTS' };

function csvRows(text) {
  const rows = []; let row = [], cell = '', quoted = false;
  const s = String(text).replace(/^﻿/, '');
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (quoted) { if (c === '"' && s[i + 1] === '"') { cell += '"'; i += 1; } else if (c === '"') quoted = false; else cell += c; }
    else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i += 1; row.push(cell); cell = ''; if (row.some((x) => x !== '')) rows.push(row); row = []; }
    else cell += c;
  }
  row.push(cell); if (row.some((x) => x !== '')) rows.push(row);
  return rows;
}

/**
 * Read the Chart of Accounts file Xero exports (Accounting, Chart of accounts, Export) into the
 * same shape the Xero link gives. An account type or tax code this file does not know is refused
 * by name rather than guessed.
 */
export function accountsFromCsv(text) {
  const [head, ...rows] = csvRows(text);
  if (!head) throw new Error('The file is empty.');
  const col = (name) => head.findIndex((h) => h.replace(/^\*/, '').trim().toLowerCase() === name);
  const at = { code: col('code'), name: col('name'), type: col('type'), tax: col('tax code'), description: col('description') };
  if (at.code < 0 || at.name < 0 || at.type < 0) throw new Error('This is not a Xero Chart of Accounts export: it needs Code, Name and Type columns.');
  return rows.map((r) => {
    const type = CSV_TYPES[String(r[at.type] ?? '').trim().toLowerCase()];
    if (!type) throw new Error(`Unknown account type "${r[at.type]}" on ${r[at.code]} ${r[at.name]}.`);
    const taxText = at.tax < 0 ? '' : String(r[at.tax] ?? '').trim();
    const tax = taxText === '' ? null : CSV_TAX[taxText.toLowerCase().replace(/\s*\(\d+(\.\d+)?%\)$/, '')];
    if (tax === undefined) throw new Error(`Unknown tax code "${taxText}" on ${r[at.code]} ${r[at.name]}.`);
    const code = String(r[at.code] ?? '').trim();
    return { AccountID: `csv:${code || r[at.name]}`, Code: code, Name: String(r[at.name] ?? '').trim(), Type: type, TaxType: tax, Status: 'ACTIVE', Description: at.description < 0 ? '' : String(r[at.description] ?? '').trim() };
  });
}

/**
 * Line the two stores' charts up, account by account.
 * @returns {{ same: number, differences: Array<{ kind, code, a, b }> }}
 *   kind: 'only-a' | 'only-b' | 'name' | 'type' | 'tax' | 'code' (same name, different code)
 */
export function compareCharts(a, b) {
  const pick = (x) => (x ? { code: x.Code ?? '', name: x.Name, type: x.Type, tax: x.TaxType ?? null, onPnl: P_AND_L.has(x.Type) } : null);
  const A = a.filter(liveAccount), B = b.filter(liveAccount);
  const byCodeB = new Map(B.filter((x) => x.Code).map((x) => [x.Code, x]));
  const byNameB = new Map(B.map((x) => [tidy(x.Name), x]));
  const matchedB = new Set();
  const differences = []; let same = 0;
  const codesA = new Set(A.filter((x) => x.Code).map((x) => x.Code));
  for (const x of A) {
    // Match by code first. With no account on that code in the other store, fall back to the
    // same name and type on a code this store does not use: the same account, numbered differently.
    let y = x.Code ? byCodeB.get(x.Code) : null;
    let moved = false;
    if (!y) {
      const named = byNameB.get(tidy(x.Name));
      if (named && named.Type === x.Type && !matchedB.has(named) && !(named.Code && codesA.has(named.Code))) { y = named; moved = true; }
    }
    if (!y || matchedB.has(y)) { differences.push({ kind: 'only-a', code: x.Code ?? '', a: pick(x), b: null }); continue; }
    matchedB.add(y);
    const before = differences.length;
    if (moved) differences.push({ kind: 'code', code: x.Code ?? '', a: pick(x), b: pick(y) });
    else if (tidy(x.Name) !== tidy(y.Name)) differences.push({ kind: 'name', code: x.Code, a: pick(x), b: pick(y) });
    if (x.Type !== y.Type) differences.push({ kind: 'type', code: x.Code ?? '', a: pick(x), b: pick(y) });
    if ((x.TaxType ?? null) !== (y.TaxType ?? null)) differences.push({ kind: 'tax', code: x.Code ?? '', a: pick(x), b: pick(y) });
    if (differences.length === before) same += 1;
  }
  for (const y of B) if (!matchedB.has(y)) differences.push({ kind: 'only-b', code: y.Code ?? '', a: null, b: pick(y) });
  return { same, differences };
}

/**
 * Every coded line from bills, sales invoices, credit notes, spend and receive money, and manual journals, in one shape.
 * `netCents` is the amount as written on the document. `debitCents` is what the line does to the account:
 * positive adds to a cost (or takes from income), negative adds to income (or takes from a cost).
 */
export function documentLines({ invoices = [], moneyInAndOut = [], manualJournals = [], creditNotes = [] }) {
  const out = [];
  // `side` is +1 when the document debits its lines (bills, spend money, journals as written) and -1 when it credits them (sales, receive money).
  const push = (source, doc, id, number, lines, amountTypes, sign = 1, side = 1) => {
    for (const line of lines ?? []) {
      if (!line.AccountCode) continue;
      const amount = sign * cents(line.LineAmount), tax = sign * cents(line.TaxAmount);
      out.push({ source, id, number: number ?? null, date: day(doc.DateString ?? doc.Date), contact: doc.Contact?.Name ?? null, accountCode: String(line.AccountCode), taxType: line.TaxType ?? null,
        netCents: amountTypes === 'Inclusive' ? amount - tax : amount, taxCents: tax, debitCents: side * (amountTypes === 'Inclusive' ? amount - tax : amount), description: line.Description ?? '' });
    }
  };
  for (const d of invoices) if (['AUTHORISED', 'PAID'].includes(d.Status)) push(d.Type === 'ACCPAY' ? 'bill' : 'sales invoice', d, d.InvoiceID, d.InvoiceNumber, d.LineItems, d.LineAmountTypes, 1, d.Type === 'ACCPAY' ? 1 : -1);
  for (const d of moneyInAndOut) if (d.Status === 'AUTHORISED') push(String(d.Type).startsWith('SPEND') ? 'spend money' : 'receive money', d, d.BankTransactionID, d.Reference, d.LineItems, d.LineAmountTypes, 1, String(d.Type).startsWith('SPEND') ? 1 : -1);
  // A credit note takes away from what the bill or sale put on the account, so its lines are negative.
  for (const d of creditNotes) if (['AUTHORISED', 'PAID'].includes(d.Status)) push(d.Type === 'ACCPAYCREDIT' ? 'supplier credit note' : 'customer credit note', d, d.CreditNoteID, d.CreditNoteNumber, d.LineItems, d.LineAmountTypes, -1, d.Type === 'ACCPAYCREDIT' ? 1 : -1);
  for (const d of manualJournals) if (d.Status === 'POSTED') push('manual journal', d, d.ManualJournalID, d.Narration, d.JournalLines, d.LineAmountTypes);
  return out;
}

/**
 * How things have actually been coded, against the chart.
 * @returns {{ lines: number, findings: Array<{ code, level, title, why, items: Array }> }}
 */
export function auditCoding({ accounts, lines }) {
  const findings = [];
  const byCode = new Map(accounts.filter((a) => a.Code).map((a) => [String(a.Code), a]));
  const name = (code) => { const a = byCode.get(code); return a ? `${code} ${a.Name}` : code; };
  const total = (list) => list.reduce((t, l) => t + l.netCents, 0);
  const group = (list, key) => { const m = new Map(); for (const l of list) { const k = key(l); m.set(k, [...(m.get(k) ?? []), l]); } return m; };
  const add = (level, code, title, why, items) => { if (items.length) findings.push({ code, level, title, why, items }); };
  const sample = (list) => list.slice(0, 5).map((l) => ({ source: l.source, number: l.number, date: l.date, contact: l.contact, netCents: l.netCents }));

  const gone = lines.filter((l) => !byCode.has(l.accountCode) || !liveAccount(byCode.get(l.accountCode)));
  add('fix', 'coded-to-missing-account', 'Lines coded to an account that is archived or not in the chart', 'They still count on the report but nobody can code to that account now, so it is probably an old mistake.',
    [...group(gone, (l) => l.accountCode)].map(([code, list]) => ({ account: name(code), lines: list.length, netCents: total(list), examples: sample(list) })));

  const known = lines.filter((l) => byCode.has(l.accountCode));
  const labourGst = known.filter((l) => { const a = byCode.get(l.accountCode); return COSTS.has(a.Type) && (WORDS.wages.test(a.Name) || WORDS.superannuation.test(a.Name)) && TEN_PERCENT.has(l.taxType); });
  add('fix', 'gst-on-wages', 'GST claimed on wages or super', 'Wages and super carry no GST. These lines overstate the GST credit on the BAS.',
    [...group(labourGst, (l) => l.accountCode)].map(([code, list]) => ({ account: name(code), lines: list.length, netCents: total(list), taxCents: list.reduce((t, l) => t + l.taxCents, 0), examples: sample(list) })));

  const salesNoGst = known.filter((l) => INCOME.has(byCode.get(l.accountCode).Type) && l.taxType && !GST_ON_INCOME.has(l.taxType));
  add('fix', 'sales-without-gst', 'Sales lines coded without GST', 'Burger sales carry GST. These lines leave GST off the BAS.',
    [...group(salesNoGst, (l) => `${l.accountCode}|${l.taxType}`)].map(([, list]) => ({ account: name(list[0].accountCode), taxType: list[0].taxType, lines: list.length, netCents: total(list), examples: sample(list) })));

  const wrongGst = known.filter((l) => TEN_PERCENT.has(l.taxType) && Math.abs(l.taxCents * 10 - l.netCents) > 10);
  add('fix', 'gst-not-ten-percent', 'Lines where the GST is not one tenth of the amount', 'The GST was typed over or the line mixes taxable and GST-free items. The BAS figure is off by the difference.',
    [...group(wrongGst, (l) => l.accountCode)].map(([code, list]) => ({ account: name(code), lines: list.length, netCents: total(list), taxCents: list.reduce((t, l) => t + l.taxCents, 0), examples: sample(list) })));

  const offDefault = known.filter((l) => { const a = byCode.get(l.accountCode); return a.TaxType && l.taxType && l.taxType !== a.TaxType && P_AND_L.has(a.Type); });
  add('note', 'tax-differs-from-account', 'Lines using a different tax code from the account’s own', 'Often right (fresh food is GST-free, packaged drinks are not), but worth a look where one account mixes many codes.',
    [...group(offDefault, (l) => `${l.accountCode}|${l.taxType}`)].map(([, list]) => ({ account: name(list[0].accountCode), accountTax: byCode.get(list[0].accountCode).TaxType, taxType: list[0].taxType, lines: list.length, netCents: total(list) })));

  const dumped = known.filter((l) => { const a = byCode.get(l.accountCode); return COSTS.has(a.Type) && WORDS.dump.test(a.Name); });
  add('improve', 'coded-to-catch-all', 'Lines coded to a catch-all account', 'Each of these belongs on a named line. Recoding them makes the report explain itself.',
    [...group(dumped, (l) => `${l.accountCode}|${l.contact ?? '(no name)'}`)].map(([, list]) => ({ account: name(list[0].accountCode), contact: list[0].contact ?? '(no name)', lines: list.length, netCents: total(list) })).sort((x, y) => Math.abs(y.netCents) - Math.abs(x.netCents)));

  const split = [];
  for (const [contact, list] of group(known.filter((l) => l.contact && l.source !== 'manual journal' && P_AND_L.has(byCode.get(l.accountCode).Type)), (l) => l.contact)) {
    if (list.length < 5) continue;
    const per = [...group(list, (l) => l.accountCode)].map(([code, ls]) => ({ account: name(code), lines: ls.length, netCents: total(ls) })).sort((x, y) => y.lines - x.lines);
    const odd = per.slice(1).filter((p) => p.lines * 5 <= list.length);
    if (odd.length) split.push({ contact, usual: per[0], unusual: odd });
  }
  add('note', 'supplier-coded-two-ways', 'A supplier usually coded one way, sometimes another', 'The odd ones out may be mis-coded.', split);

  const order = { fix: 0, improve: 1, note: 2 };
  findings.sort((a, b) => order[a.level] - order[b.level]);
  return { lines: lines.length, findings };
}

/**
 * What Xero holds that has not been matched to the bank, per bank account.
 * Money out is negative. `isBank` is false for a loan or tax account that payments were made from:
 * those have no bank feed, so their items can never be reconciled. Bank statement lines waiting to be matched are not included: Xero does
 * not give them to outside software, so `statementLinesRead` is always false.
 */
export function unreconciledSummary({ unreconciled, accounts, today }) {
  const names = new Map(accounts.map((a) => [a.AccountID, a.Code ? `${a.Code} ${a.Name}` : a.Name]));
  const realBanks = new Set(accounts.filter((a) => a.Type === 'BANK').map((a) => a.AccountID));
  const items = [];
  for (const t of unreconciled.moneyInAndOut ?? []) items.push({ kind: String(t.Type).startsWith('SPEND') ? 'spend money' : 'receive money', bank: t.BankAccount?.AccountID, date: day(t.DateString ?? t.Date), who: t.Contact?.Name ?? null, ref: t.Reference ?? null, cents: cents(t.Total) * (String(t.Type).startsWith('SPEND') ? -1 : 1) });
  for (const p of unreconciled.payments ?? []) { const out = ['ACCPAYPAYMENT', 'APCREDITPAYMENT', 'APOVERPAYMENTPAYMENT', 'APPREPAYMENTPAYMENT', 'ARCREDITPAYMENT'].includes(p.PaymentType); items.push({ kind: 'payment', bank: p.Account?.AccountID, date: day(p.Date), who: p.Invoice?.Contact?.Name ?? null, ref: p.Reference ?? p.Invoice?.InvoiceNumber ?? null, cents: cents(p.Amount) * (out ? -1 : 1) }); }
  for (const t of unreconciled.transfers ?? []) {
    if (t.FromIsReconciled === false) items.push({ kind: 'transfer out', bank: t.FromBankAccount?.AccountID, date: day(t.DateString ?? t.Date), who: null, ref: t.Reference ?? null, cents: -cents(t.Amount) });
    if (t.ToIsReconciled === false) items.push({ kind: 'transfer in', bank: t.ToBankAccount?.AccountID, date: day(t.DateString ?? t.Date), who: null, ref: t.Reference ?? null, cents: cents(t.Amount) });
  }
  const age = (d) => (d ? Math.floor((Date.parse(today) - Date.parse(d)) / 86_400_000) : null);
  const banks = new Map();
  for (const item of items) {
    const b = banks.get(item.bank) ?? { bank: names.get(item.bank) ?? '(unknown bank account)', isBank: realBanks.has(item.bank), count: 0, moneyInCents: 0, moneyOutCents: 0, oldest: null, over30Days: 0, over90Days: 0, items: [] };
    b.count += 1; if (item.cents >= 0) b.moneyInCents += item.cents; else b.moneyOutCents += item.cents;
    if (item.date && (!b.oldest || item.date < b.oldest)) b.oldest = item.date;
    const a = age(item.date); if (a !== null && a > 30) b.over30Days += 1; if (a !== null && a > 90) b.over90Days += 1;
    b.items.push({ kind: item.kind, date: item.date, who: item.who, ref: item.ref, cents: item.cents });
    banks.set(item.bank, b);
  }
  for (const b of banks.values()) b.items.sort((x, y) => String(x.date).localeCompare(String(y.date)));
  return { asOf: today, count: items.length, statementLinesRead: false, banks: [...banks.values()].sort((x, y) => y.count - x.count) };
}

/** Balances sitting in clearing, suspense and rounding accounts. These should be nil. */
export function clearingBalances({ accounts, trialBalance }) {
  const byId = new Map(accounts.map((a) => [a.AccountID, a]));
  return (trialBalance?.rows ?? []).map((r) => ({ account: byId.get(r.accountId), r }))
    .filter(({ account, r }) => CLEARING.test(account?.Name ?? r.name) && r.debitCents !== r.creditCents)
    .map(({ account, r }) => ({ account: account?.Code ? `${account.Code} ${account.Name}` : r.name, balanceCents: r.debitCents - r.creditCents }));
}

/** Where an account sits on the clear profit and loss. */
export function placeAccount(account) {
  if (!account) return { group: 'unplaced', line: null };
  const n = account.Name ?? '';
  if (INCOME.has(account.Type)) return { group: 'sales', line: (CHANNELS.find(([, p]) => p.test(n)) ?? ['In store'])[0] };
  if (account.Type === 'OTHERINCOME') return { group: 'otherIncome', line: null };
  if (LABOUR.test(n) && (COSTS.has(account.Type) || /WAGES|SUPER/.test(account.Type))) return { group: 'labour', line: null };
  if (account.Type === 'DIRECTCOSTS') return { group: 'foodCost', line: null };
  if (COSTS.has(account.Type) || account.Type === 'DEPRECIATN') return { group: 'runningCosts', line: null };
  return { group: 'unplaced', line: null };
}

/**
 * Xero's monthly profit and loss re-laid as sales by channel, food cost, labour, running costs.
 * Only a re-ordering of Xero's own rows: each month is checked back to Xero's net profit, and a
 * month that does not come back to the cent says so instead of showing a result.
 * @param {Array} months [{ month, rows, totals }] from xero.profitAndLossByMonth
 */
export function clearPnl({ accounts, months }) {
  const byId = new Map(accounts.map((a) => [a.AccountID, a]));
  const groups = ['sales', 'otherIncome', 'foodCost', 'labour', 'runningCosts', 'unplaced'];
  const lines = new Map();
  const out = months.map(({ month, rows, totals }) => {
    const sum = Object.fromEntries(groups.map((g) => [g, 0]));
    const channels = {};
    for (const row of rows) {
      const account = byId.get(row.accountId);
      const place = placeAccount(account);
      sum[place.group] += row.cents;
      if (place.group === 'sales') channels[place.line] = (channels[place.line] ?? 0) + row.cents;
      const key = row.accountId;
      const line = lines.get(key) ?? { group: place.group, channel: place.line, account: account?.Code ? `${account.Code} ${account.Name}` : row.name, byMonth: {} };
      line.byMonth[month] = (line.byMonth[month] ?? 0) + row.cents;
      lines.set(key, line);
    }
    const net = sum.sales + sum.otherIncome - sum.foodCost - sum.labour - sum.runningCosts;
    const xeroNet = Object.entries(totals ?? {}).find(([label]) => /^net (profit|loss)$/i.test(label))?.[1] ?? null;
    const agrees = sum.unplaced !== 0 || xeroNet === null ? null : net === xeroNet;
    return { month, salesCents: sum.sales, salesByChannel: channels, otherIncomeCents: sum.otherIncome, foodCostCents: sum.foodCost, labourCents: sum.labour, runningCostsCents: sum.runningCosts, unplacedCents: sum.unplaced,
      netCents: agrees === true ? net : null, xeroNetCents: xeroNet, agreesWithXero: agrees };
  });
  // A cost line that totals below zero over the period (or a sales line below zero) usually means refunds or fees coded to the wrong side.
  const negative = [...lines.values()].map((l) => ({ ...l, totalCents: Object.values(l.byMonth).reduce((t, c) => t + c, 0) })).filter((l) => l.totalCents < 0 && l.group !== 'unplaced').map((l) => ({ account: l.account, group: l.group, totalCents: l.totalCents }));
  return { months: out, negative, lines: [...lines.values()].sort((a, b) => groups.indexOf(a.group) - groups.indexOf(b.group) || a.account.localeCompare(b.account)), allAgree: out.length > 0 && out.every((m) => m.agreesWithXero === true) };
}

/** GST codes and tracking: what is set up, and anything odd. */
export function auditTaxAndTracking({ taxRates = [], trackingCategories = [] }) {
  const findings = [];
  const active = taxRates.filter((t) => t.Status === 'ACTIVE');
  const custom = active.filter((t) => t.CanApplyToExpenses !== undefined && !/^(OUTPUT|INPUT|CAPEXINPUT|EXEMPTOUTPUT|EXEMPTEXPENSES|EXEMPTCAPITAL|EXEMPTEXPORT|BASEXCLUDED|INPUTTAXED|GSTONIMPORTS|GSTONCAPIMPORTS)$/.test(t.TaxType ?? ''));
  if (custom.length) findings.push({ code: 'custom-tax-rates', level: 'note', title: 'Tax rates added by hand', why: 'A burger shop needs only the standard GST codes. Hand-made ones are a common source of BAS errors.', items: custom.map((t) => ({ name: t.Name, taxType: t.TaxType, rate: t.EffectiveRate ?? null })) });
  const tracking = trackingCategories.filter((c) => c.Status === 'ACTIVE').map((c) => ({ name: c.Name, options: (c.Options ?? []).filter((o) => o.Status === 'ACTIVE').map((o) => o.Name) }));
  return { taxRates: active.map((t) => ({ name: t.Name, taxType: t.TaxType, rate: t.EffectiveRate ?? null })), tracking, findings };
}
