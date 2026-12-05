// The two jobs the Books service runs by itself, and what each is waiting on:
//   - the supplier invoice run (every 15 minutes): reads the connected store mailboxes, matches each invoice to its
//     Workforce order and the confirmed payee list, and raises supplier queries through the write guard;
//   - the till close pull (at start, then every few hours): reads the last nights' closes from Kitchen and keeps them.
// Both only read. Neither starts until its settings exist, and each says in plain words what is missing.

import { createInvoiceRun, openInvoiceStore } from './mailbox-run.mjs';
import { createInvoiceReader } from './invoice-reader.mjs';
import { workforceBooksLoader, fetchWorkforceFeed } from './workforce-feed.mjs';
import { fetchCloseFeed } from './kitchen-feed.mjs';
import { createCloseStore } from './close-store.mjs';
import { addDays, pullCloses } from './nightly-close.mjs';
import { payrollJobFromEnv, payrollFeedKey } from './payroll-run.mjs';
import { fetchTillCounts } from './till-counts.mjs';
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { createXero, xeroDay } from './xero.mjs';
import { withLedger } from './xero-ledger.mjs';
import { salesDeposits } from './till-to-bank.mjs';
import { dailyCosts, dailyBankOut, costsByPayee, unapprovedBills, regularPayees, cosHeavyPayees, fixedShare } from './week-costs.mjs';
import { supplierHistory, abnsToCheck } from './xero-history.mjs';
import { bankAllocation } from './bank-allocation.mjs';
import { profitFromXero, profitPeriods, unreconciledSummary } from './xero-profit.mjs';
import { xeroBillFor, contactFor, alreadyInXero } from './bill-entry.mjs';
import { approvalKey } from './approvals.mjs';
import { fetchLinkedInvoice } from './invoice-links.mjs';
import { createAbnChecks } from './abn-lookup.mjs';

const SITES = ['prospect', 'grove'];
const adelaideToday = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Adelaide' }).format(new Date(ms));
const wholeCents = (value, fallback) => (Number.isInteger(Number(value)) && Number(value) >= 0 && value !== '' && value != null ? Number(value) : fallback);

/**
 * @param {object} options
 *   env        the settings: BOOKS_DATA_DIR, ANTHROPIC_API_KEY, BOOKS_WORKFORCE_URL, BOOKS_WORKFORCE_FEED_TOKEN,
 *              BOOKS_KITCHEN_URL, BOOKS_FEED_TOKEN, BOOKS_PER_BILL_CAP_CENTS, BOOKS_EXTRA_CHARGE_CENTS, BOOKS_CLOSE_DAYS
 *   mail       { [store]: mailbox } from createConnections, or null
 *   payees     from openPayees, or null
 *   audit, settings  the audit log and the Books settings (mode, paused)
 * @returns {{ invoices, closes, start(): () => void, status(): Array<{ name, state: 'running'|'waiting'|'failed', detail }> }}
 */
export function createRuns({ env = process.env, mail = null, xero = null, payees = null, approvals = () => ({}), invoiceStore: givenInvoiceStore = null, photoBoxes = [], audit, settings, fetcher = fetch, now = () => Date.now() }) {
  const dataDir = env.BOOKS_DATA_DIR ?? './private';
  const last = { feedError: null, closes: null, closesError: null };
  const weekOrders = { asked: 0, at: null, orders: [] };
  const tillCounts = { asked: 0, at: null, by: null };
  const tillKey = payrollFeedKey(env.BOOKS_WORKFORCE_PAYROLL_TOKEN, env.BOOKS_WORKFORCE_FEED_TOKEN);

  // Supplier invoices. The Workforce price list is not trusted (Zaynn, 28 Nov 2026), so catalogueTrusted stays off.
  const limits = () => ({ perBillCents: wholeCents(env.BOOKS_PER_BILL_CAP_CENTS, 150000), extraChargeCents: wholeCents(env.BOOKS_EXTRA_CHARGE_CENTS, 0), priceToleranceCents: 0 });
  const feedSet = Boolean(env.BOOKS_WORKFORCE_URL && env.BOOKS_WORKFORCE_FEED_TOKEN);
  const loadInvoiceBooks = workforceBooksLoader({ baseUrl: env.BOOKS_WORKFORCE_URL, token: env.BOOKS_WORKFORCE_FEED_TOKEN, payees: () => payees?.forChecks() ?? {}, limits, fetcher,
    onError: (error) => { last.feedError = String(error?.message ?? error); } });
  // The public ABN register, for a printed ABN that is not the one on the supplier's Xero contact (abn-lookup.mjs).
  const abnChecks = createAbnChecks({ file: `${dataDir}/abn-checks.json`, fetcher, now });
  const reader = createInvoiceReader({ apiKey: env.ANTHROPIC_API_KEY ?? '', fetcher });
  const invoiceStore = givenInvoiceStore ?? (mail ? openInvoiceStore(env.BOOKS_INVOICE_DB ?? `${dataDir}/invoices.sqlite`) : null);
  const invoices = mail ? createInvoiceRun({ mailboxes: [...Object.values(mail), ...photoBoxes], reader, store: invoiceStore, audit, settings, fetcher, now, linkReader: ({ text }) => fetchLinkedInvoice({ text, fetcher }),
    dextAddresses: { prospect: env.BOOKS_DEXT_PROSPECT, grove: env.BOOKS_DEXT_GROVE },
    historyOf: async (store) => { try { const h = JSON.parse(await readFile(`${dataDir}/sales-deposits.json`, 'utf8'))[store]?.history ?? null; return h ? { ...h, abnChecks: await abnChecks.all() } : null; } catch { return null; } },
    loadInvoiceBooks: async () => { last.feedError = null; return loadInvoiceBooks(); } }) : null;

  // Till closes.
  const closesSet = Boolean(env.BOOKS_KITCHEN_URL && env.BOOKS_FEED_TOKEN);
  const closeStore = closesSet ? createCloseStore({ file: `${dataDir}/till-closes.json` }) : null;
  const closes = {
    store: closeStore,
    async runOnce() {
      if (!closesSet) return { skipped: 'the Kitchen feed is not set up' };
      const today = env.BOOKS_TODAY ?? adelaideToday(now());
      const days = Math.max(1, Math.min(60, Number(env.BOOKS_CLOSE_DAYS ?? 7) || 7));
      try {
        const out = await pullCloses({ sites: SITES, from: addDays(today, -days), to: addDays(today, -1), today, store: closeStore,
          fetchFeed: (ask) => fetchCloseFeed({ baseUrl: env.BOOKS_KITCHEN_URL, token: env.BOOKS_FEED_TOKEN, fetcher, ...ask }) });
        // Older days Books has never read (for the weekly figures), a few each run so Kitchen is not hammered.
        const back = Math.max(days, Math.min(70, Number(env.BOOKS_CLOSE_HISTORY_DAYS ?? 42) || 42));
        let filled = 0;
        for (const site of SITES) {
          for (let n = days + 1; n <= back && filled < 24; n += 1) {
            const date = addDays(today, -n);
            if (await closeStore.get(site, date)) continue;
            try { await closeStore.save(await fetchCloseFeed({ baseUrl: env.BOOKS_KITCHEN_URL, token: env.BOOKS_FEED_TOKEN, fetcher, site, date })); filled += 1; } catch { break; }
          }
        }
        if (filled) await closeStore.flush();
        last.closes = { at: new Date(now()).toISOString(), read: out.read + filled, failed: out.failed.length, changed: out.changed.length, firstFailure: out.failed[0]?.message ?? null };
        last.closesError = null;
        audit?.record({ action: 'till-closes-read', mode: settings.mode, detail: { read: out.read, failed: out.failed.length, changed: out.changed.length } });
        return last.closes;
      } catch (error) {
        last.closesError = String(error?.message ?? error);
        audit?.record({ action: 'failed:till-closes-read', mode: settings.mode, detail: { error: last.closesError } });
        return { failed: last.closesError };
      }
    },
  };

  // Bills into Xero: every checked invoice that is ready (or that the owner approved) becomes a draft bill in that
  // store's Xero. Outside live mode, or on a look-only Xero link, nothing is written: Books records what it would enter.
  const billsFile = `${dataDir}/bills-entered.json`;
  let billsDone = null;
  const billsLoad = async () => { if (!billsDone) { try { billsDone = JSON.parse(await readFile(billsFile, 'utf8')); } catch { billsDone = {}; } } return billsDone; };
  const billsLast = { at: null, error: null, summary: null };
  const bills = {
    async runOnce() {
      if (!xero || !invoiceStore) return { skipped: 'Xero or the mailboxes are not set up' };
      const done = await billsLoad();
      const decided = approvals();
      const seen = new Set(), todo = { prospect: [], grove: [] };
      for (const r of invoiceStore.list(600)) {
        if (r.kind !== 'invoice' || !r.bill || !todo[r.store] || !r.invoice?.number) continue;
        const who = r.supplier?.name ?? r.decision?.supplier?.name ?? r.issuer?.name ?? r.message?.from ?? 'Unknown sender';
        const key = approvalKey({ store: r.store, who, number: r.invoice.number });
        if (seen.has(key)) continue;
        seen.add(key);
        const aboutBank = r.decision?.urgent === true || r.freezeSupplier === true || [...(r.flags ?? []), ...(r.check?.issues ?? [])].some((f) => /bank/.test(String(f?.code ?? f)));
        const choice = aboutBank ? null : decided[key]?.decision ?? null;
        const ready = choice === 'approved' || (choice !== 'set-aside' && r.bill.status === 'ready' && r.decision?.ready !== false);
        if (!ready || ['entered', 'in-xero'].includes(done[key]?.state)) continue;
        todo[r.store].push({ key, r });
      }
      const summary = { at: new Date(now()).toISOString(), entered: 0, wouldEnter: 0, inXero: 0, cannot: 0, failed: null };
      for (const store of SITES) {
        if (!todo[store].length) continue;
        try {
          const link = xero.linkFor(store), client = withLedger(createXero({ ...link, settings, audit, job: 'bills', readOnly: xero.status().readOnly !== false, fetcher }), { dir: dataDir, tenantId: link.tenantId, store, now });
          const [contacts, existing] = [await client.contacts(), await client.bills({ modifiedSince: new Date(now() - 150 * 86400000).toISOString() })];
          for (const { key, r } of todo[store].slice(0, 40)) {
            const contact = contactFor({ abn: r.issuer?.abn ?? r.supplier?.abn ?? null, names: [r.supplier?.name, r.issuer?.name, r.bill.supplierName] }, contacts);
            const built = xeroBillFor(r.bill, { contact });
            const base = { at: summary.at, store, supplierName: r.bill.supplierName ?? r.supplier?.name ?? null, number: r.invoice.number, totalCents: r.bill.amountCents ?? null };
            if (!built.ok) { done[key] = { ...base, state: 'cannot', why: built.why }; summary.cannot += 1; continue; }
            const already = alreadyInXero(r.bill, contact, existing);
            if (already) { done[key] = { ...base, state: 'in-xero', why: `Already in Xero (${String(already.Status ?? '').toLowerCase()}).` }; summary.inXero += 1; continue; }
            const out = await client.createBill(built.payload, { supplier: base.supplierName, invoice: base.number, totalCents: base.totalCents, lines: built.summary.lines });
            if (out.done) { done[key] = { ...base, state: 'entered', why: 'Entered in Xero as a draft bill.' }; summary.entered += 1; }
            else if (out.reason === 'failed') { done[key] = { ...base, state: 'cannot', why: `Xero did not take it: ${String(out.error?.message ?? 'no reason given').slice(0, 200)}` }; summary.cannot += 1; }
            else { done[key] = { ...base, state: 'would-enter', why: `Not entered: ${out.reason}.`, lines: built.summary.lines, gstCents: built.summary.gstCents }; summary.wouldEnter += 1; }
          }
        } catch (error) { summary.failed = `${store}: ${String(error?.message ?? error).slice(0, 200)}`; }
      }
      await mkdir(dataDir, { recursive: true });
      await writeFile(`${billsFile}.tmp`, JSON.stringify(done));
      await rename(`${billsFile}.tmp`, billsFile);
      billsLast.at = summary.at; billsLast.summary = summary; billsLast.error = summary.failed;
      try { await writeFile(`${billsFile}.last`, JSON.stringify(summary)); } catch { /* shown from memory */ }
      return summary;
    },
    /** Every invoice Books has tried to enter, newest first. No bank details. */
    async list() { return Object.values(await billsLoad()).sort((a, b) => String(b.at).localeCompare(String(a.at))); },
    status() {
      const s = billsLast.summary;
      const line = !xero || !invoiceStore ? ['waiting', 'Xero and the mailboxes both need to be connected.']
        : !s ? ['running', 'First run has not finished yet.']
        : s.failed ? ['failed', `Could not check Xero: ${s.failed}`]
        : ['running', `Last run: ${s.entered} entered, ${s.wouldEnter} would be entered once writing is on, ${s.inXero} already in Xero, ${s.cannot} could not be built.`];
      return { name: 'Bills into Xero', every: 'Every 6 hours', state: line[0], detail: line[1], at: billsLast.at };
    },
  };

  // Sales money in the bank: the deposits each store's Xero records against its sales accounts, read look-only
  // every three hours and kept as day, way of paying and amount (no account details), for the till to bank check.
  const depositsFile = `${dataDir}/sales-deposits.json`;
  const depositsLast = { at: null, error: null, counts: null };
  const deposits = {
    async runOnce({ only = null } = {}) {
      if (!xero) return { skipped: 'Xero is not set up' };
      let saved = {};
      try { saved = JSON.parse(await readFile(depositsFile, 'utf8')); } catch { /* first read */ }
      const at = new Date(now()).toISOString(), counts = {}, failed = [];
      const today = env.BOOKS_TODAY ?? adelaideToday(now());
      const why = (error) => String(error?.message ?? error).slice(0, 200);
      // Saved after every part, so a restart half way through keeps what was already read.
      const keep = async () => { await mkdir(dataDir, { recursive: true }); await writeFile(`${depositsFile}.tmp`, JSON.stringify(saved)); await rename(`${depositsFile}.tmp`, depositsFile); };
      let until = null;
      for (const store of SITES) {
        if (only && !only.includes(store)) { counts[store] = saved[store]?.deposits?.length ?? 0; continue; }
        try {
          const link = xero.linkFor(store), client = withLedger(createXero({ ...link, settings, audit, job: 'bank', readOnly: true, fetcher }), { dir: dataDir, tenantId: link.tenantId, store, now });
          const from = new Date(now() - 75 * 86400000).toISOString().slice(0, 10);
          const part = async (name, work) => { try { await work(); await keep(); } catch (error) { if (error?.dailyLimit) throw error; failed.push(`${store} ${name}: ${why(error)}`); } };
          const accounts = await client.accounts();
          // One read of a year of bank lines serves everything below. If it fails, the last 75 days are read alone so the week's figures still fill.
          let yearMoney = null;
          try { yearMoney = await client.moneyInAndOut({ from: new Date(now() - 370 * 86400000).toISOString().slice(0, 10) }); } catch (error) { if (error?.dailyLimit) throw error; failed.push(`${store} year of bank lines: ${why(error)}`); }
          const money = yearMoney ? yearMoney.filter((d) => { const day = xeroDay(d.DateString ?? d.Date); return day && day >= from; }) : await client.moneyInAndOut({ from });
          const rows = salesDeposits(money, accounts);
          // A part that fails below keeps what the last good read held for it.
          saved[store] = { ...(saved[store] ?? {}), at, from, deposits: rows };
          counts[store] = rows.length;
          await keep();
          // What each day cost (bills and bank spending, before GST) and who was paid, for the weekly result.
          let docs = null;
          await part('costs', async () => {
            docs = { invoices: await client.invoices({ from }), creditNotes: await client.creditNotes({ from }), moneyInAndOut: money, accounts };
            saved[store].costs = dailyCosts(docs); saved[store].bankOut = dailyBankOut(docs); saved[store].payees = costsByPayee(docs);
          });
          // Which account each bank payee belongs to, from a year of coded bank lines.
          if (yearMoney) await part('bank lines', async () => { saved[store].allocation = bankAllocation({ moneyInAndOut: yearMoney, accounts, today }); });
          // What Xero already holds about each supplier and bill (a year of history, every bill number), so Books can settle its own questions.
          let yearBills = null;
          await part('history', async () => {
            yearBills = await client.bills({ modifiedSince: new Date(now() - 400 * 86400000).toISOString() });
            // Bills in Xero and not approved yet, for the week in progress (from the same read: no extra Xero call).
            saved[store].unapproved = unapprovedBills({ bills: yearBills, accounts, from: new Date(now() - 21 * 86400000).toISOString().slice(0, 10) });
            if (yearMoney) saved[store].history = { ...supplierHistory({ bills: yearBills, contacts: await client.contacts(), moneyInAndOut: yearMoney, today }), rule: 2 };
          });
          // Who is paid regularly: the fixed costs. From a year of bills and bank lines; from the last 75 days when the year could not be read.
          await part('fixed costs', async () => {
            if (yearMoney && yearBills) {
              const yearPayees = costsByPayee({ invoices: yearBills, moneyInAndOut: yearMoney, accounts });
              saved[store].regular = regularPayees({ payees: yearPayees, today }); saved[store].regularFrom = 'year';
              saved[store].cosHeavy = cosHeavyPayees(yearPayees);
              // Every fixed cost with its weekly share over the year: the same figure each week.
              saved[store].fixedShare = fixedShare({ payees: yearPayees, regular: saved[store].regular, cosHeavy: saved[store].cosHeavy, today }); saved[store].fixedRule = 6;
            }
            else if (docs && saved[store].regularFrom !== 'year') { saved[store].regular = regularPayees({ ...docs, today, minMonths: 3 }); saved[store].regularFrom = 'recent'; }
          });
          // Xero's own profit and loss for each of the last eight weeks and the month to date: wages, fees, journals and all.
          await part('profit', async () => {
            const { weeks, month } = profitPeriods(today);
            const one = async (p) => { const r = await client.profitAndLossWithTotals(p); return { ...p, ...profitFromXero(r.rows, r.totals) }; };
            const read = { weeks: [], month: await one(month) };
            for (const w of weeks) read.weeks.push(await one(w));
            saved[store].profit = read;
          });
          // What is in Xero but not matched to a bank line yet. Until those are matched, Xero's profit can still move.
          await part('unreconciled', async () => { saved[store].unreconciled = unreconciledSummary(await client.unreconciled(), accounts); });
        } catch (error) { failed.push(`${store}: ${why(error)}`); if (error?.dailyLimit) until = Math.max(until ?? 0, error.until); }
      }
      await keep();
      depositsLast.at = at; depositsLast.counts = counts; depositsLast.error = failed.join(' ') || null;
      return { at, counts, failed, until };
    },
    async all() { try { return JSON.parse(await readFile(depositsFile, 'utf8')); } catch { return {}; } },
    status() {
      const c = depositsLast.counts;
      const line = !xero ? ['waiting', 'Xero needs to be connected.'] : !depositsLast.at ? ['running', 'First read has not finished yet.']
        : depositsLast.error ? ['failed', `Could not read the bank lines: ${depositsLast.error}`]
        : ['running', `Last read: ${SITES.map((k) => `${c[k] ?? 0} sales deposits for ${k === 'grove' ? 'Golden Grove' : 'Prospect'}`).join(', ')}.`];
      return { name: 'Sales money in the bank', every: 'Every 6 hours', state: line[0], detail: line[1], at: depositsLast.at };
    },
  };

  // Payroll: checks the draft pay run against Workforce, tracks super and leave. Posting stays off unless
  // BOOKS_PAYRUN_POST says otherwise, and even then goes through the write guard. See docs/payroll.md.
  const payroll = payrollJobFromEnv({ env, xeroLink: xero, audit, settings, fetcher, now });

  return {
    invoices, closes, payroll, bills, deposits,
    /** What Books has really read, for the dashboard (src/live-snapshot.mjs). No bank details are in any of it. */
    async liveData() {
      const today = env.BOOKS_TODAY ?? adelaideToday(now());
      // Orders placed in Workforce for delivery this week and next, valued at the prices on the order, for the running COGS. Asked for at most
      // every ten minutes (it is Workforce, not Xero); the last good answer is kept when Workforce does not answer.
      if (feedSet && now() - (weekOrders.asked ?? 0) > 10 * 60000) {
        weekOrders.asked = now();
        try {
          const feed = await fetchWorkforceFeed({ baseUrl: env.BOOKS_WORKFORCE_URL, token: env.BOOKS_WORKFORCE_FEED_TOKEN, from: new Date(Date.parse(`${today}T00:00:00Z`) - 8 * 86400000).toISOString().slice(0, 10), fetcher });
          const names = new Map(feed.suppliers.map((s) => [s.id, s.name]));
          weekOrders.at = new Date(now()).toISOString();
          weekOrders.orders = feed.orders.filter((o) => o.status !== 'cancelled').map((o) => ({ site: o.site, supplier: names.get(o.supplier) ?? o.supplier, delivery: o.delivery,
            cents: Math.round((o.lines ?? []).reduce((t, l) => t + (Number(l.qty) || 0) * (Number(l.unitPrice) || 0), 0) * 100), unpriced: (o.lines ?? []).some((l) => !(Number(l.unitPrice) > 0)) }));
        } catch { /* the last good answer stands */ }
      }
      // Who closed each night and the second till count staff type into Stax: asked of Workforce at most every ten minutes, the last good answer kept.
      if (env.BOOKS_WORKFORCE_URL && tillKey && now() - tillCounts.asked > 10 * 60000) {
        tillCounts.asked = now();
        try { tillCounts.by = await fetchTillCounts({ baseUrl: env.BOOKS_WORKFORCE_URL, token: tillKey, from: addDays(today, -75), fetcher }); tillCounts.at = new Date(now()).toISOString(); } catch { /* the last good answer stands */ }
      }
      const closesBy = {};
      for (const site of SITES) closesBy[site] = closeStore ? (await closeStore.all(site)).map((c) => c.feed) : [];
      let pay = null;
      try { pay = JSON.parse(await readFile(`${dataDir}/payroll.json`, 'utf8')); } catch { /* no pay run checked yet */ }
      // Each store's Xero history carries what the ABN register has said so far; anything still to look up is fetched behind this read.
      const invoiceResults = invoiceStore?.list(300) ?? [], held = await deposits.all(), checks = await abnChecks.all();
      const withChecks = Object.fromEntries(Object.entries(held ?? {}).map(([k, v]) => [k, v?.history ? { ...v, history: { ...v.history, abnChecks: checks } } : v]));
      const pending = abnsToCheck(invoiceResults, Object.fromEntries(Object.entries(withChecks).map(([k, v]) => [k, v?.history ?? null]))).filter((a) => !checks[a]);
      if (pending.length) abnChecks.ensure(pending);
      return { today, closes: closesBy, invoiceResults, payroll: pay, deposits: withChecks, orders: weekOrders.orders, ordersAt: weekOrders.at, tillCounts: tillCounts.by };
    },
    /** After the confirmed payee list changes: invoices held only for that are read again on the next run. Returns how many. */
    payeesChanged: () => invoiceStore?.forgetWaitingOnPayees?.() ?? 0,
    /** What the invoice run has read so far, newest first. Bank details are never stored. */
    invoiceResults: (limit = 100) => invoiceStore?.list(limit) ?? [],
    /** What the bills run did with each ready invoice, newest first. */
    billsEntered: () => bills.list(),
    /** Starts both on their timers. Returns a function that stops them. */
    start({ invoiceMinutes = 15, closeHours = 3 } = {}) {
      const stops = [];
      if (invoices) stops.push(invoices.start({ everyMinutes: invoiceMinutes }));
      if (closesSet) {
        const timer = setInterval(() => { closes.runOnce(); }, Math.max(1, closeHours) * 3600000);
        timer.unref?.();
        closes.runOnce();
        stops.push(() => clearInterval(timer));
      }
      if (xero && invoiceStore) {
        // Asked every six hours. A restart inside that time shows the last run kept on disk and asks Xero nothing.
        const run = async () => {
          try {
            const last = JSON.parse(await readFile(`${billsFile}.last`, 'utf8'));
            if (last?.at && now() - Date.parse(last.at) < 355 * 60000) { if (!billsLast.summary) { billsLast.at = last.at; billsLast.summary = last; billsLast.error = last.failed ?? null; } return; }
          } catch { /* no run kept yet */ }
          bills.runOnce().catch((error) => { billsLast.error = String(error?.message ?? error); });
        };
        const timer = setInterval(run, 60 * 60000);
        timer.unref?.();
        setTimeout(run, 90000).unref?.();
        stops.push(() => clearInterval(timer));
      }
      if (xero) {
        // A read that fails is tried again in 15 minutes, up to three times, instead of waiting three hours.
        let tries = 0;
        const run = (only = null) => { deposits.runOnce({ only }).then((r) => { if (r?.until) setTimeout(run, Math.min(Math.max(r.until - now(), 60000) + 120000, 6 * 3600000)).unref?.(); else if (r?.failed?.length && tries < 3) { tries += 1; setTimeout(run, 15 * 60000).unref?.(); } else tries = 0; }).catch((error) => { depositsLast.error = String(error?.message ?? error); }); };
        const timer = setInterval(() => run(), 6 * 3600000);
        timer.unref?.();
        // After a restart only the stores whose saved read is older than five and three quarter hours, or incomplete, are read again: a deploy should not spend Xero's daily allowance.
        const boot = async () => {
          const had = await deposits.all();
          const stale = SITES.filter((k) => !(had[k]?.at && now() - Date.parse(had[k].at) < 345 * 60000 && had[k].payees && had[k].history && had[k].allocation && had[k].regular && had[k].fixedShare && had[k].fixedRule === 6 && Array.isArray(had[k].unapproved) && had[k].history.rule === 2));
          const newest = SITES.map((k) => had[k]?.at).filter(Boolean).sort().at(-1) ?? null;
          if (newest) { depositsLast.at = newest; depositsLast.counts = Object.fromEntries(SITES.map((k) => [k, had[k]?.deposits?.length ?? 0])); }
          if (stale.length) run(stale);
          // A read that was fresh at this restart is due six hours after it was made, not six hours after the restart: with several
          // releases in a day the six-hour timer alone would keep starting again and the read would go stale.
          const fresh = SITES.filter((k) => !stale.includes(k) && had[k]?.at);
          if (fresh.length) setTimeout(() => run(fresh), Math.max(60000, Math.min(...fresh.map((k) => Date.parse(had[k].at))) + 6 * 3600000 - now())).unref?.();
        };
        setTimeout(() => { boot().catch(() => run()); }, 150000).unref?.();
        stops.push(() => clearInterval(timer));
      }
      const stopPayroll = payroll.start({ everyMinutes: 60 });
      if (typeof stopPayroll === 'function') stops.push(stopPayroll);
      return () => stops.forEach((stop) => stop());
    },
    /** One line per job for the Connections page. */
    status() {
      const run = invoices?.status() ?? null;
      // Where passing link invoices to Dext stands, per store. Never the address itself.
      const dextNote = (r) => (r?.dext ? ` Dext: ${[['prospect', 'Prospect'], ['grove', 'Golden Grove']].filter(([k]) => r.dext[k]).map(([k, n]) => `${n} ${r.dext[k].address === 'yes' ? `address ${r.dext[k].from}` : `no address (${r.dext[k].from})`}, sending ${r.dext[k].on ? 'on' : 'off'}`).join('; ')}. ${r.dext.forwarded} passed on, ${r.resendAsked ?? 0} resend${(r.resendAsked ?? 0) === 1 ? '' : 's'} asked${r.lastDay ? `; in the last day ${r.lastDay.passedOn} passed on, ${r.lastDay.resendsAsked} asked` : ''}.` : '');
      const invoiceLine = !mail ? ['waiting', 'The accounts mailboxes are not set up yet.']
        : !Object.values(mail).some((m) => m.status().connected) ? ['waiting', 'No mailbox is connected yet.']
        : !reader.enabled ? ['waiting', 'Invoice reading is not set up yet.']
        : !feedSet ? ['waiting', 'The Workforce orders and suppliers link is not set up yet.']
        : last.feedError ? ['failed', `Workforce did not answer: ${last.feedError}`]
        : !run ? ['running', 'First read has not finished yet.']
        : run.skipped ? ['waiting', `Waiting: ${run.skipped}.`]
        : run.stopped ? ['failed', `The last read stopped early: ${String(run.stopped).slice(0, 300)}`]
        : ['running', `Last read found ${run.found} invoice${run.found === 1 ? '' : 's'}: ${run.ready} ready, ${run.held} held, ${run.supplierQueries} supplier quer${run.supplierQueries === 1 ? 'y' : 'ies'} (${run.sent} sent).${dextNote(run)}`];
      const closeLine = !closesSet ? ['waiting', 'The Kitchen feed is not set up yet.']
        : last.closesError ? ['failed', `Could not read the closes: ${last.closesError}`]
        : !last.closes ? ['running', 'First read has not finished yet.']
        : last.closes.failed ? ['failed', `${last.closes.failed} of ${last.closes.read + last.closes.failed} store-days could not be read. ${last.closes.firstFailure ?? ''}`.trim()]
        : ['running', `Last read ${last.closes.read} store-days${last.closes.changed ? `, ${last.closes.changed} changed since the read before` : ''}.`];
      return [
        { name: 'Supplier invoices', every: 'Every 15 minutes', state: invoiceLine[0], detail: invoiceLine[1], at: run?.at ?? null },
        { name: 'Nightly till closes', every: 'Every 3 hours', state: closeLine[0], detail: closeLine[1], at: last.closes?.at ?? null },
        payroll.status(),
        deposits.status(),
        bills.status(),
      ];
    },
  };
}
