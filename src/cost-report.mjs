// What each area of the business cost, month by month, on the shared account lines (see
// src/chart-of-accounts.mjs). Works from each store's own Xero figures as they are today, so it needs
// no change in Xero: every month's profit and loss is re-laid on the shared lines, and the lines a rule
// can place exactly (beef, chicken, oil, each kind of cleaning) move to their finer line. A month is
// only shown as checked when its re-laid profit equals Xero's own net profit to the cent.
//
// Reads only. Nothing here writes to Xero.

import { SHARED_LINES, GROUPS, detailedPnl } from './chart-of-accounts.mjs';
import { documentLines } from './xero-audit.mjs';
import { lastWholeMonths, monthRange } from './xero.mjs';
import { formatCents } from './money.mjs';
import { foodBySupplier } from './targets.mjs';

export const STORE_NAMES = { prospect: 'Prospect', grove: 'Golden Grove' };
const GROUP_NAMES = { sales: 'Sales', otherIncome: 'Other income', foodCost: 'Food, drinks and packaging', labour: 'Labour', runningCosts: 'Running costs' };
const COST_GROUPS = ['foodCost', 'labour', 'runningCosts'];
const NET_NAMES = ['Net Profit', 'Net profit', 'Net Income', 'Net Loss'];

/**
 * @param {object} o
 * @param {string} o.store   'prospect' | 'grove'
 * @param {Array}  o.accounts  Xero Accounts
 * @param {Array}  o.months  [{ month: 'YYYY-MM', rows: [{ accountId? , code?, cents }], netCents? , totals? }]
 *                           rows as reportRows gives them (accountId) or already carrying the account code
 * @param {Array}  o.lines   coded lines (documentLines) covering the same months
 */
export function costReport({ store, accounts, months, lines = [] }) {
  const codeById = new Map(accounts.filter((a) => a.Code).map((a) => [a.AccountID, String(a.Code)]));
  const byLine = new Map();
  const out = { store, name: STORE_NAMES[store] ?? store, months: [], lines: [], problems: [] };
  for (const m of months) {
    const { from, to } = monthRange(m.month);
    const rows = [];
    for (const r of m.rows) {
      const code = r.code ? String(r.code) : codeById.get(r.accountId);
      if (code) rows.push({ code, cents: r.cents });
      else if (r.cents) out.problems.push({ month: m.month, why: `"${r.name ?? r.accountId}" has no account code, so it could not be placed` });
    }
    // Several rows can carry one code only if Xero splits an account; add them up.
    const merged = [...rows.reduce((map, r) => map.set(r.code, (map.get(r.code) ?? 0) + r.cents), new Map())].map(([code, cents]) => ({ code, cents }));
    const year = detailedPnl(store, accounts, merged, lines.filter((l) => l.date && l.date >= from && l.date <= to));
    for (const p of year.notPlaced) out.problems.push({ month: m.month, why: `account ${p.code} (${formatCents(p.cents)}): ${p.why}` });
    const t = year.totals;
    const netCents = t.sales + t.otherIncome - t.foodCost - t.labour - t.runningCosts;
    const xeroNet = Number.isInteger(m.netCents) ? m.netCents : NET_NAMES.map((n) => m.totals?.[n]).find(Number.isInteger) ?? null;
    out.months.push({ month: m.month, ...t, netCents, xeroNetCents: xeroNet, agrees: year.agrees && xeroNet !== null && xeroNet === netCents });
    for (const l of year.lines) {
      const e = byLine.get(l.code) ?? { code: l.code, name: l.name, group: l.group, section: l.section, byMonth: {} };
      e.byMonth[m.month] = (e.byMonth[m.month] ?? 0) + l.cents;
      byLine.set(l.code, e);
    }
  }
  const order = new Map(SHARED_LINES.map((l, i) => [l.code, i]));
  out.lines = [...byLine.values()].sort((a, b) => order.get(a.code) - order.get(b.code));
  return out;
}

/** Two stores' reports added together, month by month. Only months both stores have are kept. */
export function bothStores(a, b) {
  const months = a.months.filter((m) => b.months.some((n) => n.month === m.month)).map((m) => {
    const n = b.months.find((x) => x.month === m.month);
    const sum = Object.fromEntries([...GROUPS, 'netCents'].map((k) => [k, m[k] + n[k]]));
    return { month: m.month, ...sum, xeroNetCents: m.xeroNetCents !== null && n.xeroNetCents !== null ? m.xeroNetCents + n.xeroNetCents : null, agrees: m.agrees && n.agrees };
  });
  const keep = new Set(months.map((m) => m.month));
  const lines = new Map();
  for (const l of [...a.lines, ...b.lines]) {
    const e = lines.get(l.code) ?? { ...l, byMonth: {} };
    for (const [k, c] of Object.entries(l.byMonth)) if (keep.has(k)) e.byMonth[k] = (e.byMonth[k] ?? 0) + c;
    lines.set(l.code, e);
  }
  const order = new Map(SHARED_LINES.map((l, i) => [l.code, i]));
  return { store: 'both', name: 'Both stores', months, lines: [...lines.values()].sort((x, y) => order.get(x.code) - order.get(y.code)), problems: [...a.problems, ...b.problems] };
}

/**
 * Reads one store's last whole months from Xero (look-only) and builds its report.
 * @param {object} o
 * @param {object} o.xero   from createXero
 * @param {string} o.store
 * @param {string} o.today  'YYYY-MM-DD' in Adelaide
 */
export async function readCostReport({ xero, store, today, monthsBack = 12 }) {
  const months = lastWholeMonths(today, monthsBack);
  const from = `${months[0]}-01`, to = monthRange(months.at(-1)).to;
  const accounts = await xero.accounts();
  const pnl = await xero.profitAndLossByMonth(months);
  const lines = documentLines({
    invoices: await xero.invoices({ from }),
    moneyInAndOut: await xero.moneyInAndOut({ from }),
    manualJournals: await xero.manualJournals({ from }),
    creditNotes: await xero.creditNotes({ from }),
  }).filter((l) => l.date && l.date >= from && l.date <= to);
  // What was bought from each supplier on the food, drinks and packaging lines, for the Targets page (src/targets.mjs).
  return { ...costReport({ store, accounts, months: pnl, lines }), foodBySupplier: foodBySupplier(store, lines) };
}

// ---------------------------------------------------------------------------------------------
// The page. Plain HTML, drawn inside the Books page shell; it does no sums of its own.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const money = (c) => (c < 0 ? '−' : '') + formatCents(Math.abs(c));
const pct = (c, sales) => (sales > 0 ? `${((c * 100) / sales).toFixed(1)}%` : '');
const monthName = (m, long = false) => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7) - 1, 1)).toLocaleDateString('en-AU', { month: long ? 'long' : 'short', year: long ? 'numeric' : '2-digit', timeZone: 'UTC' });

/**
 * @param {object} o
 * @param {object|null} o.saved   { readAt, reports: { prospect?, grove? } } as kept on disk, or null
 * @param {string} o.view          'both' | 'prospect' | 'grove'
 * @param {string|null} o.month    'YYYY-MM' to show, or null for the latest
 * @param {object} o.reading       { prospect?: 'reading' | 'failed: …' } what a read under way is doing
 * @param {boolean} o.canRead      whether at least one store is connected to Xero
 * @param {string} o.nav           the page's navigation bar
 */
export function costsPage({ saved, view = 'both', month = null, reading = {}, canRead = false, nav = '' }) {
  const reports = saved?.reports ?? {};
  const have = Object.keys(STORE_NAMES).filter((s) => reports[s]);
  const busy = Object.entries(reading).filter(([, v]) => v === 'reading').map(([s]) => STORE_NAMES[s]);
  const failed = Object.entries(reading).filter(([, v]) => String(v).startsWith('failed')).map(([s, v]) => `${STORE_NAMES[s]}: ${String(v).slice(8)}`);
  const head = `${nav}<h1>What each cost is</h1><details class="about"><summary>About this page</summary><p class="sub">Each month's figures from Xero, laid out on the detailed account list, before GST. Read only: nothing is changed in Xero. The change bubbles compare with the month before. Lines called "not split" hold bills that reached Xero as one amount with no item detail.</p></details>
    ${busy.length ? `<p class="note ok" role="status">Reading ${esc(busy.join(' and '))} from Xero. This takes a few minutes; refresh the page to see it.</p>` : ''}
    ${failed.map((f) => `<p class="note" role="alert">${esc(f)}</p>`).join('')}
    ${canRead ? `<form method="post" action="costs/read" style="margin:0 0 12px"><button class="btn" type="submit"${busy.length ? ' disabled' : ''}>Read the latest from Xero</button>${saved?.readAt ? `<span class="sub" style="margin-left:12px">Last read ${esc(new Date(saved.readAt).toLocaleString('en-AU', { timeZone: 'Australia/Adelaide', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }))}</span>` : ''}</form>` : '<p class="sub">Connect each store to Xero on the Connections page first.</p>'}`;
  if (!have.length) return `${head}<div class="card"><div class="row"><div class="main"><span>Nothing read yet.</span></div></div></div>`;

  const views = [...(have.length === 2 ? ['both'] : []), ...have];
  const shown = views.includes(view) ? view : views[0];
  const r = shown === 'both' ? bothStores(reports.prospect, reports.grove) : reports[shown];
  const months = r.months.map((m) => m.month);
  const at = months.includes(month) ? month : months.at(-1);
  const i = months.indexOf(at);
  const m = r.months[i];
  const prev = i > 0 ? months[i - 1] : null;
  const q = (v, mo) => `costs?view=${v}&month=${mo}`;
  const tabs = `<nav class="tabs" aria-label="Store">${views.map((v) => `<a href="${q(v, at)}"${v === shown ? ' aria-current="page"' : ''}>${v === 'both' ? 'Both stores' : STORE_NAMES[v]}</a>`).join('')}</nav>`;
  const monthLinks = `<nav class="tabs months" aria-label="Month">${months.map((mo) => `<a href="${q(shown, mo)}"${mo === at ? ' aria-current="page"' : ''}>${monthName(mo)}</a>`).join('')}</nav>`;

  const yearSales = r.months.reduce((t, x) => t + x.sales, 0);
  const total = (l) => Object.values(l.byMonth).reduce((t, c) => t + c, 0);
  // Up is bad for a cost and good for sales.
  const change = (now, before, income) => {
    if (before === null || before === undefined || (now === 0 && before === 0)) return '';
    const d = now - before;
    if (Math.abs(d) < 100) return '<span class="ch">same</span>';
    return `<span class="ch ${(d > 0) !== income ? 'up' : 'down'}">${d > 0 ? '▲' : '▼'} ${money(Math.abs(d))}</span>`;
  };
  // Inside a section the section's own word is dropped from the name ("Food - Beef" under Food reads "Beef").
  const short = (l) => { const p = `${l.section} - `.toLowerCase(); return l.name.toLowerCase().startsWith(p) ? l.name.slice(p.length) : l.name; };
  const cells = (c, year) => `<td>${money(c)}<small>${pct(c, m.sales)}</small></td><td>${money(year)}<small>${pct(year, yearSales)}</small></td>`;
  const lineRow = (l) => {
    const c = l.byMonth[at] ?? 0;
    return `<tr><th scope="row"><div class="nm"><span>${esc(short(l))}</span>${change(c, prev ? l.byMonth[prev] ?? 0 : null, l.group === 'sales' || l.group === 'otherIncome')}</div></th>${cells(c, total(l))}</tr>`;
  };
  const block = (group) => {
    const lines = r.lines.filter((l) => l.group === group && (l.byMonth[at] || total(l)));
    const sections = [...new Set(lines.map((l) => l.section))];
    const groupYear = r.months.reduce((t, x) => t + x[group], 0);
    const body = sections.map((s) => {
      const ls = lines.filter((l) => l.section === s);
      const sMonth = ls.reduce((t, l) => t + (l.byMonth[at] ?? 0), 0);
      const sYear = ls.reduce((t, l) => t + total(l), 0);
      if (sections.length === 1 || ls.length === 1) return ls.map(lineRow).join('');
      return `<tr class="sec"><th scope="row">${esc(s)}</th>${cells(sMonth, sYear)}</tr>${ls.map(lineRow).join('')}`;
    }).join('');
    return `<details class="card grp"${group === 'foodCost' ? ' open' : ''}><summary><span>${GROUP_NAMES[group]}</span><b>${money(m[group])}</b><small>${group === 'sales' ? '' : pct(m[group], m.sales)}</small></summary>
      <table><thead><tr><th scope="col">${prev ? `<span class="vs">Change on ${monthName(prev)}</span>` : ''}</th><th scope="col">${monthName(at)}<small>of sales</small></th><th scope="col">12 months<small>of sales</small></th></tr></thead><tbody>${body}
      <tr class="tot"><th scope="row">Total</th>${cells(m[group], groupYear)}</tr></tbody></table></details>`;
  };
  const yearNet = r.months.reduce((t, x) => t + x.netCents, 0);
  const tiles = `<div class="tiles"><div><span>Sales</span><b>${money(m.sales)}</b></div><div><span>Costs</span><b>${money(m.foodCost + m.labour + m.runningCosts)}</b></div><div><span>Profit</span><b>${money(m.netCents)}</b><small>${pct(m.netCents, m.sales)} of sales${m.netCents < 0 ? ' <span class="ch up bad">Loss</span>' : ''}</small></div></div>`;
  const check = m.agrees ? `<p class="sub">${monthName(at, true)} agrees with Xero's own profit to the cent.</p>` : `<p class="note" role="alert">${monthName(at, true)} does not agree with Xero's own profit${m.xeroNetCents === null ? ' (Xero gave no total)' : ` (Xero says ${money(m.xeroNetCents)})`}. Treat these figures as unchecked.</p>`;
  const problems = r.problems.filter((p) => p.month === at);
  return `${head}${tabs}${monthLinks}${tiles}${check}
    ${problems.map((p) => `<p class="note" role="alert">${esc(p.why)}</p>`).join('')}
    ${['sales', ...COST_GROUPS].map(block).join('')}
    <p class="sub">12 months: sales ${money(yearSales)} · profit ${money(yearNet)} (${pct(yearNet, yearSales)})</p>
    <style>
      .tabs { display: flex; gap: 6px; overflow-x: auto; margin: 4px 0 8px; padding-bottom: 2px; scrollbar-width: none; } .tabs::-webkit-scrollbar { display: none; }
      .tabs a { flex: none; min-height: 36px; padding: 0 12px; border-radius: 999px; border: 1px solid var(--hair); display: inline-flex; align-items: center; color: hsl(var(--muted-foreground)); text-decoration: none; font-size: 13px; }
      .tabs a[aria-current] { background: hsl(var(--brand)); color: #121212; border-color: transparent; font-weight: 600; }
      .tiles { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin: 12px 0 4px; }
      .tiles div { background: hsl(var(--card) / .5); border: 1px solid var(--hair); border-radius: 12px; padding: 10px 8px; min-width: 0; }
      .tiles span, .tiles small { display: block; color: hsl(var(--muted-foreground)); font-size: 11px; } .tiles b { display: block; font-size: clamp(12px, 3.6vw, 18px); white-space: nowrap; font-weight: 700; margin-top: 2px; }
      details.grp { padding: 0 12px; } details.grp summary { list-style: none; cursor: pointer; display: flex; align-items: baseline; gap: 8px; min-height: 52px; padding: 14px 0; } details.grp summary::-webkit-details-marker { display: none; }
      details.grp summary span { flex: 1; font-weight: 600; } details.grp summary span::before { content: '▸ '; color: hsl(var(--muted-foreground)); } details.grp[open] summary span::before { content: '▾ '; }
      details.grp summary small { color: hsl(var(--muted-foreground)); min-width: 44px; text-align: right; }
      table { width: 100%; border-collapse: collapse; font-size: 13px; margin-bottom: 12px; table-layout: fixed; }
      th, td { padding: 7px 0; border-top: 1px solid var(--hair); text-align: right; font-weight: 400; vertical-align: top; } th[scope=row] { text-align: left; padding-right: 8px; overflow-wrap: anywhere; }
      thead th { color: hsl(var(--muted-foreground)); font-size: 11px; border-top: 0; } thead th:first-child { width: 40%; }
      td small, thead small { display: block; color: hsl(var(--muted-foreground)); font-size: 11px; font-weight: 400; }
      tr.sec th, tr.sec td { font-weight: 600; padding-top: 12px; } tr.tot th, tr.tot td { font-weight: 700; border-top: 1px solid hsl(var(--border)); }
      .vs { display: none; } .nm { display: block; } .nm > span:first-child { display: block; } .ch { display: inline-block; font-size: 11px; color: hsl(var(--muted-foreground)); margin-top: 3px; white-space: nowrap; }
      .ch.up, .ch.down { font-weight: 600; line-height: 18px; padding: 0 7px; border-radius: 999px; color: hsl(var(--b)); background: hsl(var(--b) / .16); border: 1px solid hsl(var(--b) / .45); } .ch.up { --b: var(--warn); } .ch.down { --b: var(--good); } .tiles .ch.bad { --b: var(--critical); display: inline-block; margin-left: 6px; font-size: 11px; color: hsl(var(--b)); }
      tbody tr:nth-child(even) > * { background: hsl(var(--foreground) / .035); } tbody tr:hover > * { background: hsl(var(--brand) / .1); }
      tbody th, tbody td { padding-left: 8px; padding-right: 8px; } thead th { padding-left: 8px; padding-right: 8px; }
      tr.sec > * { background: hsl(var(--muted) / .6) !important; } tr.tot > * { background: none !important; }
      @media (min-width: 1100px) {
        .tabs, .tiles { max-width: 1100px; } .tiles div { padding: 14px 16px; } .tiles span, .tiles small { font-size: 13px; } .tiles b { font-size: 24px; }
        details.grp { padding: 0 18px; } details.grp summary { font-size: 17px; } details.grp summary b { min-width: 150px; text-align: right; } details.grp summary small { font-size: 14px; min-width: 64px; }
        table { font-size: 15px; } th, td { padding: 11px 12px; vertical-align: middle; } tbody th, tbody td, thead th { padding-left: 12px; padding-right: 12px; }
        thead th { font-size: 13px; } thead th:first-child { width: 46%; } .vs { display: block; text-align: right; }
        .nm { display: flex; align-items: center; justify-content: space-between; gap: 12px; } .ch { margin-top: 0; font-size: 12px; } .ch.up, .ch.down { line-height: 20px; padding: 0 9px; }
        td small, thead small { display: inline-block; width: 64px; text-align: right; font-size: 14px; } td { white-space: nowrap; }
      }
    </style>`;
}
