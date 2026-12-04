// The targets Books sets for each store, and the look-only feed Workforce reads to hold the roster and the
// supplier orders to them.
//
// Two targets per store, both a share of sales before GST:
//   wages      wages with super and WorkCover (what the roster costs)
//   purchases  food, drinks and packaging bought (purchases, not usage: there is no stock count)
// The actual figures beside them are Xero's own, from the saved cost report (src/cost-report.mjs) once the
// owner has read it, and until then from the look-only Xero read of November 2025 to October 2026. Each
// supplier's share of the purchases target is its real share of what was bought, brought down by the same
// proportion as the whole. Books turns none of this into a forecast: Workforce applies the shares to its own
// sales plan for the week. Shares are whole basis points (2200 = 22%), money is whole cents.
//
// Reads only. The one thing kept is the owner's own targets, in BOOKS_DATA_DIR/targets.json.

import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { placeCodedLine, sharedLine } from './chart-of-accounts.mjs';
import { formatCents } from './money.mjs';

export const TARGETS_SCHEMA = 'stax-books-targets', TARGETS_VERSION = 1;
export const STORES = ['prospect', 'grove'];
const STORE_NAMES = { prospect: 'Prospect', grove: 'Golden Grove' };
/** Wages 25% (the owner lifted it from 22% on 3 Dec 2026). Purchases 35% is the top of the usual range. Together 60%. */
export const DEFAULT_TARGETS = { wagesBp: 2500, purchasesBp: 3500 };
const LIMITS = { wagesBp: [1000, 4000], purchasesBp: [1500, 5000] };
const MIN_SUPPLIER_BP = 25, MAX_SUPPLIERS = 14;

// Shares of sales before GST from the look-only Xero read, November 2025 to October 2026 (percentages only).
export const BASELINE = {
  prospect: { from: '2025-11', to: '2026-10', wagesBp: 2382, purchasesBp: 3768, suppliers: [['Timpecha Wholesalers', 1352], ['Austral Meat', 606], ['Forest Food Co', 333], ['Coca-Cola Europacific Partners Australia Pty Limited [Direct Debit]', 310], ['Fatman SA', 265], ['Nupak Australia Pty Ltd', 233], ["Nice 'n' Fresh - South Australia Pty Ltd", 204], ['Giddy On The Go Pty Ltd', 156], ['Fresco Produce SA', 138], ['BiaSam Barossa Foods', 35], ['Frewville Foodland', 32], ['Sun Road Food and Beverages', 29]] },
  grove: { from: '2025-11', to: '2026-10', wagesBp: 2669, purchasesBp: 3803, suppliers: [['Timpecha Wholesalers', 1397], ['Austral Meat', 559], ['Forest Food Co', 351], ['Coca-Cola Europacific Partners Australia Pty Limited [Direct Debit]', 325], ['Fatman SA', 303], ['Nupak Australia Pty Ltd', 235], ["Nice 'n' Fresh - South Australia Pty Ltd", 218], ['Giddy On The Go Pty Ltd', 182], ['Fresco', 126], ['BiaSam', 37], ['Sun Road Food and Beverage', 27]] },
};

const bp = (cents, sales) => (sales > 0 ? Math.round((cents * 10000) / sales) : null);
const share = (cents, basisPoints) => Math.round((cents * basisPoints) / 10000);

/** What was bought from each supplier on the food, drinks and packaging lines, from coded lines (documentLines). */
export function foodBySupplier(store, lines = []) {
  const by = new Map();
  for (const l of lines) {
    if (!l.contact) continue;
    const line = sharedLine(placeCodedLine(store, l).code);
    if (line?.group !== 'foodCost') continue;
    by.set(l.contact, (by.get(l.contact) ?? 0) + (l.debitCents ?? l.netCents ?? 0));
  }
  return [...by].map(([name, cents]) => ({ name, cents })).filter((s) => s.cents > 0).sort((a, b) => b.cents - a.cents);
}

/**
 * The real figures for one store: from its saved cost report when there is one, otherwise the baseline.
 * @returns {{ source: 'xero' | 'baseline', from, to, months, checked, weeklySalesCents, wagesBp, purchasesBp, suppliers: Array<{ name, actualBp }> } | null}
 */
export function actualsFor(store, report = null) {
  const base = BASELINE[store];
  const months = report?.months ?? [];
  const sales = months.reduce((t, m) => t + m.sales, 0);
  if (months.length >= 3 && sales > 0) {
    const [y, m] = months[0].month.split('-').map(Number), [y2, m2] = months.at(-1).month.split('-').map(Number);
    const days = (Date.UTC(y2, m2, 1) - Date.UTC(y, m - 1, 1)) / 86400000;
    // An older saved report has no supplier totals: the baseline's shares stand in until the next read.
    const suppliers = Array.isArray(report.foodBySupplier) && report.foodBySupplier.length
      ? report.foodBySupplier.map((s) => ({ name: s.name, actualBp: bp(s.cents, sales) }))
      : (base?.suppliers ?? []).map(([name, actualBp]) => ({ name, actualBp }));
    return { source: 'xero', from: months[0].month, to: months.at(-1).month, months: months.length, checked: months.every((x) => x.agrees), weeklySalesCents: Math.round((sales * 7) / days),
      wagesBp: bp(months.reduce((t, x) => t + x.labour, 0), sales), purchasesBp: bp(months.reduce((t, x) => t + x.foodCost, 0), sales),
      suppliers: suppliers.filter((s) => s.actualBp >= MIN_SUPPLIER_BP).slice(0, MAX_SUPPLIERS) };
  }
  if (!base) return null;
  return { source: 'baseline', from: base.from, to: base.to, months: 12, checked: true, weeklySalesCents: null, wagesBp: base.wagesBp, purchasesBp: base.purchasesBp, suppliers: base.suppliers.map(([name, actualBp]) => ({ name, actualBp })) };
}

/** The owner's targets, kept in one small file. A store with nothing saved has the defaults. */
export function openTargets({ file }) {
  let saved = {};
  try { saved = JSON.parse(readFileSync(file, 'utf8')); } catch { /* nothing set yet */ }
  const clean = (v) => Object.fromEntries(Object.keys(DEFAULT_TARGETS).map((k) => [k, Number.isInteger(v?.[k]) && v[k] >= LIMITS[k][0] && v[k] <= LIMITS[k][1] ? v[k] : DEFAULT_TARGETS[k]]));
  return {
    get: (store) => ({ ...clean(saved[store]), setAt: saved[store]?.setAt ?? null }),
    /** `percent` values as typed, e.g. '22' or '34.5'. Throws a plain sentence when one is out of range. */
    set(store, { wages, purchases }, at) {
      if (!STORES.includes(store)) throw new Error('Choose Prospect or Golden Grove.');
      const read = (key, typed, name) => {
        const n = Math.round(Number(String(typed ?? '').replace('%', '').trim()) * 100);
        if (!Number.isInteger(n) || n < LIMITS[key][0] || n > LIMITS[key][1]) throw new Error(`${name} must be between ${LIMITS[key][0] / 100}% and ${LIMITS[key][1] / 100}%.`);
        return n;
      };
      const next = { wagesBp: read('wagesBp', wages, 'The wages target'), purchasesBp: read('purchasesBp', purchases, 'The purchases target'), setAt: at };
      saved = { ...saved, [store]: next };
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify(saved));
      renameSync(`${file}.tmp`, file);
      return next;
    },
  };
}

/**
 * One store's targets beside its real figures.
 * @param {object} o
 * @param {{ wagesBp, purchasesBp, setAt }} o.target
 * @param {object|null} o.actual    from actualsFor
 * @param {Array} o.payWeeks        from payWeeks (src/live-snapshot.mjs); only final weeks are kept
 */
export function storeTargets({ target, actual, payWeeks = [] }) {
  const scale = (b) => (actual?.purchasesBp > 0 ? Math.round((b * target.purchasesBp) / actual.purchasesBp) : b);
  const weekly = actual?.weeklySalesCents ?? null;
  return {
    wages: { targetBp: target.wagesBp, actualBp: actual?.wagesBp ?? null },
    purchases: { targetBp: target.purchasesBp, actualBp: actual?.purchasesBp ?? null,
      suppliers: (actual?.suppliers ?? []).map((s) => ({ name: s.name, actualBp: s.actualBp, targetBp: scale(s.actualBp) })) },
    primeTargetBp: target.wagesBp + target.purchasesBp, primeActualBp: actual ? actual.wagesBp + actual.purchasesBp : null,
    setAt: target.setAt, period: actual ? { from: actual.from, to: actual.to, months: actual.months, source: actual.source, checked: actual.checked } : null,
    weeklySalesCents: weekly,
    // What the targets come to on an average real week, when the sales figure is known.
    weekly: weekly === null ? null : { wagesCents: share(weekly, target.wagesBp), purchasesCents: share(weekly, target.purchasesBp),
      wagesOverCents: actual ? share(weekly, actual.wagesBp - target.wagesBp) : null, purchasesOverCents: actual ? share(weekly, actual.purchasesBp - target.purchasesBp) : null },
    payWeeks: payWeeks.filter((w) => w.final && w.salesCents > 0).slice(-6).map((w) => ({ weekStart: w.weekStart, weekEnd: w.weekEnd, salesCents: w.salesCents, labourCents: w.labourCents, labourBp: bp(w.labourCents, w.salesCents) })),
  };
}

/** Everything the page and the feed show: both stores. */
export function buildTargets({ targets, reports = {}, payWeeksBy = {} }) {
  return Object.fromEntries(STORES.map((store) => [store, storeTargets({ target: targets.get(store), actual: actualsFor(store, reports[store] ?? null), payWeeks: payWeeksBy[store] ?? [] })]));
}

/** The feed Workforce reads. Shares, supplier names and store totals only: nothing about people, no bank details. */
export function targetsFeed(stores, { now = Date.now() } = {}) {
  return { schema: TARGETS_SCHEMA, version: TARGETS_VERSION, basis: 'sales-ex-gst', generatedAt: new Date(now).toISOString(),
    stores: Object.fromEntries(Object.entries(stores).map(([store, s]) => [store, { wages: s.wages, purchases: s.purchases, primeTargetBp: s.primeTargetBp, setAt: s.setAt, period: s.period,
      payWeeks: s.payWeeks.map((w) => ({ weekStart: w.weekStart, weekEnd: w.weekEnd, labourBp: w.labourBp })) }])) };
}

/** Is the feed switched on, and is this caller allowed. 'off' | 'refused' | 'ok'. Compared in constant time. */
export function feedAccess(secret, authorization) {
  if (typeof secret !== 'string' || secret.length < 32) return 'off';
  const given = /^Bearer (.+)$/.exec(String(authorization ?? ''))?.[1] ?? '';
  const hash = (s) => createHash('sha256').update(s).digest();
  return timingSafeEqual(hash(secret), hash(given)) ? 'ok' : 'refused';
}

// ---------------------------------------------------------------------------------------------
// The page. Plain HTML, drawn inside the Books page shell.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const pc = (b) => (b === null || b === undefined ? '' : `${(b / 100).toFixed(1)}%`);
const whole = (cents) => formatCents(Math.round(cents / 100) * 100).replace(/\.00$/, '');
const monthName = (m) => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7) - 1, 1)).toLocaleDateString('en-AU', { month: 'short', year: 'numeric', timeZone: 'UTC' });
const dayName = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', timeZone: 'UTC' });

/**
 * @param {object} o
 * @param {object} o.stores   from buildTargets
 * @param {string} o.nav      the page's navigation bar
 * @param {string} o.note     a line to show after a save
 * @param {boolean} o.ok      whether that line is good news
 * @param {boolean} o.feedOn  whether Workforce can read the targets
 */
export function targetsPage({ stores, nav = '', note = '', ok = false, feedOn = false }) {
  const gap = (actual, target, overCents) => {
    if (actual === null) return '<span class="pill">no figure yet</span>';
    const d = actual - target;
    if (d <= 0) return `<span class="pill good">on target</span>`;
    return `<span class="pill bad">${(d / 100).toFixed(1)} points over${overCents ? ` · ${whole(overCents)} a week` : ''}</span>`;
  };
  // One half of a store card, as on the Workforce sales card: a big figure, a few words, a thin bar and what the bar is of.
  const half = (name, t, a, weekCents, overCents) => { const d = a === null ? null : a - t, share = a === null || !t ? null : a / t;
    return `<div class="half"><div class="label">${name}</div><div class="amt"><b>${a === null ? pc(t) : pc(a)}</b>${d === null ? '<span class="mv">no figure yet</span>' : d <= 0 ? `<span class="mv up">${d === 0 ? 'on target' : `▼ ${(-d / 100).toFixed(1)} points under`}</span>` : `<span class="mv dn">▲ ${(d / 100).toFixed(1)} points over${overCents ? ` · ${whole(overCents)} a week` : ''}</span>`}</div>
      ${share === null ? '' : `<div class="bar"><i class="${share > 1 ? 'dn' : 'up'}" style="width:${Math.min(100, Math.max(2, share * 100)).toFixed(0)}%"></i></div>`}<div class="cap">${a === null ? 'Target' : `Last year · target <b>${pc(t)}</b>`}${weekCents ? ` · ${whole(weekCents)} a week` : ''}</div></div>`; };
  const card = ([store, s]) => {
    const period = s.period ? `${monthName(s.period.from)} to ${monthName(s.period.to)}` : '';
    const suppliers = s.purchases.suppliers.length ? `<details class="sup"><summary>Each supplier's share</summary><table><thead><tr><th scope="col"></th><th scope="col">Now</th><th scope="col">Target</th></tr></thead><tbody>
      ${s.purchases.suppliers.map((x) => `<tr><th scope="row">${esc(x.name)}</th><td>${pc(x.actualBp)}</td><td>${pc(x.targetBp)}</td></tr>`).join('')}</tbody></table></details>` : '';
    const weeks = s.payWeeks.length ? `<details class="sup"><summary>Real pay weeks</summary><table><thead><tr><th scope="col">Week ending</th><th scope="col">Sales</th><th scope="col">Wages</th></tr></thead><tbody>
      ${s.payWeeks.map((w) => `<tr><th scope="row">${dayName(w.weekEnd)}</th><td>${whole(w.salesCents)}</td><td>${w.labourBp > s.wages.targetBp ? `<span class="pill bad">${pc(w.labourBp)}</span>` : pc(w.labourBp)}</td></tr>`).join('')}</tbody></table></details>` : '';
    const over = s.primeActualBp === null ? null : s.primeActualBp - s.primeTargetBp, tone = over === null ? '' : over <= 0 ? 'good' : over <= 200 ? 'warn' : 'bad';
    return `<div class="card pcard ${tone}"><div class="phead"><b>${STORE_NAMES[store]}</b>${s.weeklySalesCents ? `<span class="pill ${tone}">Sales ${whole(s.weeklySalesCents)} a week</span>` : ''}</div><div class="halves">
      ${half('Wages', s.wages.targetBp, s.wages.actualBp, s.weekly?.wagesCents, s.weekly?.wagesOverCents)}
      ${half('Food, drinks and packaging', s.purchases.targetBp, s.purchases.actualBp, s.weekly?.purchasesCents, s.weekly?.purchasesOverCents)}
      ${half('Both together', s.primeTargetBp, s.primeActualBp, null, null)}</div>
      ${suppliers}${weeks}
      <details class="sup"><summary>Change ${STORE_NAMES[store]}'s targets</summary><form method="post" action="targets" class="set"><input type="hidden" name="store" value="${store}">
        <label>Wages %<input name="wages" inputmode="decimal" value="${s.wages.targetBp / 100}" required></label><label>Food, drinks and packaging %<input name="purchases" inputmode="decimal" value="${s.purchases.targetBp / 100}" required></label>
        <button class="btn primary" type="submit">Save</button></form></details>
      <p class="sub foot">${period ? `Real figures: ${period}, ${s.period.source === 'xero' ? `read from Xero${s.period.checked ? ' and agreeing with its profit to the cent' : ' (some months do not agree with Xero yet)'}` : 'from the earlier look-only Xero read. Press Read the latest from Xero on Costs to refresh them'}.` : 'No real figures read yet.'}</p></div>`;
  };
  return `${nav}<h1>Targets</h1><details class="about"><summary>About this page</summary><p class="sub">Each target is a share of sales before GST. Workforce holds the roster and the supplier orders to them${feedOn ? '' : ' once its link to Books is switched on'}. Wages include super and WorkCover. Food, drinks and packaging is what is bought, not what is used. The usual range for both together is 55 to 60%.</p></details>
    ${note ? `<p class="note ${ok ? 'ok' : ''}" role="${ok ? 'status' : 'alert'}">${esc(note)}</p>` : ''}
    <div class="pair">${Object.entries(stores).map(card).join('')}</div>
    <style>
      .pcard.good, .pcard.warn, .pcard.bad { background: linear-gradient(135deg, hsl(var(--t) / .2), hsl(var(--t) / .04) 70%), hsl(var(--card)); border-color: hsl(var(--t) / .45); } .pcard.good { --t: var(--good); } .pcard.warn { --t: var(--warn); } .pcard.bad { --t: var(--critical); }
      .phead { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding-top: 12px; margin-bottom: 10px; } .half .cap b { color: hsl(var(--foreground)); font-weight: 600; } .phead b { font-size: 17px; font-weight: 600; }
      .halves { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 14px 28px; padding-bottom: 14px; } .half { min-width: 0; } .half .label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .half .amt { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 8px; } .half .amt b { font-size: 26px; line-height: 34px; font-weight: 600; font-variant-numeric: tabular-nums; }
      .half .mv { font-size: 14px; font-weight: 600; color: hsl(var(--muted-foreground)); } .half .mv.up { color: hsl(var(--good)); } .half .mv.dn { color: hsl(var(--critical)); }
      .half .bar { margin-top: 2px; height: 6px; border-radius: 999px; overflow: hidden; background: hsl(var(--muted)); } .half .bar i { display: block; height: 100%; border-radius: 999px; background: hsl(var(--good)); } .half .bar i.dn { background: hsl(var(--critical)); }
      .half .cap { margin-top: 4px; font-size: 11px; color: hsl(var(--muted-foreground)); }
      .wk { font-weight: 400; color: hsl(var(--muted-foreground)); font-size: 12px; margin-left: 6px; }
      details.sup { border-top: 1px solid var(--hair); } details.sup summary { list-style: none; cursor: pointer; min-height: 44px; display: flex; align-items: center; color: hsl(var(--muted-foreground)); font-size: 13px; } details.sup summary::-webkit-details-marker { display: none; }
      details.sup summary::before { content: '▸ '; white-space: pre; } details.sup[open] summary::before { content: '▾ '; }
      table { width: 100%; border-collapse: collapse; font-size: 13px; margin-bottom: 10px; } th, td { padding: 6px 0; border-top: 1px solid var(--hair); text-align: right; font-weight: 400; } th[scope=row] { text-align: left; overflow-wrap: anywhere; padding-right: 8px; } td { padding-left: 12px; white-space: nowrap; width: 1%; }
      thead th { color: hsl(var(--muted-foreground)); font-size: 11px; border-top: 0; }
      @media (min-width: 1100px) { table { font-size: 15px; } th, td { padding: 10px 0; } thead th { font-size: 13px; } tbody tr:hover > * { background: hsl(var(--foreground) / .04); } details.sup summary { font-size: 14px; } .wk { font-size: 13.5px; } .foot { font-size: 13px; } }
      form.set { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; padding-bottom: 14px; align-items: end; } form.set label { margin: 0; display: grid; gap: 4px; } form.set .btn { grid-column: 1 / -1; }
      .foot { padding: 10px 0 12px; margin: 0; border-top: 1px solid var(--hair); font-size: 12px; }
    </style>`;
}
