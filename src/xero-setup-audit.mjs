// Runs the whole look-only setup audit for the connected stores and writes it up.
// Reads only. A part Xero will not let this app read is reported as "not read", with the
// reason, and never filled in with a guess.

import { lastWholeMonths, monthRange } from './xero.mjs';
import { auditSetup, auditCoding, auditTaxAndTracking, clearPnl, clearingBalances, compareCharts, documentLines, unreconciledSummary } from './xero-audit.mjs';
import { formatCents } from './money.mjs';

const STORE_NAMES = { prospect: 'Prospect', grove: 'Golden Grove' };

/**
 * @param {object} o
 * @param {object} o.links  { prospect: xero, grove: xero } from createXero (either may be missing)
 * @param {string} o.today  'YYYY-MM-DD' in Adelaide
 */
export async function runSetupAudit({ links, today, monthsBack = 12 }) {
  const months = lastWholeMonths(today, monthsBack);
  const from = `${months[0]}-01`;
  const to = monthRange(months.at(-1)).to; // coded lines are checked over the same whole months as the profit and loss
  const stores = {};
  for (const [store, xero] of Object.entries(links)) {
    if (!xero) continue;
    const notRead = [];
    const read = async (what, job, fallback) => {
      try { return await job(); } catch (error) {
        if (!error.notAllowed && error.status !== 401) throw error;
        notRead.push({ what, why: `Xero answered ${error.status}: this app is not allowed to read it.` });
        return fallback;
      }
    };
    const organisation = await xero.organisation();
    const accounts = await xero.accounts();
    const taxRates = await read('GST codes', () => xero.taxRates(), null);
    const tracking = await read('tracking categories', () => xero.trackingCategories(), null);
    const byMonth = await read('profit and loss by month', () => xero.profitAndLossByMonth(months), null);
    const trial = await read('trial balance', () => xero.trialBalance({ date: today }), null);
    const invoices = await read('bills and sales invoices', () => xero.invoices({ from }), null);
    const money = await read('spend and receive money', () => xero.moneyInAndOut({ from }), null);
    const journals = await read('manual journals', () => xero.manualJournals({ from }), null);
    const credits = await read('credit notes', () => xero.creditNotes({ from }), null);
    const open = await read('unreconciled items', () => xero.unreconciled(), null);

    const yearRows = byMonth ? [...byMonth.flatMap((m) => m.rows).reduce((map, r) => map.set(r.accountId, { ...r, cents: (map.get(r.accountId)?.cents ?? 0) + r.cents }), new Map()).values()] : null;
    stores[store] = {
      store, name: STORE_NAMES[store] ?? store,
      organisation: { name: organisation?.Name ?? null, legalName: organisation?.LegalName ?? null, isDemo: Boolean(organisation?.IsDemoCompany), basis: organisation?.SalesTaxBasis ?? null, gstPeriod: organisation?.SalesTaxPeriod ?? null, yearEnd: organisation ? `${organisation.FinancialYearEndDay}/${organisation.FinancialYearEndMonth}` : null },
      accounts,
      setup: auditSetup({ store, accounts, pnl: yearRows }),
      tax: taxRates || tracking ? auditTaxAndTracking({ taxRates: taxRates ?? [], trackingCategories: tracking ?? [] }) : null,
      pnl: byMonth ? clearPnl({ accounts, months: byMonth }) : null,
      coding: invoices || money || journals || credits ? { ...auditCoding({ accounts, lines: documentLines({ invoices: invoices ?? [], moneyInAndOut: money ?? [], manualJournals: journals ?? [], creditNotes: credits ?? [] }).filter((l) => l.date && l.date >= from && l.date <= to) }), read: { bills: invoices !== null, money: money !== null, journals: journals !== null, creditNotes: credits !== null } } : null,
      unreconciled: open ? unreconciledSummary({ unreconciled: open, accounts, today }) : null,
      clearing: trial ? clearingBalances({ accounts, trialBalance: trial }) : null,
      notRead,
    };
  }
  const [a, b] = ['prospect', 'grove'].map((s) => stores[s]);
  const match = a && b ? compareCharts(a.accounts, b.accounts) : null;
  for (const s of Object.values(stores)) delete s.accounts;
  return { today, months, from, to, stores, match };
}

const money = (c) => (c === null || c === undefined ? 'not shown' : formatCents(c));
const KIND = { 'only-a': 'Only in Prospect', 'only-b': 'Only in Golden Grove', name: 'Same code, different name', type: 'Same account, different type', tax: 'Same account, different GST code', code: 'Same account, different code' };
const show = (x) => (x ? `${x.code} ${x.name} (${x.type}, ${x.tax ?? 'no GST code'})` : '');

/** The audit as a plain report (Markdown). */
export function auditReport(result) {
  const out = [`# Xero setup audit`, '', `As at ${result.today}. Figures are Xero's own for ${result.months[0]} to ${result.months.at(-1)}, to the cent. Nothing was changed in Xero.`, ''];
  for (const s of Object.values(result.stores)) {
    out.push(`## ${s.name}: ${s.organisation.name ?? ''}${s.organisation.isDemo ? ' (Xero demo company)' : ''}`, '');
    if (s.notRead.length) { out.push('**Not read** (so not checked):', ...s.notRead.map((n) => `- ${n.what}: ${n.why}`), ''); }

    out.push('### Profit and loss, laid out clearly', '');
    if (!s.pnl) out.push('Not read.', '');
    else {
      out.push('| Month | Sales | Food cost | Labour | Running costs | Other income | Result | Agrees with Xero |', '|---|---:|---:|---:|---:|---:|---:|---|');
      for (const m of s.pnl.months) out.push(`| ${m.month} | ${money(m.salesCents)} | ${money(m.foodCostCents)} | ${money(m.labourCents)} | ${money(m.runningCostsCents)} | ${money(m.otherIncomeCents)} | ${money(m.netCents)} | ${m.agreesWithXero === true ? 'yes' : m.agreesWithXero === false ? `NO (Xero says ${money(m.xeroNetCents)})` : 'not checked'} |`);
      if (s.pnl.negative.length) out.push('', `**Lines that total below zero over the period** (refunds or fees may be coded to the wrong side): ${s.pnl.negative.map((n) => `${n.account} ${money(n.totalCents)}`).join('; ')}`);
      out.push('', 'Which account sits where:', '');
      const titles = { sales: 'Sales', otherIncome: 'Other income', foodCost: 'Food cost', labour: 'Labour', runningCosts: 'Running costs', unplaced: 'Not placed' };
      for (const [group, title] of Object.entries(titles)) {
        const lines = s.pnl.lines.filter((l) => l.group === group);
        if (lines.length) out.push(`- **${title}:** ${lines.map((l) => `${l.account}${l.channel ? ` [${l.channel}]` : ''} ${money(Object.values(l.byMonth).reduce((t, c) => t + c, 0))}`).join('; ')}`);
      }
      out.push('');
    }

    out.push('### Chart of accounts', '');
    if (!s.setup.findings.length) out.push('Nothing to change.', '');
    for (const f of s.setup.findings) out.push(`- **${f.level === 'fix' ? 'Fix' : f.level === 'improve' ? 'Improve' : 'Note'}: ${f.title}.** ${f.why}${f.accounts.length ? ` Accounts: ${f.accounts.join('; ')}.` : ''}`);
    for (const f of s.tax?.findings ?? []) out.push(`- **Note: ${f.title}.** ${f.why} ${f.items.map((i) => i.name).join('; ')}.`);
    if (s.tax) out.push(`- Tracking: ${s.tax.tracking.length ? s.tax.tracking.map((t) => `${t.name} (${t.options.join(', ') || 'no options'})`).join('; ') : 'none set up'}.`);
    out.push('');

    out.push('### How things have been coded', '');
    if (!s.coding) out.push('Not read.', '');
    else {
      out.push(`${s.coding.lines} coded lines read, dated ${result.from} to ${result.to}.${s.coding.findings.length ? '' : ' Nothing found.'}`, '');
      for (const f of s.coding.findings) {
        out.push(`- **${f.level === 'fix' ? 'Fix' : f.level === 'improve' ? 'Improve' : 'Note'}: ${f.title}.** ${f.why}`);
        for (const i of f.items.slice(0, 15)) out.push(`  - ${i.account ?? i.contact}${i.contact && i.account ? `, ${i.contact}` : ''}${i.taxType ? `, coded ${i.taxType}` : ''}${i.lines !== undefined ? `: ${i.lines} line${i.lines === 1 ? '' : 's'}, ${money(i.netCents)}` : ''}${i.usual ? `: usually ${i.usual.account} (${i.usual.lines}), also ${i.unusual.map((u) => `${u.account} (${u.lines}, ${money(u.netCents)})`).join(', ')}` : ''}`);
        if (f.items.length > 15) out.push(`  - and ${f.items.length - 15} more`);
      }
      out.push('');
    }

    out.push('### Not reconciled', '');
    if (!s.unreconciled) out.push('Not read.', '');
    else {
      out.push(`${s.unreconciled.count} item${s.unreconciled.count === 1 ? '' : 's'} in Xero not yet matched to the bank. Bank statement lines waiting to be matched are not included: Xero does not give those to outside software.`, '');
      const line = (b) => `- ${b.bank}: ${b.count} items, ${money(b.moneyInCents)} in, ${money(b.moneyOutCents)} out, oldest ${b.oldest ?? 'undated'}, ${b.over30Days} older than 30 days, ${b.over90Days} older than 90 days`;
      const banks = s.unreconciled.banks.filter((b) => b.isBank), others = s.unreconciled.banks.filter((b) => !b.isBank);
      out.push('**Bank accounts**', ...(banks.length ? banks.map(line) : ['- nothing waiting']), '');
      if (others.length) out.push('**Loan and tax accounts that payments were made from** (no bank feed, so Xero can never mark these reconciled; listed so the accountant can decide whether to tidy them)', ...others.map(line), '');
    }
    if (s.clearing?.length) out.push('### Balances that should be nil', '', ...s.clearing.map((c) => `- ${c.account}: ${money(c.balanceCents)}`), '');
  }
  out.push('## Do the two stores match', '');
  if (!result.match) out.push('Only one store was read, so the two could not be compared.', '');
  else {
    const onPnl = (d) => (d.a ?? d.b).onPnl || (d.b ?? d.a).onPnl;
    out.push(`${result.match.same} accounts are identical in both stores. ${result.match.differences.length} differences: ${result.match.differences.filter(onPnl).length} on the profit and loss, the rest on the balance sheet (bank accounts, loans and assets, which are expected to differ).`, '');
    for (const [part, title] of [[true, 'Profit and loss accounts'], [false, 'Balance sheet accounts']]) {
      out.push(`### ${title}`, '');
      for (const [kind, label] of Object.entries(KIND)) {
        const list = result.match.differences.filter((d) => d.kind === kind && Boolean(onPnl(d)) === part);
        if (list.length) out.push(`**${label} (${list.length})**`, ...list.map((d) => `- ${d.a && d.b ? `Prospect ${show(d.a)} / Golden Grove ${show(d.b)}` : show(d.a ?? d.b)}`), '');
      }
    }
  }
  return out.join('\n');
}
