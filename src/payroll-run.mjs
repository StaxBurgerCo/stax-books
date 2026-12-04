// The payroll job. For each store that is linked to Xero it:
//   1. finds the draft pay run Workforce made, reads every payslip, and checks it against the Workforce week;
//   2. posts the pay run when every check passes and the stop window has run out (through the write guard);
//   3. tracks the super owed from each posted pay run against its deadline and the payments seen in Xero;
//   4. reads leave balances once a day and works out what is owed;
//   5. keeps what it found in one JSON file under the private data folder, for the dashboard.
// It only reads, except for the one write in step 2, which goes through xero.postPayRun and guardedWrite.
//
// Posting is off unless BOOKS_PAYRUN_POST says otherwise:
//   off   (default) checks everything and says what it would post
//   demo  posts only when the organisation on the other end is Xero's Demo Company
//   on    posts for a real store (needs Zaynn's written OK, BOOKS_MODE=live and a link that may write)

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createHmac } from 'node:crypto';

export const payrollFeedKey = (own, shared) => (String(own ?? '').length >= 32 ? String(own) : String(shared ?? '').length >= 32 ? createHmac('sha256', String(shared)).update('stax-books-pay-week-feed-v1').digest('hex') : '');
import { loadPayRun, payRunFromXero, leaveFromEmployee } from './xero-payroll.mjs';
import { expectedFromFeed, fetchPayrollFeed, fetchWeekPlan, workedFromFeed } from './payroll-feed.mjs';
import { checkDraftPayRun, fingerprint } from './payroll-match.mjs';
import { awardFlags } from './award-rates.mjs';
import { trackSuper, superPaymentsFromXero } from './super-tracker.mjs';
import { leaveOwed } from './leave-owed.mjs';
import { createXero, figureCents, xeroDay } from './xero.mjs';
import { withLedger } from './xero-ledger.mjs';
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';

const SITES = ['prospect', 'grove'];
const utc = (s) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
const addDays = (s, n) => new Date(utc(s) + n * 86400000).toISOString().slice(0, 10);
const adelaideToday = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Adelaide' }).format(new Date(ms));

/** Keeps what the payroll job found. One JSON file, never committed. */
export function createPayrollStore({ file }) {
  if (!file) throw new Error('The payroll store needs a file.');
  let data = null;
  return {
    async load() {
      if (data) return data;
      try { data = JSON.parse(await readFile(file, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; data = { version: 1, stores: {} }; }
      if (data.version !== 1 || typeof data.stores !== 'object') throw new Error('The payroll store is not a version this code understands.');
      return data;
    },
    async flush() {
      if (!data) return;
      await mkdir(dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, JSON.stringify(data));
      await rename(`${file}.tmp`, file);
    },
  };
}

const blank = () => ({ runs: {}, salaryCents: {}, rates: {}, paid: {}, leaving: {}, super: null, leave: null, leaveReadOn: null, flags: [], checkedAt: null, error: null });

/**
 * @param {object} o
 * @param {(site: string) => object|null} o.linkFor  one store's Xero link from createXero, or null when not connected
 * @param {(site: string, week: string) => Promise<object|null>} o.loadFeed  the Workforce pay week, or null when the feed is not set up
 * @param {object} o.store      from createPayrollStore
 * @param {object} o.audit      the audit log
 * @param {object} o.settings   from loadSettings (mode, paused)
 * @param {object} [o.env]      BOOKS_PAYRUN_POST, BOOKS_PAYRUN_WAIT_MINUTES, BOOKS_HOLIDAYS, BOOKS_SUPER_CLEARING_DAYS, BOOKS_TODAY
 */
export function createPayrollJob({ linkFor, loadFeed, loadPlan = null, store, audit, settings, env = process.env, now = () => Date.now(), draftFile = null }) {
  const posting = ['demo', 'on'].includes((env.BOOKS_PAYRUN_POST ?? 'off').toLowerCase()) ? env.BOOKS_PAYRUN_POST.toLowerCase() : 'off';
  const waitMinutes = Math.max(0, Number(env.BOOKS_PAYRUN_WAIT_MINUTES ?? 60) || 0);
  // Public holidays are left out unless listed, which can only make a super deadline earlier than the law's, never later.
  const holidays = (env.BOOKS_HOLIDAYS ?? '').split(',').map((s) => s.trim()).filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s));
  const clearingDays = Math.max(0, Math.min(7, Number(env.BOOKS_SUPER_CLEARING_DAYS ?? 3) || 0));
  const slips = new Map(); // payslips already read for a draft, by run id and Xero's last-changed stamp
  // Kept on the data disk too, so a restart does not read every draft payslip from Xero again.
  if (draftFile) try { for (const [k, v] of Object.entries(JSON.parse(readFileSync(draftFile, 'utf8')))) slips.set(k, v); } catch { /* nothing kept */ }
  const keepSlips = () => { if (!draftFile) return; try { mkdirSync(dirname(draftFile), { recursive: true }); writeFileSync(`${draftFile}.tmp`, JSON.stringify(Object.fromEntries(slips))); renameSync(`${draftFile}.tmp`, draftFile); } catch { /* still held in memory */ } };
  const last = { at: null, error: null, summary: null };
  const record = (site, action, detail) => audit?.record({ store: site, action, mode: settings.mode, detail });

  async function readDraft(xero, summary) {
    const key = `${summary.id}|${summary.updated}`;
    if (!slips.has(key)) { for (const k of slips.keys()) if (k.startsWith(`${summary.id}|`)) slips.delete(k); slips.set(key, await loadPayRun(xero, summary.id)); keepSlips(); }
    return slips.get(key);
  }

  async function checkDraft({ site, xero, summary, state, today, tenantId }) {
    const run = await readDraft(xero, summary);
    const before = state.runs[run.id] ?? {};
    const base = { id: run.id, periodStart: run.periodStart, periodEnd: run.periodEnd, paymentDate: run.paymentDate, status: 'DRAFT', superCents: run.superCents, checkedAt: new Date(now()).toISOString() };
    const feed = await loadFeed(site, run.periodStart);
    if (!feed) return (state.runs[run.id] = { ...base, state: 'waiting', waiting: 'The Workforce pay week link is not set up or is not answering.', holds: [], notes: [], totals: null });
    const expected = expectedFromFeed(feed);
    // First and final pays, from Xero's own record: someone never on a posted pay run Books has seen is on their
    // first pay; someone with an end date in Xero is on their final pay. Both always hold for a look.
    const history = Object.keys(state.paid ?? {}).length > 0;
    for (const p of expected.people) {
      if (!p.employeeId || p.mode === 'excluded') continue;
      if (history && !state.paid[p.employeeId]) p.firstPay = true;
      if (state.leaving?.[p.employeeId]) p.finalPay = true;
    }
    const recent = Object.values(state.runs).filter((r) => r.status === 'POSTED' && r.totals?.grossCents).sort((a, b) => b.paymentDate.localeCompare(a.paymentDate)).slice(0, 4).map((r) => r.totals.grossCents);
    const result = checkDraftPayRun({ run, expected, today, tenantId, knownSalaryCents: state.salaryCents, recentTotalsCents: recent });
    const award = awardFlags({ expected, today, previous: state.rates });
    const holds = result.state === 'waiting' ? [] : [...result.holds, ...award.holds];
    const entry = { ...base, state: result.state === 'waiting' ? 'waiting' : holds.length ? 'held' : 'ready', waiting: result.waiting, holds, notes: result.notes, flags: award.flags, totals: result.totals, fingerprint: result.fingerprint, rates: award.rates };

    if (entry.state !== 'ready') {
      if (entry.state === 'held' && before.fingerprint !== entry.fingerprint) record(site, 'pay-run-held', { payRunId: run.id, paymentDate: run.paymentDate, holds: holds.map((h) => h.code) });
      return (state.runs[run.id] = entry);
    }
    // The stop window: a pay run that passes is left alone for a while so it can be seen, and paused, before it posts.
    entry.readyAt = before.fingerprint === entry.fingerprint && before.readyAt ? before.readyAt : entry.checkedAt;
    entry.postAfter = new Date(Date.parse(entry.readyAt) + waitMinutes * 60000).toISOString();
    if (before.readyAt !== entry.readyAt) record(site, 'pay-run-passed', { payRunId: run.id, paymentDate: run.paymentDate, netCents: result.totals.netCents, staff: result.totals.headCount, postAfter: entry.postAfter });
    state.runs[run.id] = entry;
    if (now() < Date.parse(entry.postAfter)) return entry;

    if (posting === 'off') { entry.state = 'would-post'; entry.notPosted = 'posting is switched off'; return entry; }
    const who = await xero.identify();
    if (posting === 'demo' && !who.isDemo) { entry.state = 'would-post'; entry.notPosted = 'posting is switched on for Xero\'s demo company only'; return entry; }
    // Read the draft once more: what gets posted must be exactly what was checked.
    const fresh = await loadPayRun(xero, run.id);
    if (fresh.status !== 'DRAFT' || fingerprint(fresh) !== entry.fingerprint) { slips.clear(); entry.state = 'waiting'; entry.waiting = 'The pay run changed in Xero while it was being checked. It will be checked again.'; delete entry.readyAt; return entry; }
    const out = await xero.postPayRun(run.id, { paymentDate: run.paymentDate, netCents: result.totals.netCents, staff: result.totals.headCount, fingerprint: entry.fingerprint });
    if (!out.done) {
      entry.state = out.reason === 'failed' ? 'held' : 'would-post';
      entry.notPosted = out.reason;
      if (out.reason === 'failed') entry.holds = [{ code: 'post-failed', message: 'Xero did not accept the pay run. Open it in Xero to see why.', employeeId: null }];
      return entry;
    }
    const after = payRunFromXero(await xero.payRun(run.id));
    if (after.status !== 'POSTED') { entry.state = 'held'; entry.holds = [{ code: 'post-unconfirmed', message: 'Books asked Xero to post the pay run but Xero still shows it as a draft.', employeeId: null }]; return entry; }
    slips.clear();
    Object.assign(entry, { state: 'posted', status: 'POSTED', postedBy: 'books', postedAt: new Date(now()).toISOString() });
    Object.assign(state.rates, award.rates);
    for (const p of fresh.payslips) { if (p.salaryLines.length && !p.lines.length) state.salaryCents[p.employeeId] = p.grossCents; (state.paid ??= {})[p.employeeId] = run.paymentDate; }
    return entry;
  }

  async function runStore(site, xero, data, today) {
    const state = (data.stores[site] ??= blank());
    const list = (await xero.payRuns()).map(payRunFromXero);
    const tenantId = xero.tenantId ?? null;

    // Pay runs already posted (by Books, or by a person in Xero): remember them for super and for what a salary is.
    for (const summary of list.filter((r) => r.status === 'POSTED' && r.paymentDate >= addDays(today, -120))) {
      const known = state.runs[summary.id];
      // A posted run can be reverted in Xero and posted again with different pay. It is read again whenever Xero's own stamp on it has moved.
      if (known?.status === 'POSTED' && known.totals && known.updated === summary.updated) continue;
      // Seen before this stamp was kept: Xero's list carries the run's totals, so a run whose pay still matches needs no second read.
      if (known?.status === 'POSTED' && known.totals && !known.updated && (summary.paymentDate < addDays(today, -45) || (summary.wagesCents > 0 && summary.wagesCents === known.totals.grossCents && summary.netCents === known.totals.netCents))) { known.updated = summary.updated; continue; }
      const full = await loadPayRun(xero, summary.id);
      for (const p of full.payslips) { if (p.salaryLines.length && !p.lines.length) state.salaryCents[p.employeeId] = p.grossCents; if (!((state.paid ??= {})[p.employeeId] >= full.paymentDate)) state.paid[p.employeeId] = full.paymentDate; }
      if (known?.rates) Object.assign(state.rates, known.rates);
      state.runs[summary.id] = { ...(known ?? {}), id: full.id, periodStart: full.periodStart, periodEnd: full.periodEnd, paymentDate: full.paymentDate, status: 'POSTED', state: 'posted', updated: summary.updated, postedBy: known?.postedBy ?? 'xero', superCents: full.superCents, holds: [], waiting: null,
        totals: { headCount: full.payslips.length, grossCents: full.wagesCents, taxCents: full.taxCents, superCents: full.superCents, netCents: full.netCents } };
    }
    // Two posted pay runs for the same dates: how many people were paid on both. Read once per pair (one call a run), counts only.
    state.sameWeek ??= {};
    const byPeriod = new Map();
    for (const r of list.filter((x) => x.status === 'POSTED' && x.paymentDate >= addDays(today, -60))) { const k = `${r.periodStart}|${r.periodEnd}`; byPeriod.set(k, [...(byPeriod.get(k) ?? []), r]); }
    for (const [k, same] of byPeriod) {
      const sig = same.map((r) => `${r.id}:${r.updated}`).sort().join(',');
      if (same.length < 2) { delete state.sameWeek[k]; continue; }
      if (state.sameWeek[k]?.sig === sig) continue;
      const paidOn = [];
      for (const r of same) paidOn.push(new Set(payRunFromXero(await xero.payRun(r.id)).payslips.filter((p) => p.wagesCents > 0 && p.employeeId).map((p) => p.employeeId)));
      const counts = new Map();
      for (const set of paidOn) for (const id of set) counts.set(id, (counts.get(id) ?? 0) + 1);
      state.sameWeek[k] = { sig, runs: same.length, zero: same.map((r) => r.wagesCents === 0), paid: paidOn.map((s) => s.size), onBoth: [...counts.values()].filter((n) => n > 1).length, people: counts.size };
    }
    // Employees, once a day: leave balances, and who has an end date.
    if (state.leaveReadOn !== today) {
      const employees = [];
      const leaving = {};
      for (const e of await xero.payrollEmployees()) {
        const id = String(e.EmployeeID ?? '').toLowerCase();
        if (e.TerminationDate) leaving[id] = xeroDay(e.TerminationDate);
        if (e.Status && e.Status !== 'ACTIVE') continue;
        const full = await xero.payrollEmployee(e.EmployeeID);
        if (full?.TerminationDate) leaving[id] = xeroDay(full.TerminationDate);
        employees.push(leaveFromEmployee(full));
      }
      state.leave = leaveOwed({ employees });
      state.leaving = leaving;
      state.leaveReadOn = today;
    }
    // Drafts that Xero no longer lists were deleted there. So were posted runs that were reverted and removed: Xero's list is the whole truth.
    const listed = new Set(list.map((r) => r.id));
    if (list.length) for (const [id, r] of Object.entries(state.runs)) if (r.status === 'POSTED' && r.paymentDate >= addDays(today, -120) && !listed.has(id)) delete state.runs[id];
    for (const [id, r] of Object.entries(state.runs)) if (r.status === 'DRAFT' && !listed.has(id)) delete state.runs[id];
    for (const summary of list.filter((r) => r.status === 'DRAFT')) await checkDraft({ site, xero, summary, state, today, tenantId });

    // Super: what each posted pay run owes, and the payments that have left the bank.
    const settingsAccounts = (await xero.payrollSettings()).Accounts ?? [];
    const superAccounts = settingsAccounts.filter((a) => a.Type === 'SUPERANNUATIONLIABILITY');
    const codes = superAccounts.map((a) => a.Code);
    // What Xero's own books say is still owed: the balance of the super payable account. Not every connection can read it.
    let owedCents = null;
    try {
      const ids = new Set(superAccounts.map((a) => String(a.AccountID ?? '').toLowerCase()).filter(Boolean));
      const rows = ids.size ? (await xero.trialBalance({ date: today })).rows.filter((r) => ids.has(String(r.accountId).toLowerCase())) : [];
      if (rows.length) owedCents = rows.reduce((t, r) => t + r.creditCents - r.debitCents, 0);
    } catch { owedCents = null; }
    const posted = Object.values(state.runs).filter((r) => r.status === 'POSTED' && r.paymentDate >= addDays(today, -120)).map((r) => ({ id: r.id, payDay: r.paymentDate, superCents: r.superCents ?? 0 }));
    const payments = codes.length ? superPaymentsFromXero(await xero.moneyInAndOut({ from: addDays(today, -120) }), codes, { toCents: figureCents, toDay: xeroDay }) : [];
    state.super = { ...trackSuper({ runs: posted, payments, today, holidays, clearingDays, owedCents }), accountFound: codes.length > 0 };

    state.checkedAt = new Date(now()).toISOString();
    state.error = null;
    return state;
  }

  return {
    posting, store,
    /** The dashboard's payroll block, from what the last check kept. */
    async snapshot(today = env.BOOKS_TODAY ?? adelaideToday(now())) { return payrollSnapshot(await store.load(), { today }); },
    async runOnce() {
      const today = env.BOOKS_TODAY ?? adelaideToday(now());
      const data = await store.load();
      const summary = { at: new Date(now()).toISOString(), stores: 0, drafts: 0, posted: 0, held: 0, failed: [] };
      for (const site of SITES) {
        let xero = null;
        try { xero = linkFor(site); } catch { xero = null; }
        if (!xero) continue;
        summary.stores += 1;
        try {
          // Xero's calls are a daily allowance (owner, 4 Dec 2026: far fewer calls). Pay runs change on Monday and Tuesday, so that is when
          // Xero is asked every hour; on other days every six hours. A restart asks nothing while the saved check is still that fresh.
          const kept = data.stores[site], payDays = [1, 2].includes(new Date(`${today}T00:00:00Z`).getUTCDay());
          const fresh = kept?.checkedAt && !kept.error && now() - Date.parse(kept.checkedAt) < (payDays ? 55 : 355) * 60000;
          const state = fresh ? kept : await runStore(site, xero, data, today);
          for (const r of Object.values(state.runs)) { if (r.status === 'DRAFT') summary.drafts += 1; if (r.state === 'held') summary.held += 1; if (r.postedBy === 'books' && r.postedAt?.slice(0, 10) === summary.at.slice(0, 10)) summary.posted += 1; }
        } catch (error) {
          const message = error?.notAllowed ? 'Xero has not given Books permission to read payroll. Connect Xero again with the payroll permissions.' : String(error?.message ?? error);
          (data.stores[site] ??= blank()).error = message;
          summary.failed.push({ site, message });
          record(site, 'failed:payroll-check', { error: message });
        }
        // What each recent pay week cost as it was worked (by day, kind of hour and person), from Workforce. It does not need Xero to answer,
        // so it runs even when the pay run check above failed. A week still open to edits is read again every six hours.
        try {
          const state = (data.stores[site] ??= blank());
          state.worked ??= {};
          const weeks = [...new Set(Object.values(state.runs ?? {}).filter((r) => r.periodStart && r.paymentDate >= addDays(today, -70)).map((r) => r.periodStart))].sort().slice(-9);
          let missed = 0;
          for (const week of weeks) {
            const had = state.worked[week];
            if (had && (had.end < addDays(today, -10) || now() - Date.parse(had.at) < 6 * 3600000)) continue;
            const feed = await loadFeed(site, week);
            if (feed) state.worked[week] = { ...workedFromFeed(feed), at: new Date(now()).toISOString() }; else missed += 1;
          }
          for (const week of Object.keys(state.worked)) if (week < addDays(today, -120)) delete state.worked[week];
          state.workedNote = missed ? String(loadFeed.lastError ?? 'The Workforce pay week link is not set up.').slice(0, 200) : null;
        } catch (error) { (data.stores[site] ??= blank()).workedNote = String(error?.message ?? error).slice(0, 200); }
      }
      // The week in progress as Workforce planned it (forecast and roster cost per day), for the rolling count. The last good read is kept.
      if (loadPlan) try {
        const week = addDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7)), plan = await loadPlan(week);
        if (plan) data.plan = { ...plan, at: new Date(now()).toISOString() };
      } catch { /* the pay run checks stand without it */ }
      await store.flush();
      last.at = summary.at; last.summary = summary; last.error = summary.failed[0]?.message ?? null;
      return summary;
    },
    /** One line for the Connections page, in the same shape as the jobs in src/runs.mjs. */
    status() {
      let linked = 0;
      for (const site of SITES) { try { if (linkFor(site)) linked += 1; } catch { /* not connected */ } }
      const s = last.summary;
      const line = !linked ? ['waiting', 'Xero is not connected yet.']
        : !s ? ['running', 'First check has not finished yet.']
        : s.failed.length ? ['failed', `${s.failed.length === 1 ? 'One store' : 'Both stores'} could not be checked: ${s.failed[0].message}`]
        : ['running', `Checked ${s.stores} store${s.stores === 1 ? '' : 's'}: ${s.drafts} draft pay run${s.drafts === 1 ? '' : 's'}${s.held ? `, ${s.held} held` : ''}${s.posted ? `, ${s.posted} posted today` : ''}. Posting is ${posting === 'off' ? 'switched off' : posting === 'demo' ? 'on for the demo company only' : 'on'}.`];
      return { name: 'Pay runs, super and leave', every: 'Every hour on Monday and Tuesday, every 6 hours on other days', state: line[0], detail: line[1], at: last.at };
    },
    /** Runs on a timer. Returns a function that stops it. */
    start({ everyMinutes = 30 } = {}) {
      const tick = () => { this.runOnce().catch((error) => { last.error = String(error?.message ?? error); }); };
      const timer = setInterval(tick, Math.max(5, everyMinutes) * 60000);
      timer.unref?.();
      tick();
      return () => clearInterval(timer);
    },
  };
}

/**
 * The payroll job built from the settings, for src/runs.mjs and scripts/payroll.mjs.
 *   xeroLink  from createXeroLink (src/xero-link.mjs), or null while Xero is not set up
 *   env       BOOKS_DATA_DIR, BOOKS_WORKFORCE_URL, BOOKS_WORKFORCE_PAYROLL_TOKEN, and the ones createPayrollJob reads
 */
export function payrollJobFromEnv({ env = process.env, xeroLink = null, audit, settings, fetcher = fetch, now = () => Date.now() }) {
  const links = new Map();
  const linkFor = (site) => {
    if (!xeroLink) return null;
    const link = xeroLink.linkFor(site); // throws while the store is not connected
    if (!links.has(site) || links.get(site).tenantId !== link.tenantId) links.set(site, { ...withLedger(createXero({ ...link, settings, audit, job: 'payroll', readOnly: xeroLink.status().readOnly !== false, fetcher }), { dir: env.BOOKS_DATA_DIR ?? null, tenantId: link.tenantId, store: site, now }), tenantId: link.tenantId });
    return links.get(site);
  };
  // The pay week feed's key: its own setting, else worked out from the supplier feed's secret by the same one-way step Workforce uses
  // (server/books-payroll-feed.mjs there: change both or neither), so no extra setting has to be made by hand.
  const feedKey = payrollFeedKey(env.BOOKS_WORKFORCE_PAYROLL_TOKEN, env.BOOKS_WORKFORCE_FEED_TOKEN);
  const feedSet = Boolean(env.BOOKS_WORKFORCE_URL && feedKey);
  const loadFeed = async (site, week) => {
    if (!feedSet) { loadFeed.lastError = 'The Workforce pay week link is not set up.'; return null; }
    try { return await fetchPayrollFeed({ baseUrl: env.BOOKS_WORKFORCE_URL, token: feedKey, site, week, fetcher }); }
    catch (error) { loadFeed.lastError = String(error?.message ?? error); audit?.record({ store: site, action: 'failed:payroll-feed', mode: settings.mode, detail: { error: String(error?.message ?? error) } }); return null; }
  };
  const loadPlan = feedSet ? (week) => fetchWeekPlan({ baseUrl: env.BOOKS_WORKFORCE_URL, token: feedKey, week, fetcher }) : null;
  return createPayrollJob({ linkFor, loadFeed, loadPlan, store: createPayrollStore({ file: `${env.BOOKS_DATA_DIR ?? './private'}/payroll.json` }), draftFile: env.BOOKS_DATA_DIR ? `${env.BOOKS_DATA_DIR}/payroll-drafts.json` : null, audit, settings, env, now });
}

// What a person still has to do by hand, and why. Shown on the dashboard so nothing is forgotten.
export const BY_HAND = {
  stp: { what: 'File the pay run with the ATO (Single Touch Payroll) in Xero', why: 'Xero gives outside software no way to file it. It takes one press in Xero after the pay run is posted.' },
  wages: { what: 'Pay the wages from the bank', why: 'Posting a pay run does not move money. The bank file has to be uploaded and approved in the bank by a person.' },
  super: { what: 'Approve the super payment in Xero', why: 'Xero asks an authorised person for a code sent to their phone, and gives outside software no way to send super.' },
};

const HOLD_KIND = { 'first-pay': 'First pay', 'final-pay': 'Final pay', 'back-pay': 'Back pay', blocked: 'Blocked in Workforce', 'below-award': 'Paid under the award', 'award-table-old': 'Award rates are out of date', 'salary-unverified': 'Salary not confirmed yet' };

/**
 * Everything the dashboard shows about payroll: plain data, whole cents, no HTML.
 * @param {object} data   what the payroll store holds ({ stores: { prospect, grove } })
 * @param {object} o      { today }
 */
export function payrollSnapshot(data, { today }) {
  const out = { asOf: today, stores: {}, holds: [], byHand: [] };
  for (const [site, state] of Object.entries(data?.stores ?? {})) {
    const runs = Object.values(state.runs ?? {});
    const drafts = runs.filter((r) => r.status === 'DRAFT').sort((a, b) => a.paymentDate.localeCompare(b.paymentDate));
    const posted = runs.filter((r) => r.status === 'POSTED').sort((a, b) => b.paymentDate.localeCompare(a.paymentDate));
    const next = drafts[0] ?? null;
    const lastPosted = posted[0] ?? null;
    const flags = [...(next?.flags ?? []), ...(state.leave?.flags ?? [])];
    out.stores[site] = {
      checkedAt: state.checkedAt ?? null, error: state.error ?? null,
      next: next && { id: next.id, payDay: next.paymentDate, weekStart: next.periodStart, weekEnd: next.periodEnd, state: next.state, waiting: next.waiting ?? null, notPosted: next.notPosted ?? null, postAfter: next.postAfter ?? null,
        staff: next.totals?.headCount ?? null, grossCents: next.totals?.grossCents ?? null, taxCents: next.totals?.taxCents ?? null, superCents: next.totals?.superCents ?? null, netCents: next.totals?.netCents ?? null,
        holds: next.holds ?? [], notes: next.notes ?? [] },
      last: lastPosted && { id: lastPosted.id, payDay: lastPosted.paymentDate, postedBy: lastPosted.postedBy ?? 'xero', staff: lastPosted.totals?.headCount ?? null, grossCents: lastPosted.totals?.grossCents ?? null, superCents: lastPosted.superCents ?? null, netCents: lastPosted.totals?.netCents ?? null },
      super: state.super && { owingCents: state.super.owingCents, nextDue: state.super.nextDue, runs: state.super.runs.slice(-8), unmatchedPayments: state.super.unmatchedPayments, accountFound: state.super.accountFound, lastPaymentSeen: state.super.lastPaymentSeen ?? null, owedInXeroCents: state.super.owedInXeroCents ?? null, unseen: state.super.unseen ?? 0 },
      leave: state.leave && { annualCents: state.leave.annualCents, annualHours: state.leave.annualHours, complete: state.leave.complete, people: state.leave.people, readOn: state.leaveReadOn },
      flags,
    };

    // One failed read mends itself on the next try. It is the owner's only when Xero refuses permission, or nothing has been read for a day.
    const stale = !state.checkedAt || state.checkedAt.slice(0, 10) < addDays(today, -1);
    if (state.error && (stale || /permission/i.test(state.error))) out.holds.push({ store: site, who: 'Payroll', kind: 'Could not be checked', level: 'warn', cents: 0, area: 'payroll', detail: state.error });
    if (next?.state === 'held') {
      const groups = new Map();
      for (const h of next.holds) { const g = groups.get(h.code) ?? []; g.push(h); groups.set(h.code, g); }
      for (const [code, list] of groups) {
        const people = list.filter((h) => h.employeeId).length;
        out.holds.push({ store: site, who: people ? `Pay run, ${people} ${people === 1 ? 'person' : 'people'}` : 'Pay run', kind: HOLD_KIND[code] ?? (people ? 'Does not match Workforce' : 'Not posted'), level: ['first-pay', 'final-pay', 'back-pay'].includes(code) ? 'warn' : 'crit', cents: next.totals?.netCents ?? 0, area: 'payroll', ref: next.id,
          detail: list.slice(0, 4).map((h) => h.message).join(' ') + (list.length > 4 ? ` And ${list.length - 4} more.` : '') });
      }
    }
    for (const a of state.super?.alerts ?? []) out.holds.push({ store: site, who: 'Super', kind: a.code === 'super-late' ? 'Late' : a.code === 'super-payment-unmatched' ? 'Payment does not match a pay run' : a.code === 'super-not-seen' ? 'Books cannot see the super payments' : a.code === 'super-owing-in-xero' ? 'Xero shows super still owed' : 'Needs approving in Xero', level: a.level, cents: a.cents ?? 0, area: 'payroll', detail: a.message });
    // Leave that only reads oddly (a negative balance, a large balance) stays in the payroll block; what needs a fix in Xero comes here.
    for (const f of flags.filter((x) => x.level === 'warn' && !['leave-negative', 'leave-excess'].includes(x.code))) out.holds.push({ store: site, who: f.code.startsWith('leave') ? 'Leave' : 'Award rates', kind: f.message, level: 'warn', cents: 0, area: 'payroll' });

    // The steps only a person can do, for the newest posted pay run.
    if (lastPosted && lastPosted.paymentDate >= addDays(today, -7)) {
      out.byHand.push({ store: site, step: 'stp', payDay: lastPosted.paymentDate, ...BY_HAND.stp });
      out.byHand.push({ store: site, step: 'wages', payDay: lastPosted.paymentDate, cents: lastPosted.totals?.netCents ?? null, ...BY_HAND.wages });
    }
    const due = state.super?.nextDue;
    if (due) out.byHand.push({ store: site, step: 'super', payDay: due.payDay, cents: state.super.owingCents, dueOn: due.dueOn, sendBy: due.sendBy, ...BY_HAND.super });
  }
  return out;
}
