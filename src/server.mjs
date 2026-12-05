// The Books service: the dashboard, the owner sign-in, and the connect buttons for Xero and the two
// accounts mailboxes. The dashboard still works its numbers out from the made-up sample books; when the
// real links are trusted, only `loadBooks` changes.
//
// Hosted (BOOKS_PUBLIC_URL set, or running on Render) every page except /health needs the owner's
// sign-in, and stays shut until the owner password (BOOKS_OWNER_PASSWORD) and BOOKS_KEY are set. On a laptop with
// neither set it opens freely, with sample numbers only.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildSnapshot } from './snapshot.mjs';
import { loadSettings } from './guard.mjs';
import { openAudit } from './audit.mjs';
import { createOwnerAccess, hashPassword } from './owner-access.mjs';
import { sealedFile } from './sealed-file.mjs';
import { createXeroLink, openTokenStore, xeroSettings, STORES } from './xero-link.mjs';
import { createMailbox, storeMailboxes } from './mailbox.mjs';
import { openPayees } from './payees.mjs';
import { planPayeesFromXero } from './payees-from-xero.mjs';
import { createXero, xeroHealth, keepXeroLimits, xeroCallsLeft, xeroDay } from './xero.mjs';
import { withLedger, ledgerHealth } from './xero-ledger.mjs';
import { fetchWorkforceFeed, feedToBooks } from './workforce-feed.mjs';
import { createRuns } from './runs.mjs';
import { buildLiveSnapshot, invoicedPrices, rejudge } from './live-snapshot.mjs';
import { settleFromHistory, waitsOnPayee, payeeWaitNote } from './xero-history.mjs';
import { booksAgainstXero } from './books-against-xero.mjs';
import { openApprovals } from './approvals.mjs';
import { planPaymentsFromXero, forScreen } from './payments-from-xero.mjs';
import { billFlow, billsToTrace } from './bill-flow.mjs';
import { moneyOut } from './money-out.mjs';
import { cashCheck } from './cash-check.mjs';
import { balanceChecks, loanMirror } from './balance-checks.mjs';
import { documentLines } from './xero-audit.mjs';
import { basWorking, taxSetup, statementPeriods, statementDue } from './bas-working.mjs';
import { taxPrompts } from './tax-prompts.mjs';
import { createPhotoUploads, createUploadAccess, UPLOAD_STORES, UPLOAD_TYPES, MAX_UPLOAD_BYTES } from './photo-uploads.mjs';
import { profitFromXero } from './xero-profit.mjs';
import { sampleBooks } from '../fixtures/sample.mjs';
import { payrollSnapshot } from './payroll-run.mjs';
import { samplePayroll } from '../fixtures/payroll-sample.mjs';
import { costsPage, readCostReport } from './cost-report.mjs';
import { plainPayee } from './week-costs.mjs';
import { openTargets, buildTargets, targetsFeed, targetsPage, feedAccess } from './targets.mjs';
import { pricesFeed } from './prices-feed.mjs';
import { payWeeks } from './live-snapshot.mjs';

const webDir = fileURLToPath(new URL('../web/', import.meta.url));
const STORE_NAME = { prospect: 'Prospect', grove: 'Golden Grove' };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Builds the Xero and mailbox connections from the settings. Either is null until its settings exist. */
export function createConnections({ env = process.env, fetcher = fetch, now = () => Date.now() } = {}) {
  const dataDir = env.BOOKS_DATA_DIR ?? './private';
  const publicUrl = (env.BOOKS_PUBLIC_URL ?? '').replace(/\/+$/, '');
  const key = env.BOOKS_KEY ?? '';
  let xero = null;
  let mail = null;
  if (key) {
    mkdirSync(dataDir, { recursive: true });
    const settings = xeroSettings({ ...env, ...(publicUrl && !env.BOOKS_XERO_REDIRECT_URI ? { BOOKS_XERO_REDIRECT_URI: `${publicUrl}/xero/callback` } : {}) });
    if (settings.clientId && settings.clientSecret) {
      // Which organisation each store must be, as read from Xero and set in the host's settings. A real connection to any other is refused.
      const expected = Object.fromEntries([['prospect', 'PROSPECT'], ['grove', 'GROVE']].map(([store, K]) => [store, env[`BOOKS_XERO_${K}_LEGAL_NAME`] && env[`BOOKS_XERO_${K}_ABN`] ? { legalName: env[`BOOKS_XERO_${K}_LEGAL_NAME`], abn: env[`BOOKS_XERO_${K}_ABN`] } : null]).filter(([, v]) => v));
      xero = createXeroLink({ settings, expected, tokens: openTokenStore({ path: env.BOOKS_XERO_DB ?? `${dataDir}/xero.sqlite`, key }), demoOnly: env.BOOKS_XERO_ALLOW_REAL !== 'yes', fetcher, now });
    }
    const config = { tenantId: (env.BOOKS_MAIL_TENANT_ID ?? '').trim(), clientId: (env.BOOKS_MAIL_CLIENT_ID ?? '').trim(), clientSecret: (env.BOOKS_MAIL_CLIENT_SECRET ?? '').trim(), redirectUri: `${publicUrl || 'http://localhost'}/mail/callback` };
    const boxes = storeMailboxes(env);
    if (config.tenantId && config.clientId && config.clientSecret && boxes.length) {
      mail = Object.fromEntries(boxes.map(({ store, mailbox }) => [store, createMailbox({ config, mailbox, store, shared: env.BOOKS_MAIL_SHARED === 'yes', allowSend: true, fetcher, now,
        tokens: sealedFile({ file: `${dataDir}/mail-${store}.sealed`, key }) })]));
    }
  }
  return { xero, mail };
}

export function createBooksServer({ env = process.env, loadBooks = () => sampleBooks(env.BOOKS_TODAY), audit = null, connections = null, runs = null, startRuns = false, fetcher = fetch, now = () => Date.now() } = {}) {
  const settings = loadSettings(env);
  const hosted = Boolean(env.BOOKS_PUBLIC_URL || env.RENDER);
  // The off switch is kept on disk when hosted, so a restart or a new release never switches Books back on by itself.
  const pauseFile = hosted ? `${env.BOOKS_DATA_DIR ?? './private'}/paused.json` : null;
  if (pauseFile) { try { if (JSON.parse(readFileSync(pauseFile, 'utf8')).paused === true) settings.paused = true; } catch { /* never switched off */ } }
  const keepPause = () => {
    if (!pauseFile) return;
    mkdirSync(env.BOOKS_DATA_DIR ?? './private', { recursive: true });
    writeFileSync(`${pauseFile}.tmp`, JSON.stringify({ paused: settings.paused, at: new Date(now()).toISOString() }));
    renameSync(`${pauseFile}.tmp`, pauseFile);
  };
  // The password can be given as a hash, or typed as it is into the host's secret settings (hashed here, never logged).
  const passwordHash = env.BOOKS_OWNER_PASSWORD_HASH || (env.BOOKS_OWNER_PASSWORD ? hashPassword(env.BOOKS_OWNER_PASSWORD) : '');
  const access = createOwnerAccess({ passwordHash, key: env.BOOKS_KEY, hosted, now });
  if (!audit) {
    if (hosted) mkdirSync(env.BOOKS_DATA_DIR ?? './private', { recursive: true });
    audit = openAudit(hosted ? `${env.BOOKS_DATA_DIR ?? './private'}/audit.sqlite` : ':memory:');
  }
  const { xero, mail } = connections ?? createConnections({ env, fetcher, now });
  const pendingMail = new Map(); // state → { store, verifier, expires }
  // The confirmed payee list needs the key (it is encrypted) and a real sign-in (the password is asked again).
  const payees = env.BOOKS_KEY && access.state === 'ready' ? openPayees({ file: `${env.BOOKS_DATA_DIR ?? './private'}/payees.sealed`, key: env.BOOKS_KEY }) : null;
  // The jobs Books runs by itself. They exist only on the hosted service with a sign-in, and start only when asked to.
  // Xero is read behind the Payments, BAS and Money out pages, never while the owner waits: a year of bills can take
  // minutes when Xero slows Books down. A page shows the last finished read at once and starts a new one when that is
  // old. With nothing read yet it says so and refreshes itself. One read at a time per store.
  const lines = new Map();
  // Every look-only read goes through the shared copy of the store's Xero records (hosted only), so pages and jobs do not each ask Xero again.
  if (hosted) keepXeroLimits(`${env.BOOKS_DATA_DIR ?? './private'}/xero-limits.json`);
  // A page read costs about ten calls. Under this many calls left for the day, only the bank and payroll jobs read Xero: pages show their saved copy and start nothing.
  const FLOOR = 150;
  const low = (link) => { const left = xeroCallsLeft(link?.tenantId); return left !== null && left < FLOOR; };
  const reader = (link, job = 'pages') => withLedger(createXero({ ...link, settings, audit, job, readOnly: true, fetcher }), { dir: hosted ? env.BOOKS_DATA_DIR ?? './private' : null, tenantId: link.tenantId, store: link.store, now });
  // Each read is also kept on the data disk (hosted only), so a restart opens the pages with the last read instead of an empty one.
  // forDisk says what may be kept: never a contact's or an account's bank details.
  const behind = (keepMs, load, { name = null, forDisk = (read) => read, whole = () => true } = {}) => {
    const kept = new Map();
    const file = name && hosted ? `${env.BOOKS_DATA_DIR ?? './private'}/page-read-${name}.json` : null;
    if (file) try { for (const [store, read] of Object.entries(JSON.parse(readFileSync(file, 'utf8')))) if (read?.at) kept.set(store, { read: { ...read, fromDisk: true } }); } catch { /* nothing kept yet */ }
    const keep = () => {
      if (!file) return;
      try {
        const out = {};
        for (const [store, e] of kept) if (e.read && !e.read.fromDisk) out[store] = forDisk(e.read); else if (e.read) out[store] = e.read;
        mkdirSync(env.BOOKS_DATA_DIR ?? './private', { recursive: true }); writeFileSync(`${file}.tmp`, JSON.stringify(out)); renameSync(`${file}.tmp`, file);
      } catch { /* the page still works from memory */ }
    };
    return {
      get: (store) => kept.get(store) ?? {},
      /** partOk: a copy kept from before a restart will do, even without the part left off the disk (only the page that needs that part asks again). */
      start(store, link, today, fresh = false, { partOk = false } = {}) {
        const e = kept.get(store) ?? {};
        if (e.pending) return e.pending;
        if (low(link)) { if ((!e.read || !whole(e.read)) && !e.error) kept.set(store, { ...e, error: 'Xero\'s calls for today are nearly used up, so this page waits until they are back.', errorAt: now() }); return null; }
        const old = !e.read || now() - e.read.at > keepMs || (!partOk && !whole(e.read)); // a copy from the disk can lack a part the page needs
        if (!fresh && (!old || (e.error && now() - e.errorAt < 120000))) return null;
        const turn = (lines.get(store) ?? Promise.resolve()).then(() => load(store, link, today));
        e.pending = turn.then((read) => { kept.set(store, { read }); keep(); }, (error) => { kept.set(store, { read: e.read, error: String(error?.message ?? error), errorAt: now() }); });
        lines.set(store, e.pending);
        kept.set(store, e);
        return e.pending;
      },
    };
  };
  const pageWaitMs = Number.parseInt(env.BOOKS_PAGE_WAIT_MS ?? '', 10) >= 0 ? Number.parseInt(env.BOOKS_PAGE_WAIT_MS, 10) : 3000;
  const waitBriefly = async (pending) => {
    const list = pending.filter(Boolean);
    if (!list.length) return;
    let timer;
    await Promise.race([Promise.all(list), new Promise((done) => { timer = setTimeout(done, pageWaitMs); })]);
    clearTimeout(timer);
  };
  const READING = 'Reading this from Xero now. The first read can take a few minutes. This page refreshes itself.';
  const again = (to) => ({ Refresh: `8; url=${to}` });
  const notesFile = hosted ? `${env.BOOKS_DATA_DIR ?? './private'}/page-read-bill-notes.json` : null;
  const billNotes = new Map();
  if (notesFile) try { for (const [k, v] of Object.entries(JSON.parse(readFileSync(notesFile, 'utf8')))) billNotes.set(k, v); } catch { /* none kept yet */ }
  const keepNotes = () => { if (notesFile) try { mkdirSync(env.BOOKS_DATA_DIR ?? './private', { recursive: true }); writeFileSync(`${notesFile}.tmp`, JSON.stringify(Object.fromEntries(billNotes))); renameSync(`${notesFile}.tmp`, notesFile); } catch { /* kept in memory */ } };
  const paymentReads = behind(6 * 3600000, async (store, link, today) => {
    const from = new Date(Date.parse(`${today}T00:00:00Z`) - 365 * 86400000).toISOString().slice(0, 10);
    let read;
    {
      const client = reader(link, 'payments');
      read = { at: now(), bills: await client.invoices({ from }), contacts: await client.contacts() };
      // How bills reach Xero today (drafts included), with Xero's own notes on the newest few. A fault here never hides the payments.
      try {
        const all = await client.bills({ modifiedSince: now() - 90 * 86400000 }), histories = {};
        // Xero's notes on a bill only change when the bill does, so each is asked for once per change, not on every read.
        for (const b of billsToTrace(all, 8)) { const k = `${b.InvoiceID}|${b.UpdatedDateUTC ?? ''}`; if (!billNotes.has(k)) { if (billNotes.size > 400) billNotes.clear(); billNotes.set(k, await client.billHistory(b.InvoiceID)); keepNotes(); } histories[b.InvoiceID] = billNotes.get(k); }
        read.flow = billFlow({ bills: all, histories, today });
      } catch (error) { read.flowError = String(error?.message ?? error); }
    }
    return read;
  }, { name: 'payments', forDisk: ({ contacts, ...read }) => read, whole: (read) => Boolean(read.contacts) });
  const basReads = behind(12 * 3600000, async (store, link, today) => {
    let read;
    {
      const client = reader(link, 'payments');
      // Both companies lodge their activity statement quarterly (owner, 4 Dec 2026).
      const setup = taxSetup(await client.organisation(), { cycle: 'quarterly' });
      read = { at: now(), setup, periods: [] };
    // Xero's own balances today, for the checks under the working. A fault here never hides the working.
    try { read.balances = { rows: (await client.trialBalance({ date: today })).rows, accounts: await client.accounts() }; } catch (error) { read.balancesError = String(error?.message ?? error); }
    // Every line on this file's loan account with the other company over the last year (dates and amounts), so a gap between the two files can be traced to its lines.
    try {
      const other = store === 'prospect' ? /golden\s*grove|\bgg\b/i : /prospect/i, yearAgo = new Date(now() - 390 * 86400000).toISOString().slice(0, 10);
      const codes = new Set((read.balances?.accounts ?? []).filter((a) => a.Status !== 'ARCHIVED' && a.Code && /loan/i.test(a.Name ?? '') && other.test(a.Name ?? '')).map((a) => String(a.Code)));
      if (codes.size) read.balances.loanLines = documentLines({ invoices: await client.invoices({ from: yearAgo }), creditNotes: await client.creditNotes({ from: yearAgo }), moneyInAndOut: await client.moneyInAndOut({ from: yearAgo }), manualJournals: await client.manualJournals({ from: yearAgo }) })
        .filter((l) => codes.has(String(l.accountCode)) && l.date && l.debitCents).map((l) => ({ date: l.date, cents: l.debitCents }));
    } catch { /* the balance check still stands without the lines */ }
      if (setup.basis && setup.cycle) {
        const { current, last } = statementPeriods(setup.cycle, today);
        // On a cash basis a bill paid in the period can be dated long before it: read a year further back.
        const from = setup.basis === 'cash' ? new Date(Date.parse(`${last.from}T00:00:00Z`) - 365 * 86400000).toISOString().slice(0, 10) : last.from;
        const docs = { invoices: await client.invoices({ from }), creditNotes: await client.creditNotes({ from }), moneyInAndOut: await client.moneyInAndOut({ from: last.from }), manualJournals: await client.manualJournals({ from: last.from }),
          payments: setup.basis === 'cash' ? await client.payments({ from: last.from }) : [], taxRates: await client.taxRates(), payRuns: await client.payRuns() };
        read.periods = [last, current].map((p, i) => ({ ...basWorking({ basis: setup.basis, ...p, ...docs }), open: i === 1, due: statementDue({ cycle: setup.cycle, periodEnd: p.to }) }));
        // On a cash basis a bill gives its GST credit only once it is paid in Xero. The GST sitting in approved, unpaid supplier bills
        // is credit still to come: it lowers a later statement the moment those bills are paid and matched (owner asked why so high, 4 Dec 2026).
        if (setup.basis === 'cash') {
          const cents = (v) => Math.round(Number(v ?? 0) * 100), open = docs.invoices.filter((b) => b.Type === 'ACCPAY' && b.Status === 'AUTHORISED' && cents(b.AmountDue) > 0 && cents(b.Total) > 0 && !/\b(ato|australian tax(ation)? office|tax office)\b/i.test(b.Contact?.Name ?? ''));
          read.unpaidBills = { count: open.length, owingCents: open.reduce((t, b) => t + cents(b.AmountDue), 0), gstCents: open.reduce((t, b) => t + Math.round(cents(b.TotalTax) * cents(b.AmountDue) / cents(b.Total)), 0) };
        }
        // Three lawful ways to pay less or later, from the same read: bills to pay before the quarter ends, GST that looks unclaimed,
        // and the company tax on the year so far against the instalment asked for. One more Xero call (the year's profit).
        try {
          const fy = `${Number(today.slice(0, 4)) - (today.slice(5, 7) < '07' ? 1 : 0)}-07-01`;
          let yearToDate = null;
          try { const r = await client.profitAndLossWithTotals({ from: fy, to: today }); const pnl = profitFromXero(r.rows, r.totals); yearToDate = { from: fy, to: today, netCents: pnl.netCents, proven: pnl.proven }; } catch { /* the other two still stand */ }
          read.prompts = taxPrompts({ basis: setup.basis, today, period: current, invoices: docs.invoices, moneyInAndOut: docs.moneyInAndOut, taxRates: docs.taxRates, yearToDate });
        } catch (error) { read.promptsError = String(error?.message ?? error).slice(0, 200); }
        // Xero does not tell outside software whether a statement was lodged. What it does hold is the bill the bookkeeper enters for it:
        // a bill to the tax office dated in the two months after the period, and whether that bill is paid.
        try {
          const done = read.periods[0], until = new Date(Date.parse(`${done.to}T00:00:00Z`) + 62 * 86400000).toISOString().slice(0, 10);
          const bills = docs.invoices.filter((b) => b.Type === 'ACCPAY' && ['AUTHORISED', 'PAID'].includes(b.Status) && /\b(ato|australian tax(ation)? office|tax office)\b/i.test(b.Contact?.Name ?? '') && (() => { const d = xeroDay(b.DateString ?? b.Date); return d && d > done.to && d <= until; })());
          const want = Math.round(done.figures.net * 100), cents = (v) => Math.round(Number(v ?? 0) * 100);
          const bill = bills.sort((a, b) => Math.abs(cents(a.Total) - want) - Math.abs(cents(b.Total) - want))[0];
          if (bill) done.inXero = { name: String(bill.InvoiceNumber || bill.Reference || 'Tax office bill').slice(0, 60), totalCents: cents(bill.Total), owingCents: cents(bill.AmountDue), paid: bill.Status === 'PAID' || cents(bill.AmountDue) === 0, dueOn: xeroDay(bill.DueDateString ?? bill.DueDate) };
          else done.inXero = false;
        } catch { /* the working still stands */ }
      }
    }
    return read;
  }, { name: 'bas', forDisk: (read) => (read.balances ? { ...read, balances: { ...read.balances, accounts: read.balances.accounts.map(({ BankAccountNumber, ...a }) => a) } } : read) });
  const linksNow = () => Object.fromEntries(STORES.map((store) => { try { return [store, xero.linkFor(store)]; } catch { return [store, null]; } }));
  // Keep both reads warm on the hosted service, so the pages open with figures already there.
  if (startRuns && xero) {
    const warm = () => {
      const links = linksNow(), today = adelaideDay(now());
      for (const store of STORES) if (links[store]) {
        // A restart keeps the copies on disk and asks Xero nothing until they are old (4 Dec 2026: a deploy cost 10 to 12 calls a store here).
        paymentReads.start(store, links[store], today, false, { partOk: true });
        // A saved BAS read from before the tax prompts existed is read again now, but only for a store with plenty of Xero calls left.
        basReads.start(store, links[store], today, Boolean(basReads.get(store).read) && !basReads.get(store).read.prompts && !basReads.get(store).read.promptsError && (xeroCallsLeft(links[store].tenantId) ?? 0) > 600);
        // What each cost is, month by month: read by itself once a day, and straight away for a store that has none.
        if (!low(links[store]) && costsReading[store] !== 'reading' && (!costsSaved?.reports?.[store] || now() - Date.parse(costsSaved.readAt ?? 0) > 20 * 3600000)) readCosts(store);
      }
    };
    setTimeout(warm, 60000).unref();
    setInterval(warm, 3600000).unref();
  }
  const approvals = openApprovals({ file: `${env.BOOKS_DATA_DIR ?? './private'}/approvals.json` });
  // Photos of paper invoices sent from a phone, read by the invoice run like one more mailbox for each store.
  const photos = createPhotoUploads({ dir: `${env.BOOKS_DATA_DIR ?? './private'}/photo-uploads`, now });
  const uploadAccess = createUploadAccess({ key: env.BOOKS_KEY ?? '', feedSecret: env.BOOKS_WORKFORCE_FEED_TOKEN ?? '', hosted, now });
  if (!runs && hosted && access.state === 'ready') runs = createRuns({ env, mail, xero, payees, photoBoxes: photos.boxes(), approvals: () => approvals.all(), audit, settings, fetcher, now });
  const stopRuns = startRuns && runs ? runs.start() : null;
  // What each cost is, month by month (src/cost-report.mjs). Read from Xero only when the owner asks, kept on the data disk.
  const costsFile = `${env.BOOKS_DATA_DIR ?? './private'}/cost-report.json`;
  let costsSaved = null;
  try { costsSaved = JSON.parse(readFileSync(costsFile, 'utf8')); } catch { /* nothing read yet */ }
  const costsReading = {};
  const connectedStores = () => (xero ? xero.status().stores.filter((s) => s.connected).map((s) => s.store) : []);
  const readCosts = async (store) => {
    costsReading[store] = 'reading';
    try {
      const report = await readCostReport({ xero: reader(xero.linkFor(store), 'costs'), store, today: adelaideDay(now()) });
      costsSaved = { readAt: new Date(now()).toISOString(), reports: { ...(costsSaved?.reports ?? {}), [store]: report } };
      if (hosted) { mkdirSync(env.BOOKS_DATA_DIR ?? './private', { recursive: true }); writeFileSync(`${costsFile}.tmp`, JSON.stringify(costsSaved)); renameSync(`${costsFile}.tmp`, costsFile); }
      audit.record({ store, action: 'costs-read', mode: settings.mode, actor: 'owner', detail: { months: report.months.length, agree: report.months.filter((m) => m.agrees).length } });
      delete costsReading[store];
    } catch (error) {
      costsReading[store] = `failed: ${String(error?.message ?? error).slice(0, 200)}`;
      audit.record({ store, action: 'failed:costs-read', mode: settings.mode, actor: 'owner', detail: { error: String(error?.message ?? error) } });
    }
  };
  // The targets Books sets, and what they sit beside (src/targets.mjs). Workforce reads them through /api/targets/feed.
  const targets = openTargets({ file: `${env.BOOKS_DATA_DIR ?? './private'}/targets.json` });
  const targetsNow = async () => {
    const payWeeksBy = {};
    try {
      const live = runs?.liveData ? await runs.liveData() : null;
      if (live) for (const store of STORES) payWeeksBy[store] = payWeeks({ feeds: live.closes?.[store] ?? [], payrollState: live.payroll?.stores?.[store] ?? null, today: live.today, toleranceCents: { cash: 5000 } });
    } catch { /* the targets still show without the pay weeks */ }
    return buildTargets({ targets, reports: costsSaved?.reports ?? {}, payWeeksBy });
  };
  const addressOf = (req) => String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? 'unknown').split(',')[0].trim();

  // Books pages load nothing from anywhere else: their own inline style and script, and their own address for data.
  // So nothing injected into a page can call out, and nothing else can frame Books or take its forms. Hosted, the
  // browser is also told to use https only.
  const SAFE = { 'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    ...(hosted ? { 'strict-transport-security': 'max-age=31536000' } : {}) };
  const send = (res, status, body, type = 'application/json; charset=utf-8', headers = {}) => {
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'same-origin', ...SAFE, ...headers });
    res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
  };
  const page = (res, status, title, inner, headers) => send(res, status, shell(title, inner), 'text/html; charset=utf-8', headers);
  const redirect = (res, to, headers = {}) => { res.writeHead(303, { location: to, 'cache-control': 'no-store', ...SAFE, ...headers }); res.end(); };
  const form = async (req) => {
    let text = '';
    for await (const chunk of req) { text += chunk; if (text.length > 4096) throw Object.assign(new Error('Too large'), { status: 413 }); }
    return new URLSearchParams(text);
  };
  // A form may only be posted from Books' own pages.
  const sameSite = (req) => {
    // A browser sends "Origin: null" when the page hid its referrer, so "null" is treated as no Origin at all
    // and the browser's own Sec-Fetch-Site (which a page cannot forge) decides.
    const origin = req.headers.origin === 'null' ? '' : req.headers.origin;
    if (!origin) return req.headers['sec-fetch-site'] ? req.headers['sec-fetch-site'] === 'same-origin' : !hosted;
    try { return new URL(origin).host === req.headers.host; } catch { return false; }
  };

  function connectionsPage(note = '', ok = false) {
    const row = (title, detail, connected, href) => `<div class="row" style="flex-wrap:nowrap"><div class="main"><b>${esc(title)} <span class="pill ${connected ? 'good' : ''}" style="margin-left:6px;vertical-align:1px">${connected ? 'Connected' : 'Not connected'}</span></b><span>${esc(detail)}</span></div><a class="btn" href="${href}">${connected ? 'Reconnect' : 'Connect'}</a></div>`;
    const off = (why) => `<div class="row"><div class="main"><span>${esc(why)}</span></div></div>`;
    const xeroRows = xero ? xero.status().stores.map((s) => row(STORE_NAME[s.store], s.connected ? `${s.organisation.name}${s.organisation.isDemo ? ' (demo company)' : ''}` : 'Xero organisation', s.connected, `xero/connect?store=${s.store}`)).join('')
      : off('Xero is not set up on the server yet.');
    const mailRows = mail ? Object.values(mail).map((m) => { const s = m.status(); return row(STORE_NAME[m.store], s.connected ? `${s.account ?? m.mailbox}` : m.mailbox, s.connected, `mail/connect?store=${m.store}`); }).join('')
      : off('The accounts mailboxes are not set up on the server yet.');
    const mode = { live: 'Live. Books can pay, post and send.', shadow: 'Shadow mode. Books reads and says what it would do. Nothing is paid, posted or sent.' }[settings.mode] ?? 'Test mode. Books only reads. Nothing is paid, posted or sent.';
    return `${nav('connections')}<h1>Set-up</h1><p class="sub">${mode}</p>${noteLine(note, ok)}
      <div class="pair"><div class="card"><div class="label">Xero</div>${xeroRows}</div><div class="card"><div class="label">Accounts mailboxes</div>${mailRows}</div></div>
      ${runs ? `<div class="card full"><div class="label">What Books runs by itself</div>${runs.status().map((r) => { const held = r.state === 'failed' && /comes back at/.test(r.detail ?? ''); /* Xero's daily allowance running out is a wait with a known end, not a fault */ return `<div class="row" style="flex-wrap:nowrap"><div class="main"><b>${esc(r.name)} <span class="pill ${r.state === 'running' ? 'good' : held ? 'warn' : r.state === 'failed' ? 'bad' : ''}" style="margin-left:6px;vertical-align:1px">${r.state === 'running' ? 'Running' : held ? 'Waiting on Xero' : r.state === 'failed' ? 'Failed' : 'Waiting'}</span></b><span style="white-space:normal">${esc(/found 0 invoices/.test(r.detail ?? '') ? `Nothing new at the last read.${/ Dext: .*$/.exec(r.detail)?.[0] ?? ''}` : String(r.detail ?? '').replace(/(\d+) store-days?/g, (m, n) => `${n} night${n === '1' ? '' : 's'} across the stores`).replace(/(\d+) could not be built/, (m, n) => `${n} waiting on something in Xero first`))} ${esc(r.every)}.</span></div></div>`; }).join('')}</div>` : ''}`;
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://books.local');
      const path = url.pathname.replace(/\/+$/, '') || '/';
      const get = req.method === 'GET';
      if (get && path === '/api/health' || get && path === '/health') return send(res, 200, { ok: true, mode: settings.mode });

      if (path === '/api/health/feed') {
        // Look-only, by the secret Books and Workforce already share: whether each read is arriving, and why not. Counts, dates and
        // error text only. No money, no names, no bank details.
        if (!get) return send(res, 405, { error: 'Read only.' });
        const allowed = feedAccess(env.BOOKS_TARGETS_FEED_TOKEN || env.BOOKS_WORKFORCE_FEED_TOKEN, req.headers.authorization);
        if (allowed !== 'ok') return send(res, allowed === 'off' ? 503 : 401, { error: allowed === 'off' ? 'The feed is not switched on.' : 'Not authorised.' });
        const live = (await runs?.liveData?.().catch(() => null)) ?? {}, links = xero ? linksNow() : {}, dir = env.BOOKS_DATA_DIR ?? './private';
        const count = (v) => (Array.isArray(v) ? v.length : v == null ? null : true);
        const stores = Object.fromEntries(STORES.map((store) => {
          const d = live.deposits?.[store] ?? {}, pay = live.payroll?.stores?.[store] ?? {}, feeds = live.closes?.[store] ?? [], tenantId = links[store]?.tenantId ?? null;
          const recent = feeds.filter((f) => f.date >= new Date(now() - 30 * 86400000).toISOString().slice(0, 10));
          return [store, {
            xero: { connected: Boolean(links[store]), ...(tenantId ? xeroHealth(tenantId) ?? {} : {}) },
            ledger: tenantId ? ledgerHealth({ dir, tenantId }) : null,
            bank: { at: d.at ?? null, from: d.from ?? null, deposits: count(d.deposits), costs: count(d.costs), bankOut: count(d.bankOut), payees: count(d.payees), regular: count(d.regular), regularFrom: d.regularFrom ?? null, fixedShare: count(d.fixedShare), allocation: count(d.allocation?.payees), history: count(d.history), profitWeeks: count(d.profit?.weeks), unreconciled: count(d.unreconciled) },
            payroll: { error: pay.error ?? null, checkedAt: pay.checkedAt ?? null, leaveReadOn: pay.leaveReadOn ?? null, workedNote: pay.workedNote ?? null, sameWeek: Object.fromEntries(Object.entries(pay.sameWeek ?? {}).map(([k, { sig, ...x }]) => [k, x])), worked: Object.entries(pay.worked ?? {}).map(([week, w]) => ({ week, at: w.at, days: w.days?.length ?? 0, people: w.people?.length ?? 0 })),
              runs: Object.values(pay.runs ?? {}).filter((r) => r.paymentDate >= new Date(now() - 60 * 86400000).toISOString().slice(0, 10)).map((r) => ({ periodStart: r.periodStart, periodEnd: r.periodEnd, paymentDate: r.paymentDate, status: r.status, state: r.state ?? null, postedBy: r.postedBy ?? null, headCount: r.totals?.headCount ?? null, zero: r.totals ? r.totals.grossCents === 0 : null })).sort((a, b) => String(a.paymentDate).localeCompare(String(b.paymentDate))) },
            closes: { nights: feeds.length, last: feeds.map((f) => f.date).sort().at(-1) ?? null, notClosed: recent.filter((f) => f.closed === false).map((f) => f.date).sort() },
            pages: { payments: { at: paymentReads.get(store).read?.at ?? null, error: paymentReads.get(store).error ?? null, reading: Boolean(paymentReads.get(store).pending) }, bas: { at: basReads.get(store).read?.at ?? null, error: basReads.get(store).error ?? null, reading: Boolean(basReads.get(store).pending) } },
            costs: { has: Boolean(costsSaved?.reports?.[store]), reading: costsReading[store] ?? null },
          }];
        }));
        return send(res, 200, { schema: 'stax-books-health', version: 1, at: new Date(now()).toISOString(), commit: String(env.RENDER_GIT_COMMIT ?? '').slice(0, 7) || null, mode: settings.mode, upSeconds: Math.round(process.uptime()), today: live.today ?? null, costsReadAt: costsSaved?.readAt ?? null,
          jobs: (runs?.status?.() ?? []).map((j) => ({ name: j.name, state: j.state, detail: String(j.detail ?? '').slice(0, 600), at: j.at ?? null })), stores });
      }

      if (path === '/api/targets/feed') {
        // Look-only, for Workforce, by the secret the two already share. Shares and supplier names only.
        if (!get) return send(res, 405, { error: 'Read only.' });
        const allowed = feedAccess(env.BOOKS_TARGETS_FEED_TOKEN || env.BOOKS_WORKFORCE_FEED_TOKEN, req.headers.authorization);
        if (allowed !== 'ok') return send(res, allowed === 'off' ? 503 : 401, { error: allowed === 'off' ? 'The targets feed is not switched on.' : 'Not authorised.' });
        return send(res, 200, targetsFeed(await targetsNow(), { now: now() }));
      }

      if (path === '/api/prices/feed') {
        // Look-only, for Workforce, by the secret the two already share: the newest invoiced price of each item (src/prices-feed.mjs).
        if (!get) return send(res, 405, { error: 'Read only.' });
        const allowed = feedAccess(env.BOOKS_TARGETS_FEED_TOKEN || env.BOOKS_WORKFORCE_FEED_TOKEN, req.headers.authorization);
        if (allowed !== 'ok') return send(res, allowed === 'off' ? 503 : 401, { error: allowed === 'off' ? 'The prices feed is not switched on.' : 'Not authorised.' });
        return send(res, 200, pricesFeed(runs?.invoiceResults?.(5000) ?? [], { now: now() }));
      }

      if (access.state === 'shut') return page(res, 503, 'Books is not set up', '<h1>Books is not set up yet</h1><details class="about"><summary>About this page</summary><p class="sub">The owner password and key have not been set on the server, so every page stays shut.</p></details>');
      // The Stax icon for the browser tab and the phone's home screen, the same one Workforce uses. Open to anyone: it is only the logo.
      if (get && ['/favicon.ico', '/favicon.png', '/apple-touch-icon.png', '/apple-touch-icon-precomposed.png'].includes(path)) {
        return send(res, 200, await readFile(`${webDir}${path.startsWith('/apple') ? 'apple-touch-icon.png' : 'favicon.png'}`), 'image/png', { 'cache-control': 'public, max-age=86400' });
      }
      // Take photo: open to a phone that came through Workforce's signed link (or to the owner), and to nobody else. It can add a photo and nothing more.
      if (path === '/upload') {
        const ticket = get ? url.searchParams.get('t') : null;
        if (ticket) { const cookie = uploadAccess.fromTicket(ticket); return cookie ? redirect(res, 'upload', { 'set-cookie': cookie }) : page(res, 403, 'Take photo', uploadShut()); }
        const who = uploadAccess.allowed(req) ?? (access.state === 'ready' && access.signedIn(req) ? { who: 'owner' } : null);
        if (!who) return get ? page(res, 403, 'Take photo', uploadShut()) : send(res, 401, { error: 'Open Take photo from Workforce first.' });
        if (get) return page(res, 200, 'Take photo', uploadPage(photos.list(6)));
        if (req.method !== 'POST') return send(res, 405, { error: 'Not allowed.' });
        if (!sameSite(req)) return send(res, 403, { error: 'Not allowed.' });
        if (photos.count(now() - 3600000) >= 80) return send(res, 429, { error: 'Too many photos this hour. Try again later.' });
        const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase(), store = String(req.headers['x-store'] ?? '');
        if (!UPLOAD_TYPES[type]) return send(res, 415, { error: 'That is not a photo or a PDF.' });
        const chunks = []; let size = 0;
        for await (const chunk of req) { size += chunk.length; if (size > MAX_UPLOAD_BYTES) return send(res, 413, { error: 'That file is too large.' }); chunks.push(chunk); }
        try {
          const kept = photos.add({ store, type, data: Buffer.concat(chunks), who: who.who });
          if (!kept.again) audit.record({ store, action: 'received:invoice-photo', mode: settings.mode, actor: who.who, detail: { id: kept.id, bytes: size, type } });
          return send(res, 200, { ok: true, again: kept.again });
        } catch (error) { return send(res, error.status ?? 400, { error: error.status ? error.message : 'Not sent. Try again.' }); }
      }
      if (path === '/login') {
        if (get) return page(res, 200, 'Sign in', loginForm());
        if (req.method === 'POST') {
          if (!sameSite(req)) return page(res, 403, 'Sign in', loginForm('That did not come from this page. Try again.'));
          const address = addressOf(req);
          let cookie = null;
          try { cookie = access.signIn((await form(req)).get('password') ?? '', address); }
          catch (error) { return page(res, error.status ?? 400, 'Sign in', loginForm(error.message)); }
          audit.record({ action: cookie ? 'owner-signed-in' : 'owner-sign-in-refused', mode: settings.mode, actor: 'owner' });
          return cookie ? redirect(res, './', { 'set-cookie': cookie }) : page(res, 401, 'Sign in', loginForm('That password is not right.'));
        }
      }
      if (!access.signedIn(req)) return get && !path.startsWith('/api/') ? redirect(res, `${'../'.repeat(path.split('/').length - 2)}login`) : send(res, 401, { error: 'Sign in first.' });
      if (!(req.method === 'POST' && path === '/logout')) { const again = access.renew(req); if (again) res.setHeader('set-cookie', again); }
      if (req.method === 'POST' && path === '/logout') return sameSite(req) ? redirect(res, 'login', { 'set-cookie': access.signOut() }) : send(res, 403, { error: 'Not allowed.' });

      if (get && path === '/') return send(res, 200, await readFile(`${webDir}dashboard.html`, 'utf8'), 'text/html; charset=utf-8');
      if (get && path === '/api/dashboard') {
        // The hosted service shows what Books has really read. Sample numbers are only for a laptop, or BOOKS_DASHBOARD=sample.
        if (runs?.liveData && env.BOOKS_DASHBOARD !== 'sample') { const live = await runs.liveData(), jobs = runs.status?.() ?? [], job = (name) => { const j = jobs.find((x) => x.name === name); return j ? { state: j.state, detail: j.detail } : null; };
          return send(res, 200, plainSnapshot({ ...buildLiveSnapshot({ ...live, purchasesBp: { prospect: targets.get('prospect').purchasesBp, grove: targets.get('grove').purchasesBp }, approvals: approvals.all(), settings, targets: { labour: targets.get('prospect').wagesBp / 100, food: targets.get('prospect').purchasesBp / 100 } }), reads: { bank: job('Sales money in the bank'), worked: Object.fromEntries(STORES.map((k) => [k, live.payroll?.stores?.[k]?.workedNote ?? live.payroll?.stores?.[k]?.error ?? null])) },
            // The tax checks from the BAS read Books already holds (no Xero call is made for this): the GST credit to bring in before the period ends.
            taxChecks: Object.fromEntries(STORES.map((k) => { const p = basReads.get(k).read?.prompts ?? null; return [k, p ? { asAt: p.asAt, periodEnd: p.periodEnd, daysLeft: p.daysLeft, payBeforeGstCents: p.payBefore?.gstCents ?? null, payBeforeBills: p.payBefore?.bills ?? null, payBeforeOwingCents: p.payBefore?.owingCents ?? null, oldBills: p.payBefore?.oldBills ?? null, oldGstCents: p.payBefore?.oldGstCents ?? null, possibleGstCents: p.unclaimed?.possibleGstCents ?? null } : null]; })),
            // Books beside Dext: every bill Books read laid beside the one really in Xero, from 5 Dec 2026 (look-only, see books-against-xero.mjs).
            booksAgainstXero: Object.fromEntries(STORES.map((k) => [k, live.deposits?.[k]?.history?.rule === 2 ? booksAgainstXero({ results: (live.invoiceResults ?? []).map(rejudge), history: live.deposits[k].history, store: k, from: '2026-11-23' }) : null])),
            signedIn: access.state === 'ready' })); }
        const snapshot = buildSnapshot(await loadBooks(), settings);
        return send(res, 200, { ...snapshot, payroll: payrollSnapshot(samplePayroll(snapshot.asOf), { today: snapshot.asOf }), signedIn: access.state === 'ready' });
      }
      if (req.method === 'POST' && path === '/api/decide') {
        // The owner approves a held invoice or sets it aside. Signed-in owner only; nothing is entered or paid by this.
        if (!sameSite(req) || access.state !== 'ready') return send(res, 403, { error: 'Not allowed.' });
        const body = await form(req);
        const decision = body.get('decision') === 'undo' ? null : body.get('decision');
        try {
          const saved = approvals.set(body.get('key') ?? '', decision, new Date(now()).toISOString());
          audit.record({ action: saved ? `invoice-${saved.decision}` : 'invoice-decision-undone', mode: settings.mode, actor: 'owner', detail: { invoice: String(body.get('key')).slice(0, 200) } });
          return send(res, 200, { ok: true, decision: saved?.decision ?? null });
        } catch (error) { return send(res, 400, { error: error.message }); }
      }
      if (req.method === 'POST' && path === '/api/pause') {
        // Without a sign-in (a laptop, sample numbers) the switch only works in test mode.
        if (!sameSite(req) || (access.state !== 'ready' && settings.mode !== 'test')) return send(res, 403, { error: 'Not allowed.' });
        settings.paused = !settings.paused;
        // If the switch cannot be kept, it still holds until the next restart, and the owner is told.
        try { keepPause(); } catch { audit.record({ action: 'failed:keep-pause', mode: settings.mode, actor: 'owner' }); }
        audit.record({ action: settings.paused ? 'paused' : 'resumed', mode: settings.mode, actor: 'owner' });
        return send(res, 200, { paused: settings.paused });
      }

      if (path === '/payees' || path === '/payees/remove' || path === '/payees/from-xero') {
        if (!payees) return page(res, 503, 'Payees', `${nav('payees')}<h1>Payees</h1><p class="sub">The payee list needs the owner sign-in and key to be set up on the server.</p>`);
        if (get && path === '/payees') return page(res, 200, 'Payees', payeesPage(payees.list(), url.searchParams.get('note') ?? '', url.searchParams.get('ok') === '1'));
        if (req.method === 'POST') {
          if (!sameSite(req)) return send(res, 403, { error: 'Not allowed.' });
          const body = await form(req);
          const done = (note, ok = false) => redirect(res, `${path === '/payees' ? '' : '../'}payees?note=${encodeURIComponent(String(note).slice(0, 1500))}${ok ? '&ok=1' : ''}`);
          let ok = false;
          try { ok = access.confirm(body.get('password') ?? '', addressOf(req)); } catch (error) { return done(error.message); }
          if (!ok) { audit.record({ action: 'payee-change-refused', mode: settings.mode, actor: 'owner' }); return done('That password is not right. Nothing was changed.'); }
          try {
            if (path === '/payees/from-xero') {
              // Look-only reads of both stores' Xero contacts and the Workforce supplier list. Only Workforce suppliers are added.
              if (!xero || !env.BOOKS_WORKFORCE_URL || !env.BOOKS_WORKFORCE_FEED_TOKEN) return done('Xero and the Workforce supplier link both need to be set up first.');
              const read = [];
              for (const store of STORES) {
                let link; try { link = xero.linkFor(store); } catch { continue; }
                read.push({ store, contacts: await createXero({ ...link, settings, audit, readOnly: true, fetcher }).contacts() });
              }
              if (!read.length) return done('No Xero organisation is connected.');
              const { suppliers } = feedToBooks(await fetchWorkforceFeed({ baseUrl: env.BOOKS_WORKFORCE_URL, token: env.BOOKS_WORKFORCE_FEED_TOKEN, fetcher }));
              const plan = planPayeesFromXero({ xero: read, suppliers, existing: payees.list() });
              const at = new Date(now()).toISOString(), added = [];
              for (const entry of plan.add) {
                try { const saved = payees.confirm(entry, at); added.push(saved.name); audit.record({ action: 'payee-added', mode: settings.mode, actor: 'owner', detail: { supplier: saved.name, now: saved.now, from: 'xero' } }); }
                catch (error) { plan.skipped.push({ name: entry.name, why: String(error.message).replace(/\.$/, '').toLowerCase() }); }
              }
              const again = added.length ? runs?.payeesChanged?.() ?? 0 : 0;
              const left = plan.skipped.slice(0, 12).map((x) => `${x.name} (${x.why})`).join('; ');
              return done(`${added.length} supplier${added.length === 1 ? '' : 's'} added from Xero${added.length ? `: ${added.slice(0, 20).join(', ')}` : ''}. ${plan.same.length} already on the list. ${again ? `${again} held invoice${again === 1 ? '' : 's'} will be read again. ` : ''}${plan.skipped.length ? `Not added: ${left}${plan.skipped.length > 12 ? ` and ${plan.skipped.length - 12} more` : ''}.` : ''}`.trim(), added.length > 0);
            }
            if (path === '/payees/remove') {
              const gone = payees.remove(body.get('supplierId') ?? '');
              if (gone) audit.record({ action: 'payee-removed', mode: settings.mode, actor: 'owner', detail: { supplier: gone.name, was: gone.was } });
              return done(gone ? `${gone.name} was removed. Books will not pay them.` : 'That supplier was not on the list.', Boolean(gone));
            }
            const saved = payees.confirm({ supplierId: body.get('supplierId'), name: body.get('name'), bsb: body.get('bsb'), accountNumber: body.get('accountNumber'), accountName: body.get('accountName') }, new Date(now()).toISOString());
            audit.record({ action: saved.added ? 'payee-added' : saved.changed ? 'payee-bank-changed' : 'payee-confirmed', mode: settings.mode, actor: 'owner', detail: { supplier: saved.name, was: saved.was, now: saved.now } });
            runs?.payeesChanged?.();
            return done(`${saved.name} is confirmed, paying to ${saved.now}.`, true);
          } catch (error) { return done(error.message); }
        }
      }
      if (get && path === '/payments') {
        // The unpaid bills in each store's Xero file against the confirmed payee list. Look-only reads, kept for ten minutes.
        if (!payees || !xero) return page(res, 503, 'Payments', `${nav('payments')}<h1>Payments</h1><p class="sub">Payments need the owner sign-in, the payee list and Xero to be set up first.</p>`);
        const today = adelaideDay(now()), payUpTo = new Date(Date.parse(`${today}T00:00:00Z`) + 7 * 86400000).toISOString().slice(0, 10);
        const from = new Date(Date.parse(`${today}T00:00:00Z`) - 365 * 86400000).toISOString().slice(0, 10);
        const names = Object.fromEntries(payees.list().map((p) => [p.supplierId, p.name]));
        const plans = [], links = linksNow();
        let reading = false;
        await waitBriefly(STORES.map((store) => links[store] && paymentReads.start(store, links[store], today, url.searchParams.get('fresh') === '1')));
        for (const store of STORES) {
          if (!links[store]) { plans.push({ store, error: 'Xero is not connected for this store.' }); continue; }
          const { read, pending, error } = paymentReads.get(store);
          if (pending) reading = true;
          if (!read || !read.contacts) { plans.push({ store, error: pending ? READING : `Xero could not be read: ${error ?? 'no answer'}` }); continue; }
          try {
            const cap = Number.parseInt(env.BOOKS_PER_BILL_CAP_CENTS ?? '', 10);
            plans.push({ store, readAt: read.at, flow: read.flow, flowError: read.flowError, plan: forScreen(planPaymentsFromXero({ bills: read.bills, contacts: read.contacts, payees: payees.forChecks(), names, today, payUpTo, perBillCents: Number.isInteger(cap) && cap > 0 ? cap : 150000 })) });
          } catch (error) { plans.push({ store, error: String(error?.message ?? error) }); }
        }
        return page(res, 200, 'Payments', paymentsPage(plans, { today, payUpTo }), reading ? again('payments') : undefined);
      }
      if (get && path === '/cash') {
        // Cash facts per store from the nightly closes and Xero's recorded bankings. Nothing is read here: it uses what the runs have kept.
        const live = (await runs?.liveData?.()) ?? null;
        if (!live) return page(res, 503, 'Cash', `${nav('cash')}<h1>Cash check</h1><p class="sub">The nightly till closes have not been read yet.</p>`);
        const today = live.today ?? adelaideDay(now());
        return page(res, 200, 'Cash', cashPage(STORES.map((store) => ({ store, readAt: live.deposits?.[store]?.at ?? null, ...cashCheck({ feeds: live.closes?.[store] ?? [], deposits: live.deposits?.[store]?.deposits ?? null, depositsFrom: live.deposits?.[store]?.from ?? null, today, people: live.tillCounts?.[store] ?? null }) }))));
      }
      if (get && path === '/due') {
        // What each store is known to owe and when. Uses the same look-only reads as Payments and BAS; one that fails is named, not guessed.
        if (!xero) return page(res, 503, 'Due', `${nav('due')}<h1>Money going out</h1><p class="sub">This needs Xero to be connected first.</p>`);
        const today = adelaideDay(now()), fresh = url.searchParams.get('fresh') === '1', out = [];
        const pay = payrollSnapshot((await runs?.liveData?.())?.payroll ?? null, { today });
        const links = linksNow();
        let reading = false;
        await waitBriefly(STORES.flatMap((store) => (links[store] ? [paymentReads.start(store, links[store], today, fresh, { partOk: true }), basReads.start(store, links[store], today, fresh)] : [])));
        for (const store of STORES) {
          if (!links[store]) { out.push({ store, error: 'Xero is not connected for this store.' }); continue; }
          const p = paymentReads.get(store), b = basReads.get(store);
          if (p.pending || b.pending) reading = true;
          if ((!p.read && p.pending) || (!b.read && b.pending)) { out.push({ store, error: READING }); continue; }
          const faults = [...new Set([p.read ? null : p.error, b.read ? null : b.error].filter(Boolean))];
          out.push({ store, faults, ...moneyOut({ today, bills: p.read?.bills ?? null, payroll: pay.stores[store] ?? null, bas: b.read?.periods.length ? b.read.periods : null }) });
        }
        return page(res, 200, 'Money out', duePage(out, today), reading ? again('due') : undefined);
      }
      if (get && path === '/bas') {
        // The activity statement working for each store, on the GST basis Xero itself holds. Look-only reads, kept for thirty minutes.
        if (!xero) return page(res, 503, 'BAS', `${nav('bas')}<h1>BAS and IAS</h1><p class="sub">This needs Xero to be connected first.</p>`);
        const today = adelaideDay(now()), out = [];
        const links = linksNow();
        let reading = false;
        await waitBriefly(STORES.map((store) => links[store] && basReads.start(store, links[store], today, url.searchParams.get('fresh') === '1')));
        for (const store of STORES) {
          if (!links[store]) { out.push({ store, error: 'Xero is not connected for this store.' }); continue; }
          const { read, pending, error } = basReads.get(store);
          if (pending) reading = true;
          out.push(read ? { store, ...read } : { store, error: pending ? READING : `Xero could not be read: ${error ?? 'no answer'}` });
        }
        const pay = payrollSnapshot((await runs?.liveData?.())?.payroll ?? null, { today });
        for (const o of out) if (o.balances) o.checks = balanceChecks({ ...o.balances, bas: o.periods?.length ? { basis: o.setup.basis, periods: o.periods } : null, payroll: pay.stores[o.store] ?? null, today });
        const withBalances = Object.fromEntries(out.filter((o) => o.balances).map((o) => [o.store, o.balances]));
        return page(res, 200, 'BAS', basPage(out, today, Object.keys(withBalances).length === 2 ? loanMirror(withBalances) : null), reading ? again('bas') : undefined);
      }
      if (get && path === '/bank') { const d = (await runs?.liveData?.())?.deposits ?? {}; return page(res, 200, 'Bank lines', bankPage(STORES.map((store) => ({ store, readAt: d[store]?.at ?? null, why: runs?.status?.().find((j) => j.name === 'Sales money in the bank')?.detail ?? null, ...(d[store]?.allocation ?? { payees: null }) })))); }
      if (get && path === '/prices') return page(res, 200, 'Prices', pricesPage(invoicedPrices(runs?.invoiceResults?.(2000) ?? [])));
      if (get && path === '/invoices') return page(res, 200, 'Invoices read', invoicesPage((runs?.invoiceResults?.(100) ?? []).map(rejudge), runs?.status?.()[0] ?? null, (await runs?.billsEntered?.()) ?? [], Object.fromEntries(Object.entries((await runs?.liveData?.())?.deposits ?? {}).map(([k, v]) => [k, v?.history ?? null]))));
      if (path === '/targets') {
        const feedOn = feedAccess(env.BOOKS_TARGETS_FEED_TOKEN || env.BOOKS_WORKFORCE_FEED_TOKEN, '') !== 'off';
        if (get) return page(res, 200, 'Targets', targetsPage({ stores: await targetsNow(), nav: nav('targets'), note: url.searchParams.get('note') ?? '', ok: url.searchParams.get('ok') === '1', feedOn }));
        if (req.method === 'POST') {
          if (!sameSite(req) || (hosted && access.state !== 'ready')) return send(res, 403, { error: 'Not allowed.' });
          const body = await form(req), store = body.get('store');
          try {
            const saved = targets.set(store, { wages: body.get('wages'), purchases: body.get('purchases') }, new Date(now()).toISOString());
            audit.record({ store, action: 'targets-set', mode: settings.mode, actor: 'owner', detail: { wagesBp: saved.wagesBp, purchasesBp: saved.purchasesBp } });
            return redirect(res, `targets?ok=1&note=${encodeURIComponent(`${STORE_NAME[store]}: wages ${saved.wagesBp / 100}%, food, drinks and packaging ${saved.purchasesBp / 100}%. Workforce picks this up within the hour.`)}`);
          } catch (error) { return redirect(res, `targets?note=${encodeURIComponent(error.message)}`); }
        }
      }
      if (get && path === '/costs') return page(res, 200, 'Costs', costsPage({ saved: costsSaved, view: url.searchParams.get('view') ?? 'both', month: url.searchParams.get('month'), reading: costsReading, canRead: connectedStores().length > 0, nav: nav('costs') }));
      if (req.method === 'POST' && path === '/costs/read') {
        if (!sameSite(req)) return send(res, 403, { error: 'Not allowed.' });
        // One read at a time for each store; the page shows it under way.
        for (const store of connectedStores()) if (costsReading[store] !== 'reading') readCosts(store);
        return redirect(res, '../costs');
      }
      if (get && path === '/connections') return page(res, 200, 'Set-up', connectionsPage(url.searchParams.get('note') ?? '', url.searchParams.get('ok') === '1'));
      const back = (note, ok = false) => redirect(res, `../connections?note=${encodeURIComponent(note)}${ok ? '&ok=1' : ''}`);

      if (get && path === '/xero/connect') {
        if (!xero) return back('Xero is not set up on the server yet.');
        const store = url.searchParams.get('store');
        if (!STORES.includes(store)) return back('Choose Prospect or Golden Grove.');
        audit.record({ store, action: 'xero-connect-started', mode: settings.mode, actor: 'owner' });
        return redirect(res, xero.start(store).url);
      }
      if (get && path === '/xero/callback') {
        if (!xero) return back('Xero is not set up on the server yet.');
        if (url.searchParams.get('error')) return back(`Xero did not connect: ${url.searchParams.get('error')}.`);
        try {
          const done = await xero.finish({ state: url.searchParams.get('state'), code: url.searchParams.get('code') });
          audit.record({ store: done.store, action: 'xero-connected', mode: settings.mode, actor: 'owner', detail: { organisation: done.organisation.name, demo: done.organisation.isDemo } });
          return back(`${STORE_NAME[done.store]} is connected to "${done.organisation.name}"${done.organisation.isDemo ? ' (demo company)' : ''}.`, true);
        } catch (error) { return back(error.message); }
      }

      if (get && path === '/mail/connect') {
        const box = mail?.[url.searchParams.get('store')];
        if (!box) return back(mail ? 'Choose Prospect or Golden Grove.' : 'The accounts mailboxes are not set up on the server yet.');
        const start = box.signInUrl();
        for (const [state, p] of pendingMail) if (p.expires < now()) pendingMail.delete(state);
        pendingMail.set(start.state, { store: box.store, verifier: start.verifier, expires: now() + 600_000 });
        audit.record({ store: box.store, action: 'mailbox-connect-started', mode: settings.mode, actor: 'owner' });
        return redirect(res, start.url);
      }
      if (get && path === '/mail/callback') {
        if (url.searchParams.get('error')) return back('Microsoft did not connect the mailbox.');
        const pending = pendingMail.get(url.searchParams.get('state') ?? '');
        pendingMail.delete(url.searchParams.get('state') ?? '');
        if (!pending || pending.expires < now() || !mail?.[pending.store]) return back('This connection attempt ran out or was already used. Start again.');
        try {
          const done = await mail[pending.store].completeSignIn({ code: url.searchParams.get('code'), verifier: pending.verifier });
          audit.record({ store: pending.store, action: 'mailbox-connected', mode: settings.mode, actor: 'owner', detail: { account: done.account } });
          return back(`${STORE_NAME[pending.store]} mailbox is connected (${done.account}).`, true);
        } catch (error) { return back(error.message); }
      }
      // A person who mistypes a page gets a page with a way back, not a line of code.
      if (req.method === 'GET' && !url.pathname.includes('/api/') && String(req.headers.accept ?? '').includes('text/html')) return page(res, 404, 'Not found', `<h1>That page is not here</h1><p class="sub">Books has no page at this address.</p><p><a class="btn" href="./">Go to the Overview</a></p>`);
      return send(res, 404, { error: 'Not found' });
    } catch (error) {
      return send(res, error.status ?? 500, { error: 'Books could not work this out', detail: String(error?.message ?? error) });
    }
  });
  if (stopRuns) server.on('close', stopRuns);
  return server;
}

const nav = (here) => `<nav class="menu" aria-label="Books pages"><b class="brand">Stax Books</b><a href="./" ${here === 'home' ? 'aria-current="page"' : ''}>Overview</a><a href="cash" ${here === 'cash' ? 'aria-current="page"' : ''}>Cash</a><a href="due" ${here === 'due' ? 'aria-current="page"' : ''}>Money out</a><a href="payments" ${here === 'payments' ? 'aria-current="page"' : ''}>Payments</a><a href="bank" ${here === 'bank' ? 'aria-current="page"' : ''}>Bank lines</a><a href="bas" ${here === 'bas' ? 'aria-current="page"' : ''}>BAS</a><a href="costs" ${here === 'costs' ? 'aria-current="page"' : ''}>Costs</a><a href="targets" ${here === 'targets' ? 'aria-current="page"' : ''}>Targets</a><a href="invoices" ${here === 'invoices' ? 'aria-current="page"' : ''}>Invoices</a><a href="prices" ${here === 'prices' ? 'aria-current="page"' : ''}>Prices</a><a href="payees" ${here === 'payees' ? 'aria-current="page"' : ''}>Payees</a><a href="connections" ${here === 'connections' ? 'aria-current="page"' : ''}>Set-up</a><span class="spacer"></span><form method="post" action="logout"><button type="submit">Sign out</button></form></nav>`;
const KIND_WORD = { invoice: 'Invoice', 'credit-note': 'Credit note', unreadable: 'Could not be read', 'not-an-invoice': 'Not an invoice', 'bank-notice': 'Bank details notice', ignored: 'No invoice attached', statement: 'Statement' };
const ACTION_WORD = { 'enter-bill': 'Enter the bill', 'enter-service-bill': 'Enter as a service bill', 'query-supplier': 'Ask the supplier', 'apply-credit': 'Apply the credit', 'reconcile-statement': 'Check the statement', 'ask-owner': 'Needs you', file: 'File, nothing to do' };
const dollars = (cents) => (Number.isInteger(cents) ? `${cents < 0 ? '−' : ''}$${(Math.abs(cents) / 100).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '');
const codeOf = (x) => (typeof x === 'string' ? x : x?.code ?? '');
const lineOf = (x) => (typeof x === 'string' ? x : [x?.code, x?.message].filter(Boolean).join(': '));
/** What the invoice run has read from the store mailboxes. Shows reasons, never bank details. */
const dayWord = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
/** A date for a person to read: "Thu, 3 Dec", with the year when it is not this one. Anything that is not a plain date is left as it is. */
const niceDay = (d, thisYear = new Date().getUTCFullYear()) => (/^\d{4}-\d{2}-\d{2}$/.test(String(d ?? '')) ? `${dayWord(d)}${Number(String(d).slice(0, 4)) === thisYear ? '' : ` ${String(d).slice(0, 4)}`}` : String(d ?? ''));
const niceMonth = (m) => (/^\d{4}-\d{2}$/.test(String(m ?? '')) ? new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-AU', { month: 'short', year: 'numeric', timeZone: 'UTC' }) : String(m ?? ''));
/**
 * Saved reasons and holds carry machine wording: amounts in cents ("1 at 3282 cents is not 3610 cents") and dates as
 * 2026-12-03. This is how they are shown. The saved text is not changed, so the rules that read it still work.
 */
export const plainWords = (text, thisYear) => String(text ?? '')
  .replace(/(\d+(?:\.\d+)?) cents\b/g, (all, n) => { const c = Number(n); return Number.isInteger(c) ? dollars(c) : `$${(c / 100).toFixed(4)}`; })
  .replace(/\b(20\d{2}-\d{2}-\d{2})\b(?!T)/g, (all, d) => niceDay(d, thisYear));
/** The same, for the sentences in a list of holds or activity lines sent to the overview. Ids, keys and amounts are left alone. */
export const plainRows = (rows, fields, thisYear) => (Array.isArray(rows) ? rows.map((r) => { const out = { ...r }; for (const f of fields) if (typeof out[f] === 'string') out[f] = plainWords(out[f], thisYear); return out; }) : rows);
/** The overview feed with its sentences in plain words: Needs you, What it did and the payroll holds. Figures and dates the page formats itself are untouched. */
export const plainSnapshot = (snap, thisYear) => ({
  ...snap,
  holds: plainRows(snap.holds, ['kind', 'detail'], thisYear),
  activity: plainRows(snap.activity, ['what', 'result'], thisYear),
  ...(snap.payroll ? { payroll: { ...snap.payroll, holds: plainRows(snap.payroll.holds, ['kind', 'detail'], thisYear) } } : {}),
});
const signed = (cents) => (cents === 0 ? '$0.00' : `${cents < 0 ? '−' : '+'}${dollars(Math.abs(cents))}`);
// Xero writes "System Generated" for anything a connected app or a repeating bill did without a person.
const byWho = (name) => (/^system generated$/i.test(String(name ?? '').trim()) ? 'automatically' : String(name ?? ''));
const TENDER_NAME = { cash: 'Cash', eftpos: 'Card (Tyro)', loke: 'Loke and app payments', doordash: 'DoorDash', uber: 'Uber Eats', menulog: 'Menulog', online: 'Online' };
// A count in a bubble: red when more than $50 short, amber when more than $50 over, green when within $50 (the same line the Overview uses).
export const countBubble = (cents) => `<span class="pill ${cents < -5000 ? 'bad' : cents > 5000 ? 'warn' : 'good'}">${signed(cents)}</span>`;
const clockTime = (iso) => (iso ? new Date(iso).toLocaleTimeString('en-AU', { timeZone: 'Australia/Adelaide', hour: 'numeric', minute: '2-digit' }).replace(' ', '') : '');
/** The last nights, one line each: who closed, the till's cash, the count in Lightspeed and the second count typed into Stax. */
// "Not counted" only from the first night anyone typed a Stax count: the nights before the count began are left blank.
const nightsTable = (nights, since) => `<div class="scroll"><table class="grid cash nights"><tr><th>Night</th><th>Till cash</th><th>Lightspeed count</th><th>Stax count</th><th>Closed by</th></tr>${nights.map((n) => `<tr><td>${esc(dayWord(n.date))}</td><td>${n.closed ? dollars(n.tillCents) : ''}</td><td>${!n.closed ? '<span class="pill bad">Not closed</span>' : n.differenceCents == null ? `<span style="opacity:.6">${esc(n.note || 'not compared')}</span>` : countBubble(n.differenceCents)}</td><td>${!n.staxCount ? (since && n.date >= since ? '<span class="pill bad">Not counted</span>' : '') : n.staxCount.differenceCents == null ? dollars(n.staxCount.takingsCents ?? 0) : countBubble(n.staxCount.differenceCents)}</td><td style="white-space:nowrap">${n.staxCount ? `${esc(n.staxCount.name)} <span class="kind">counted ${esc(clockTime(n.staxCount.at))}</span>` : n.closedBy ? `${esc(n.closedBy)} <span class="kind">out ${esc(clockTime(n.closedAt))}</span>` : ''}</td></tr>`).join('')}</table></div>`;
/** Cash facts: dates, amounts and who closed. No conclusion is drawn. */
const cashPage = (stores) => `${nav('cash')}<h1>Cash check</h1>
  <details class="about"><summary>About this page</summary><p class="sub">Facts from the nightly till closes in Lightspeed and the bankings recorded in Xero. A minus is cash short of what the till expected, a plus is over. The float entered at close is taken off the count first. Closed by is the person who typed that night's till count into Stax; before the Stax count started it is the last front of house person to clock out (after 8 pm), or the last person out. The Stax count is all the cash in the till less the $550 float, against the till's cash sales, and is typed without seeing the till's figure. This page shows facts only.</p></details>
  <div class="pair">${stores.map(({ store, nights, summary: m, banking: b, tenders, readAt, float: f, people }) => `<div class="card pcard"><div class="phead"><b>${esc(STORE_NAME[store])}</b>${m.notClosed ? `<span class="pill bad">${m.notClosed} night${m.notClosed === 1 ? '' : 's'} not closed</span>` : m.nights ? '<span class="pill good">Every night closed</span>' : ''}</div>
    ${!m.nights ? '<div class="row"><div class="main"><span>No closed nights have been read for this store yet.</span></div></div>' : `<div class="halves">
      <div class="half"><div class="label">Count against the till</div><div class="amt"><b>${signed(m.netCents)}</b><span class="mv ${Math.abs(m.netCents) <= 5000 ? 'up' : 'dn'}">${Math.abs(m.netCents) <= 5000 ? 'on track' : m.netCents < 0 ? '▼ short' : '▲ over'}</span></div>
        <div class="bar"><i class="${m.shortNights + m.overNights ? '' : 'up'}" style="width:${m.compared ? Math.max(2, Math.round(((m.compared - m.shortNights - m.overNights) / m.compared) * 100)) : 2}%"></i></div><div class="cap"><b>${m.compared - m.shortNights - m.overNights}</b> of ${m.compared} nights matched · ${m.shortNights} short ${signed(m.shortCents)} · ${m.overNights} over ${signed(m.overCents)}${m.notCompared ? ` · ${m.notCompared} not counted` : ''}</div></div>
      ${!b ? '' : `<div class="half"><div class="label">Cash not in Xero yet</div><div class="amt"><b>${dollars(b.onHandCents)}</b>${b.lastBanked ? `<span class="mv">last banking in Xero ${esc(dayWord(b.lastBanked))}</span>` : ''}</div>
        ${b.tillCashCents > 0 ? `<div class="bar"><i class="${b.bankedCents >= b.tillCashCents ? 'up' : ''}" style="width:${Math.min(100, Math.max(2, Math.round((b.bankedCents / b.tillCashCents) * 100)))}%"></i></div><div class="cap"><b>${Math.round((b.bankedCents / b.tillCashCents) * 100)}%</b> of ${dollars(b.tillCashCents)} till cash matched in Xero, ${b.bankings.length} banking${b.bankings.length === 1 ? '' : 's'}${b.xeroTo && b.xeroTo !== b.lastBanked ? ` · card money in Xero to ${esc(dayWord(b.xeroTo))}` : ''}${m.from ? ` · ${esc(dayWord(m.from))} to ${esc(dayWord(m.to))}` : ''}</div>` : ''}</div>`}</div>
    ${!f ? '' : `<div class="row" style="flex-wrap:nowrap"><div class="main"><b>Float left in the count</b><span style="white-space:normal">${[`${f.nights} night${f.nights === 1 ? '' : 's'} with no float entered`, `${f.withinNights} within $20`, `range ${signed(f.lowCents)} to ${signed(f.highCents)}`, f.steady ? '' : 'too uneven to compare'].filter(Boolean).join(' · ')}</span></div><b style="white-space:nowrap">${dollars(f.usualCents)}</b></div>
    ${f.steady ? `<div class="row" style="flex-wrap:nowrap"><div class="main"><b>Nights off that float by over $20</b><span style="white-space:normal">${f.offNights.length} night${f.offNights.length === 1 ? '' : 's'} · under ${signed(f.offShortCents)} · over ${signed(f.offOverCents)}</span></div><b style="white-space:nowrap">${signed(f.offShortCents + f.offOverCents)}</b></div>` : ''}
    ${f.offNights.length ? `<details><summary style="cursor:pointer;min-height:44px;display:flex;align-items:center">Those nights</summary>${f.offNights.map((x) => `<div class="row" style="flex-wrap:nowrap"><div class="main"><b style="font-weight:500">${esc(dayWord(x.date))}</b><span>Count over till ${signed(x.gapCents)}</span></div><b style="white-space:nowrap;font-weight:500">${signed(x.offCents)}</b></div>`).join('')}</details>` : ''}`}
    ${people ? nightsTable(nights.slice(0, 7), nights.filter((n) => n.staxCount).at(-1)?.date ?? null) : ''}
    ${!b ? '<div class="row"><div class="main"><span>Cash bankings not read from Xero yet.</span></div></div>' : `
    <div class="scroll"><table class="grid cash"><tr><th>Week</th><th>Till cash</th><th>Count</th><th>Banked</th><th>Not in Xero yet</th></tr>${b.weeks.map((w) => `<tr><td>${esc(dayWord(w.weekStart))} to ${esc(dayWord(w.weekEnd))}${w.notClosed ? ` <span class="pill bad">${w.notClosed} not closed</span>` : ''}</td><td>${dollars(w.tillCents)}</td><td>${w.nights === w.notCompared ? '' : countBubble(w.countCents)}</td><td>${w.bankings ? dollars(w.bankedCents) : !b.lastBanked || w.weekStart > b.lastBanked ? '<span style="white-space:nowrap;opacity:.6">not matched in Xero yet</span>' : ''}</td><td>${dollars(w.onHandCents)}</td></tr>`).join('')}</table></div>
    <details style="margin-top:8px"><summary style="cursor:pointer;min-height:44px;display:flex;align-items:center">Each way of paying, Xero less till</summary>${tenders.map((t) => `<div class="row" style="flex-wrap:nowrap"><div class="main"><b style="font-weight:500">${esc(TENDER_NAME[t.tender] ?? t.tender)}</b><span style="white-space:normal">Till ${dollars(t.tillCents)} · Xero ${dollars(t.xeroCents)} in ${t.deposits} deposit${t.deposits === 1 ? '' : 's'}</span></div><b style="white-space:nowrap;font-weight:500">${signed(-t.gapCents)}</b></div>`).join('')}</details>
    <details><summary style="cursor:pointer;min-height:44px;display:flex;align-items:center">Cash bankings in Xero</summary>${b.bankings.map((x) => `<div class="row" style="flex-wrap:nowrap"><div class="main"><span>${esc(dayWord(x.date))}</span></div><b style="white-space:nowrap;font-weight:500">${dollars(x.amountCents)}</b></div>`).join('') || '<div class="row"><div class="main"><span>None recorded since the first night.</span></div></div>'}</details>`}
    <details><summary style="cursor:pointer;min-height:44px;display:flex;align-items:center">Night by night</summary>${nights.map((n) => `<div class="row" style="flex-wrap:nowrap"><div class="main"><b style="font-weight:500">${esc(dayWord(n.date))}</b><span style="white-space:normal">${!n.closed ? 'Not closed in Lightspeed.' : `Till ${dollars(n.tillCents)}${n.countedCents == null ? '' : ` · counted ${dollars(n.countedCents)}`}${n.note ? ` · ${esc(n.note)}` : ''}${n.runningCents == null ? '' : ` · running ${signed(n.runningCents)}`}`}${n.staxCount ? ` · counted by ${esc(n.staxCount.name)}` : n.closedBy ? ` · closed by ${esc(n.closedBy)}` : ''}</span></div>${n.differenceCents == null ? (n.closed ? '' : '<span class="pill bad">Not closed</span>') : countBubble(n.differenceCents)}</div>`).join('')}</details>`}
    ${readAt ? `<div class="row"><div class="main"><span>Xero read ${esc(new Date(readAt).toLocaleString('en-AU', { timeZone: 'Australia/Adelaide', weekday: 'short', hour: 'numeric', minute: '2-digit' }))}</span></div></div>` : ''}</div>`).join('')}</div>`;
/** Known money going out, by date. Real figures only: no sales forecast, so this is not a bank balance. */
// Several pay days of unpaid super are one thing to do, so they are one line with the pay days named under it.
const oneSuperLine = (items) => { const late = items.filter((i) => i.overdue && /^Super for the pay day of /.test(i.what ?? '')); if (late.length < 2) return items;
  const days = [...new Set(late.map((i) => String(i.what).replace(/^Super for the pay day of /, '')))];
  const one = { ...late[0], what: `Super for ${days.length} pay days`, detail: `Pay days ${days.join(', ')}. Each was due in the funds nine days later and Books has not seen it paid in Xero.`, cents: late.reduce((t, i) => t + i.cents, 0), firm: late.every((i) => i.firm) };
  const out = []; let placed = false; for (const i of items) { if (!late.includes(i)) out.push(i); else if (!placed) { out.push(one); placed = true; } } return out; };
const duePage = (stores, today) => `${nav('due')}<h1>Money going out</h1>
  <details class="about"><summary>About this page</summary><p class="sub">What each store is known to owe and when: approved bills in Xero, the next pay run, super, and the activity statement. Real figures only. There is no sales forecast and Books does not read the bank balance, so this is not a cash position. A figure marked "about" is real but still moving: a draft pay run, or a tax period that has not finished. Bills only show once they are approved in Xero.</p></details>
  <div class="pair">${stores.map(({ store, error, items = [], weeks = [], totalCents, overdueCents, missing = [], faults = [] }) => `<div class="card pcard"><div class="phead"><b>${esc(STORE_NAME[store])}</b>${error ? '' : overdueCents ? `<span class="pill bad">${dollars(overdueCents)} overdue</span>` : '<span class="pill good">Nothing overdue</span>'}</div>
    ${error ? `<div class="row"><div class="main"><span>${esc(error)}</span></div></div>` : `<div class="halves">
      <div class="half"><div class="label">Known to pay</div><div class="amt"><b>${dollars(totalCents)}</b><span class="mv ${overdueCents ? 'dn' : 'up'}">${overdueCents ? `${Math.round((overdueCents * 100) / Math.max(1, totalCents))}% overdue` : 'on track'}</span></div>${totalCents > 0 ? `<div class="bar"><i class="${overdueCents ? 'dn' : 'up'}" style="width:${overdueCents ? Math.min(100, Math.max(2, Math.round((overdueCents * 100) / totalCents))) : 100}%"></i></div><div class="cap"><b>${dollars(overdueCents ?? 0)}</b> of it is overdue</div>` : ''}</div>
      ${weeks.length ? `<div class="half"><div class="label">This week</div><div class="amt"><b>${weeks[0].cents ? dollars(weeks[0].cents) : '$0.00'}</b><span class="mv">week of ${esc(dayWord(weeks[0].week))}</span></div>${totalCents > 0 ? `<div class="bar"><i style="width:${Math.min(100, Math.max(2, Math.round(((weeks[0].cents ?? 0) * 100) / totalCents)))}%"></i></div><div class="cap"><b>${Math.round(((weeks[0].cents ?? 0) * 100) / totalCents)}%</b> of what is known</div>` : ''}</div>` : ''}</div>
    ${missing.length ? `<div class="row"><div class="main"><span class="pill bad">Not complete</span><span style="white-space:normal;display:block">Not included because Books could not read ${esc(missing.join(', '))}. ${esc(faults.join(' '))}</span></div></div>` : ''}
    ${oneSuperLine(items).map((i) => `<div class="row" style="flex-wrap:nowrap;align-items:flex-start"><div class="main"><b style="font-weight:500;white-space:normal">${i.date === today && (i.overdue || i.kind === 'bills') ? 'Now' : esc(dayWord(i.date))} · ${esc(plainWords(i.what))}${i.overdue ? ' <span class="pill bad">Overdue</span>' : ''}</b><span style="white-space:normal">${esc(plainWords(i.detail))}</span></div><b style="white-space:nowrap;font-weight:500">${i.firm ? '' : 'about '}${dollars(i.cents)}</b></div>`).join('') || '<div class="row"><div class="main"><span>Nothing known to pay.</span></div></div>'}
    <details style="margin-top:8px"><summary style="cursor:pointer;min-height:44px;display:flex;align-items:center">Week by week, next ${weeks.length} weeks</summary>${weeks.map((w) => `<div class="row" style="flex-wrap:nowrap"><div class="main"><span>Week of ${esc(dayWord(w.week))}</span></div><b style="white-space:nowrap;font-weight:500">${w.cents ? dollars(w.cents) : 'Nothing known yet'}</b></div>`).join('')}</details>`}</div>`).join('')}</div>
  <p class="sub"><a href="due?fresh=1">Read again</a></p>`;
const wholeDollars = (n) => `${n < 0 ? '−' : ''}$${Math.abs(n).toLocaleString('en-AU')}`;
const BAS_LABELS = [['G1', 'Total sales, GST included'], ['G3', 'GST-free sales'], ['G10', 'Capital purchases'], ['G11', 'Other purchases'], ['1A', 'GST on sales'], ['1B', 'GST on purchases'], ['W1', 'Wages paid'], ['W2', 'Tax withheld from wages']];
/** The activity statement working per store. Books' own working from Xero's records: a check, not a lodgement. */
const CHECK_PILL = { ok: '<span class="pill">Agrees</span>', look: '<span class="pill bad">Needs a look</span>', unknown: '<span class="pill">Not proven</span>' };
/** Three tax checks on the BAS card: bills worth paying before the period ends, GST to check, and the income tax instalment. Prompts only. */
const taxRows = (rows, line) => (rows.length <= 5 ? rows.map(line).join('') : `${rows.slice(0, 5).map(line).join('')}<details><summary style="cursor:pointer;min-height:44px;display:flex;align-items:center">${rows.length - 5} more</summary>${rows.slice(5).map(line).join('')}</details>`);
const taxRow = (name, sub, amount) => `<div class="row" style="flex-wrap:nowrap"><div class="main"><b style="font-weight:500">${esc(name)}</b><span style="white-space:normal">${sub}</span></div><b style="white-space:nowrap;font-weight:500">${amount}</b></div>`;
const taxCards = (tp, error) => {
  if (!tp) return error ? `<h2 style="font-size:1rem;margin:14px 0 2px">Tax checks</h2><div class="row"><div class="main"><span style="white-space:normal">Could not work these out: ${esc(error)}</span></div></div>` : '';
  const pb = tp.payBefore, un = tp.unclaimed, it = tp.instalment, bills = (n) => `${n} bill${n === 1 ? '' : 's'}`, lines = (n) => `${n} line${n === 1 ? '' : 's'}`;
  return `${pb && pb.bills ? `<h2 style="font-size:1rem;margin:14px 0 2px">Pay before ${esc(dayWord(pb.by).replace(/^\w+, /, ''))}</h2>
      <div class="halves"><div class="half"><div class="label">GST credit this brings into this BAS</div><div class="amt"><b>${dollars(pb.gstCents)}</b><span class="mv">${tp.daysLeft} day${tp.daysLeft === 1 ? '' : 's'} left</span></div><div class="cap">${bills(pb.bills)} · <b>${dollars(pb.owingCents)}</b> to pay${pb.oldBills > 0 ? ` · ${pb.oldBills} older bill${pb.oldBills === 1 ? '' : 's'} (${dollars(pb.oldGstCents ?? 0)} credit) look paid already: match them in Xero` : ''}</div></div></div>
      ${taxRows(pb.suppliers, (r) => taxRow(r.who, `${bills(r.bills)} · ${dollars(r.owingCents)} to pay${r.oldest ? ` · oldest ${esc(niceDay(r.oldest))}` : ''}${r.oldBills > 0 ? ` <span class="pill">${r.bills > 1 ? `${r.oldBills} of ${r.bills} ` : ''}likely paid, match in Xero</span>` : ''}`, dollars(r.gstCents)))}` : ''}
      ${un && un.lines ? `<h2 style="font-size:1rem;margin:14px 0 2px">GST to check</h2>
      <div class="halves"><div class="half"><div class="label">Possible credit</div><div class="amt"><b>${dollars(un.possibleGstCents)}</b><span class="mv">check each against its tax invoice</span></div><div class="cap">${lines(un.lines)} entered with no GST · <b>${dollars(un.cents)}</b></div></div></div>
      ${taxRows(un.suppliers, (r) => taxRow(r.who, `${lines(r.lines)} · ${dollars(r.cents)} · ${esc(r.why)}`, dollars(r.possibleGstCents)))}
      <div class="row"><div class="main"><span style="white-space:normal">Credits on bills paid ${esc(niceDay(un.expiring.paidFrom, 0).replace(/^\w+, /, ''))} to ${esc(niceDay(un.expiring.paidTo, 0).replace(/^\w+, /, ''))} can no longer be claimed after this BAS.</span></div></div>` : ''}
      ${it ? `<h2 style="font-size:1rem;margin:14px 0 2px">Income tax instalment</h2>
      <div class="halves"><div class="half"><div class="label">Tax on profit so far</div><div class="amt"><b>${dollars(it.taxSoFarCents)}</b></div><div class="cap">25% of <b>${dollars(it.profitCents)}</b> · ${esc(dayWord(it.from).replace(/^\w+, /, ''))} to today${it.proven ? '' : ' · Xero\'s profit lines did not add up'}</div></div>
        ${it.paceQuarterCents === null ? '' : `<div class="half"><div class="label">At this pace</div><div class="amt"><b>${dollars(it.paceQuarterCents)}</b><span class="mv">a quarter</span></div><div class="cap">A pace, not a booked figure</div></div>`}</div>
      ${it.paceQuarterCents === null ? '' : '<div class="row"><div class="main"><span style="white-space:normal">If the instalment the tax office asks for on this BAS is higher, it can be varied down.</span></div></div>'}` : ''}`;
};
const basPage = (stores, today, loan = null) => `${nav('bas')}<h1>BAS and IAS</h1>
  <details class="about"><summary>About this page</summary><p class="sub">Worked out from what is in each store's Xero file, on the GST basis Xero holds for that company. This is a working to check against Xero's own Activity Statement before your bookkeeper lodges. Books lodges nothing. Not in this working yet: the fuel tax credit, PAYG instalments, and the check that sales match the bank. Sales here are what has been coded in Xero.</p></details>
  <div class="pair">${stores.map(({ store, error, setup, periods = [], at, checks = [], balancesError, unpaidBills: ub, prompts: tp, promptsError }) => `<div class="card pcard"><div class="phead"><b>${esc(STORE_NAME[store])}</b>${setup?.basis ? `<span class="pill">GST ${setup.basis === 'cash' ? 'cash' : 'accruals'} basis · ${esc(setup.cycle ?? '')}</span>` : ''}</div>
    ${error ? `<div class="row"><div class="main"><span>${esc(error)}</span></div></div>` : !setup.basis || !setup.cycle ? `<div class="row"><div class="main"><span style="white-space:normal">No GST basis or period is set in Xero for this company (basis: ${esc(setup.basisInXero ?? 'not set')}, period: ${esc(setup.periodInXero ?? 'not set')}). Set it under Accounting, Advanced, Financial settings.</span></div></div>`
      : (setup.cycleInXero ? `<div class="row"><div class="main"><span style="white-space:normal">You lodge quarterly, so Books works in quarters. Xero's own setting for this company still says ${esc(setup.cycleInXero)}, which is why Xero's Activity Statement shows a different period. It is changed in Xero under Accounting, Advanced, Financial settings. Books cannot change it.</span></div></div>` : '') + periods.map((p) => `<h2 style="font-size:1rem;margin:14px 0 2px">${esc(niceDay(p.from))} to ${esc(niceDay(p.to))}${p.open ? ' · so far' : ''}</h2>
      <div class="row" style="flex-wrap:nowrap"><div class="main"><b>${p.figures.net >= 0 ? 'To pay' : 'Refund'}${p.open ? ' so far' : ''}</b><span>${p.open ? `Up to ${esc(niceDay(today))}` : `Due ${esc(niceDay(p.due))}`} · ${p.lines} lines · ${p.payRuns} pay run${p.payRuns === 1 ? '' : 's'}</span></div><b style="white-space:nowrap">${wholeDollars(Math.abs(p.figures.net))}</b></div>
      <div class="halves"><div class="half"><div class="label">GST</div><div class="amt"><b>${wholeDollars(p.figures.labels['1A'] - p.figures.labels['1B'])}</b></div><div class="cap">On sales ${wholeDollars(p.figures.labels['1A'])} less on purchases ${wholeDollars(p.figures.labels['1B'])}</div></div>
        <div class="half"><div class="label">Tax withheld from wages</div><div class="amt"><b>${wholeDollars(p.figures.labels.W2)}</b></div><div class="cap">On ${wholeDollars(p.figures.labels.W1)} of wages</div></div></div>
      ${p.open && ub?.count && !tp?.payBefore ? `<div class="row" style="flex-wrap:nowrap"><div class="main"><b style="font-weight:500">GST credit waiting</b><span>In ${ub.count} unpaid bill${ub.count === 1 ? '' : 's'} worth ${dollars(ub.owingCents)}. It comes off once they are paid.</span></div><b style="white-space:nowrap;font-weight:500">${dollars(ub.gstCents)}</b></div>` : ''}
      ${p.open || p.inXero === undefined ? '' : `<div class="row" style="flex-wrap:nowrap;align-items:flex-start"><div class="main"><b style="font-weight:500">In Xero ${p.inXero ? (p.inXero.paid ? '<span class="pill good">Paid</span>' : '<span class="pill bad">Not paid</span>') : '<span class="pill">No bill yet</span>'}</b><span style="white-space:normal">${p.inXero ? `Entered as the bill "${esc(p.inXero.name)}" for ${dollars(p.inXero.totalCents)}${p.inXero.paid ? ', paid in full.' : `, ${dollars(p.inXero.owingCents)} still owing${p.inXero.dueOn ? `, due ${esc(niceDay(p.inXero.dueOn))}` : ''}.`}${Math.abs(p.inXero.totalCents - Math.round(p.figures.net * 100)) > 100 ? ` Books works this period out at ${wholeDollars(Math.abs(p.figures.net))}.` : ''}` : 'No bill to the tax office is in Xero for this period yet, so it shows as neither owing nor paid.'} Lodging is done with the tax office and Xero does not pass that on.</span></div></div>`}
      <details><summary style="cursor:pointer;min-height:44px;display:flex;align-items:center">The working</summary>${BAS_LABELS.map(([k, name]) => `<div class="row" style="flex-wrap:nowrap"><div class="main"><b style="font-weight:500">${k}</b><span>${name}</span></div><b style="white-space:nowrap;font-weight:500">${wholeDollars(p.figures.labels[k])}</b></div>`).join('')}
      ${p.months.length > 1 ? p.months.map((m) => `<div class="row" style="flex-wrap:nowrap"><div class="main"><b style="font-weight:500">${esc(niceMonth(m.month))}</b><span style="white-space:normal">Wages ${dollars(m.grossCents)} · withheld ${dollars(m.withheldCents)} · ${m.payRuns} pay run${m.payRuns === 1 ? '' : 's'}</span></div></div>`).join('') : ''}</details>
      ${p.complete ? '' : `<div class="row"><div class="main"><span class="pill bad">Not complete</span><span style="white-space:normal;display:block">${[...p.notPlaced.map((n) => `${n.lines} line${n.lines === 1 ? '' : 's'} worth ${dollars(n.grossCents)} use the tax rate "${esc(n.taxType)}", which Books cannot place.`), ...(p.notCounted.length ? [`${p.notCounted.length} payment${p.notCounted.length === 1 ? '' : 's'} worth ${dollars(p.notCounted.reduce((t, n) => t + n.cents, 0))} are for bills or sales older than Books read, so they are not in these figures.`] : [])].join(' ')}</span></div></div>`}`).join('')
      + taxCards(tp, promptsError)
      + `<h2 style="font-size:1rem;margin:14px 0 2px">Balances in Xero today</h2>${balancesError ? `<div class="row"><div class="main"><span style="white-space:normal">Could not read Xero's balances: ${esc(balancesError)}</span></div></div>` : ''}
      ${checks.map((c) => `<div class="row" style="flex-wrap:nowrap;align-items:flex-start"><div class="main"><b style="font-weight:500">${esc(c.title)} ${CHECK_PILL[c.state]}</b><span style="white-space:normal">${esc(c.note)}${c.booksCents !== null && c.state !== 'ok' ? ` Books has ${dollars(c.booksCents)}.` : ''}</span></div><b style="white-space:nowrap;font-weight:500">${c.xeroCents === null ? '' : dollars(c.xeroCents)}</b></div>`).join('')}`
      + `<div class="row"><div class="main"><span>Xero read ${esc(new Date(at).toLocaleTimeString('en-AU', { timeZone: 'Australia/Adelaide', hour: 'numeric', minute: '2-digit' }))} · <a href="bas?fresh=1">Read again</a></span></div></div>`}</div>`).join('')}</div>
  ${loan ? `<div class="card"><div class="label">Both companies</div><div class="row" style="flex-wrap:nowrap;align-items:flex-start"><div class="main"><b style="font-weight:500">${esc(loan.title)} ${CHECK_PILL[loan.state]}</b><span style="white-space:normal">${esc(loan.note)}${loan.unmatched ? ` ${[['Prospect', loan.unmatched.prospect], ['Golden Grove', loan.unmatched.grove]].filter(([, l]) => l.length).map(([n, l]) => `In ${n}'s file with no match in the other: ${l.slice(-6).map((x) => `${esc(niceDay(x.date))} ${dollars(Math.abs(x.cents))} ${x.cents > 0 ? 'lent or paid for them' : 'received or repaid'}`).join('; ')}${l.length > 6 ? ` and ${l.length - 6} earlier` : ''}.`).join(' ') || 'Every line of the last year pairs off, so the gap is older than a year.'}${loan.unmatchedExplains ? ' These lines add up to the gap.' : ''}` : ''}${loan.prospectCents !== null && loan.groveCents !== null ? ` Prospect's file: ${loan.prospectCents >= 0 ? 'owed' : 'owes'} ${dollars(Math.abs(loan.prospectCents))}. Golden Grove's file: ${loan.groveCents >= 0 ? 'owed' : 'owes'} ${dollars(Math.abs(loan.groveCents))}.` : ''}</span></div>${loan.differenceCents ? `<b style="white-space:nowrap;font-weight:500">${dollars(Math.abs(loan.differenceCents))} apart</b>` : ''}</div></div>` : ''}
  `;
const who = (lead, tally) => (tally.length ? `${tally.map((t) => (/^system generated$/i.test(String(t.name).trim()) ? `${lead.replace(/ by$/, '')} automatically (${t.count})` : `${lead} ${esc(t.name)} (${t.count})`)).join(', ')}. ` : '');
/** This week's supplier payments, from the unpaid bills in Xero. Account numbers are never shown in full. */
const paymentsPage = (plans, { today, payUpTo }) => `${nav('payments')}<h1>Payments</h1>
  <details class="about"><summary>About this page</summary><p class="sub">Unpaid supplier bills in Xero that are due by ${esc(payUpTo)}, paid only to your confirmed payee list. Test mode: this is a review. Nothing is paid and no bank file is made yet. Read from Xero's own records, so Books never enters a bill that is already being entered another way. Books does not read the bank balance yet, so it does not check there is enough in the account. Supplier credit notes are not taken off yet.</p></details>
  <div class="pair">${plans.map(({ store, plan, error, readAt }) => `<div class="card pcard"><div class="phead"><b>${esc(STORE_NAME[store])}</b>${!plan ? '' : ((n) => n ? `<span class="pill bad">${n} overdue</span>` : '<span class="pill good">Nothing overdue</span>')(plan.payments.reduce((t, p) => t + p.bills.filter((b) => b.overdue).length, 0))}</div>
    ${!plan ? '' : ((left) => `<div class="halves">
      <div class="half"><div class="label">To pay by ${esc(niceDay(payUpTo))}</div><div class="amt"><b>${dollars(plan.totalCents)}</b><span class="mv">${plan.payments.length} supplier${plan.payments.length === 1 ? '' : 's'} · ${plan.billCount} bill${plan.billCount === 1 ? '' : 's'}</span></div>${plan.totalCents + left > 0 ? `<div class="bar"><i style="width:${Math.min(100, Math.max(2, Math.round((plan.totalCents * 100) / (plan.totalCents + left))))}%"></i></div><div class="cap"><b>${Math.round((plan.totalCents * 100) / (plan.totalCents + left))}%</b> of ${dollars(plan.totalCents + left)} unpaid in Xero</div>` : ''}</div>
      <div class="half"><div class="label">Not in this list</div><div class="amt"><b>${dollars(left)}</b><span class="mv">${plan.left.length} bill${plan.left.length === 1 ? '' : 's'}</span></div></div></div>`)(plan.left.reduce((t, l) => t + l.amountCents, 0))}
    ${error ? `<div class="row"><div class="main"><span>${esc(error)}</span></div></div>` : (plan.payments.map((p) => `<div class="row" style="flex-wrap:nowrap;align-items:flex-start"><div class="main"><b>${esc(p.supplierName)}</b><span style="display:block">${esc(p.accountName)} · BSB ${esc(p.bsb)} · account ${esc(p.accountEnding)}</span>
      ${p.bills.map((b) => `<span style="display:block;white-space:normal">${esc(b.number)} · due ${esc(niceDay(b.dueDate))}${b.overdue ? ' · <span class="pill bad">Overdue</span>' : ''} · ${dollars(b.amountCents)}</span>`).join('')}</div><b style="white-space:nowrap">${dollars(p.amountCents)}</b></div>`).join('')
      || '<div class="row"><div class="main"><span>Nothing to pay this week.</span></div></div>')
      + (plan.left.length ? `<details style="margin-top:8px"><summary style="cursor:pointer;min-height:44px;display:flex;align-items:center">${plan.left.length} bill${plan.left.length === 1 ? '' : 's'} not in this list, ${dollars(plan.left.reduce((t, l) => t + l.amountCents, 0))} · see why</summary>${[...plan.left.reduce((m, l) => m.set(l.reason, [...(m.get(l.reason) ?? []), l]), new Map())].sort((a, b) => (/not due/.test(a[0]) ? 1 : 0) - (/not due/.test(b[0]) ? 1 : 0)).map(([reason, list]) => `<div class="label" style="margin-top:10px">${esc(String(reason).replace(/^./, (c) => c.toUpperCase()))} · ${list.length} · ${dollars(list.reduce((t, l) => t + l.amountCents, 0))}</div>${list.map((l) => `<div class="row" style="flex-wrap:nowrap"><div class="main"><b style="font-weight:500">${esc(String(l.supplierName).replace(/\s*\[(?:direct debit|bpay)\]\s*$/i, ''))} · ${esc(l.number)}</b><span style="white-space:normal">${l.dueDate ? `Due ${esc(niceDay(l.dueDate))}` : ''}</span></div><b style="white-space:nowrap;font-weight:500">${dollars(l.amountCents)}</b></div>`).join('')}`).join('')}</details>` : '')
      + `<div class="row"><div class="main"><span>Xero read ${esc(new Date(readAt).toLocaleTimeString('en-AU', { timeZone: 'Australia/Adelaide', hour: 'numeric', minute: '2-digit' }))} · <a href="payments?fresh=1">Read again</a></span></div></div>`}</div>`).join('')}</div>
  <h2 style="font-size:1rem;margin:20px 0 4px">How bills reach Xero today</h2>
  
  <div class="pair">${plans.filter((p) => p.flow || p.flowError).map(({ store, flow, flowError }) => `<div class="card"><div class="label">${esc(STORE_NAME[store])}${flow ? ` · ${flow.total} bills dated in the last ${flow.days} days` : ''}</div>
    ${flowError ? `<div class="row"><div class="main"><span>${esc(flowError)}</span></div></div>` : `${flow.steps.map((s) => `<div class="row" style="flex-wrap:nowrap"><div class="main"><b style="font-weight:500">${esc(s.label)}</b><span>${s.count} bill${s.count === 1 ? '' : 's'}</span></div><b style="white-space:nowrap;font-weight:500">${dollars(s.totalCents)}</b></div>`).join('')}
    <div class="row"><div class="main"><span style="white-space:normal">${flow.withPdf} of ${flow.total} have the invoice attached.${flow.traced.length ? ` Newest ${flow.traced.length}: ${who('entered with', flow.madeWith)}${who('entered by', flow.madeBy)}${who('approved by', flow.approvedBy) || 'no approval is recorded. '}` : ''}</span></div></div>
    ${flow.traced.map((t) => `<div class="row" style="flex-wrap:nowrap"><div class="main"><b style="font-weight:500">${esc(t.supplierName)} · ${esc(t.number)}</b><span style="white-space:normal">Dated ${esc(niceDay(t.date))}${t.madeDay ? ` · entered ${esc(niceDay(t.madeDay))}${t.madeWith ? ` with ${esc(t.madeWith)}` : ''}${t.madeBy ? ` (${esc(byWho(t.madeBy))})` : ''}` : ''}${t.approvedBy ? ` · approved ${esc(byWho(t.approvedBy))}${t.approvedDay ? `, ${esc(niceDay(t.approvedDay))}` : ''}` : ' · <span class="pill warn">Not approved yet</span>'}${t.hasPdf ? '' : ' · <span class="pill warn">No invoice attached</span>'}</span></div></div>`).join('')}`}</div>`).join('')}</div>
  `;

/** The price list built from invoices: what each supplier last charged for each item. */
// Where each bank payee's lines go, learned from a year of Xero. One table per store.
/** An account that names a person (a loan, drawings) is shown by what it is, never by whose it is. A company's or the other store's name stays. */
export const plainAccount = (name) => {
  const s = String(name ?? ''), m = s.match(/\b(director'?s?\s+loan|shareholder'?s?\s+loan|loan|drawings|owner'?s?\s+(?:funds|contributions?)|personal|private)\b/i);
  if (!m || /stax|prospect|grove|holdings|pty|ltd|bank|anz|\bato\b|tax office|vehicle|equipment|chattel/i.test(s.replace(m[0], ''))) return s;
  return m[0].charAt(0).toUpperCase() + m[0].slice(1).toLowerCase().replace(/\s+/g, ' ');
};
const MOSTLY = 70;
const bankPage = (stores) => `${nav('bank')}<h1>Bank lines</h1><details class="about"><summary>About this page</summary><p class="sub">Each business paid straight from the bank, and the account its lines have gone to in Xero over the last year. A payee is settled when at least 9 in 10 of its lines sit on one account. "Mostly" means most lines sit on one account and the few others look coded to the wrong one, to put right in Xero. "Split" means the payee's lines really are spread over more than one account. Xero gives outside software no way to see bank lines before they are coded or to set bank rules, so these become bank rules inside Xero.</p></details>
  <div class="pair">${stores.map((s) => `<div class="card pcard"><div class="phead"><b>${esc(STORE_NAME[s.store] ?? s.store)}</b>${!s.payees ? '' : s.strays?.length ? `<span class="pill warn">${s.strays.length} line${s.strays.length === 1 ? '' : 's'} to move</span>` : '<span class="pill good">Nothing to move</span>'}</div>
    ${!s.payees?.length ? '' : ((mostly, split, pct, sure = s.payees.filter((p) => p.sure).length, judged = sure + mostly + split) => `<div class="halves">
      <div class="half"><div class="label">Payees settled</div><div class="amt"><b>${sure} of ${judged}</b><span class="mv ${mostly + split ? '' : 'up'}">${mostly + split ? `${mostly} mostly · ${split} split` : 'all on one account'}</span></div><div class="bar"><i class="${sure === judged ? 'up' : ''}" style="width:${judged ? Math.max(2, Math.round((sure * 100) / judged)) : 2}%"></i></div><div class="cap"><b>${judged ? Math.round((sure * 100) / judged) : 0}%</b> go to one account${s.payees.length > judged ? ` · ${s.payees.length - judged} more paid too few times to judge` : ''}</div></div>
      <div class="half"><div class="label">Bank lines settled</div><div class="amt"><b>${pct}%</b><span class="mv ${pct >= 90 ? 'up' : ''}">${pct >= 90 ? 'on track' : `${s.lines - s.sureLines} to settle`}</span></div><div class="bar"><i class="${pct >= 90 ? 'up' : ''}" style="width:${Math.max(2, pct)}%"></i></div><div class="cap"><b>${s.sureLines}</b> of ${s.lines} lines in the last year</div></div></div>`)(s.payees.filter((p) => !p.sure && !p.few && p.share >= MOSTLY).length, s.payees.filter((p) => !p.sure && !p.few && p.share < MOSTLY).length, s.lines ? Math.floor((s.sureLines * 100) / s.lines) : 0)}
    ${!s.payees ? `<div class="row"><div class="main"><span>Not read from Xero yet. ${esc(s.why ?? '')}</span></div></div>` : !s.payees.length ? '<div class="row"><div class="main"><span>No bank payments with a payee in the last year.</span></div></div>'
      : `<div class="scroll"><table class="grid"><tr><th>Payee</th><th>Goes to</th><th>Lines</th><th>Last</th><th>Year</th></tr>${s.payees.slice(0, 150).map((p) => `<tr><td>${esc(plainPayee(p.who))}</td><td>${p.sure || p.few ? '' : p.share >= MOSTLY ? '<span class="pill">Mostly</span> ' : '<span class="pill warn">Split</span> '}${esc(plainAccount(p.account))}${p.sure ? '' : p.few ? '' : p.share >= MOSTLY ? ` for ${p.share}% of lines. ${p.times - Math.round((p.share * p.times) / 100) || 'A few'} other line${p.times - Math.round((p.share * p.times) / 100) === 1 ? '' : 's'}${p.others.length ? ` on ${p.others.map((o) => esc(plainAccount(o.account))).join(', ')}` : ''} look coded wrong` : ` for ${p.share}% of lines${p.others.length ? `, also ${p.others.map((o) => `${esc(plainAccount(o.account))} (${o.times} line${o.times === 1 ? '' : 's'})`).join(', ')}` : ''}`}<span class="kind"> · ${esc(p.kind)}</span></td><td>${p.times}</td><td>${esc(dayWord(p.lastDate))}</td><td>${dollars(p.cents)}</td></tr>`).join('')}</table></div>`}
    ${s.strays?.length ? `<div class="label" style="margin-top:16px">Lines to move in Xero · ${s.strays.length}</div>${s.strays.slice(0, 60).map((x) => `<div class="row" style="flex-wrap:nowrap"><div class="main"><b style="font-weight:500">${esc(plainPayee(x.who))}</b><span>${esc(dayWord(x.date))} · on ${esc(plainAccount(x.account))}, move to ${esc(plainAccount(x.usual))}</span></div><b style="white-space:nowrap">${dollars(x.cents)}</b></div>`).join('')}` : ''}</div>`).join('')}</div>`;

const pricesPage = (suppliers) => `${nav('prices')}<h1>Prices</h1><details class="about"><summary>About this page</summary><p class="sub">The latest price each supplier has invoiced for each item. Books builds this from the invoices it reads and checks every new invoice against it.</p></details>
  <div class="flow">${suppliers.map((s) => `<div class="card pcard"><div class="phead"><b>${esc(s.supplierName)}</b><span class="pill">${s.items.length} item${s.items.length === 1 ? '' : 's'}</span></div>${s.items.map((i) => `<div class="row" style="flex-wrap:nowrap"><div class="main"><b style="font-weight:500;white-space:normal">${esc(i.item)}</b><span>${esc([i.code, niceDay(i.date), i.number ? `invoice ${i.number}` : null].filter(Boolean).join(' · '))}</span></div><b style="white-space:nowrap">${dollars(i.unitCents)}<span style="font-weight:400;color:hsl(var(--muted-foreground));font-size:12px"> ${i.incGst ? 'inc GST' : 'ex GST'}</span></b></div>`).join('')}</div>`).join('')
    || '<div class="card"><div class="row"><div class="main"><span>No invoiced prices yet. They appear as invoices are matched to their supplier.</span></div></div></div>'}</div>`;

const BILL_STATE = { entered: ['Entered in Xero', 'good'], 'in-xero': ['Already in Xero', 'good'], 'would-enter': ['Would be entered', ''], cannot: ['Not entered', 'bad'] };
const HELD_WORD = { 'unknown-supplier': 'supplier not known', 'no-order': 'no Workforce order', 'line-sum': 'line does not add up', 'not-ordered': 'item not on the order', 'over-cap': 'over the cap', 'new-sender': 'new sending address', 'supplier-not-confirmed': 'supplier not confirmed', duplicate: 'copy' };
const invoicesPage = (results, job, entered = [], history = {}) => {
  // A notice or promotion with nothing attached is not something that might be an invoice: left out of the list and its counts.
  results = results.filter((r) => r.noise !== true);
  const tally = (values) => { const m = new Map(); for (const v of values) if (v) m.set(v, (m.get(v) ?? 0) + 1); return [...m].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${k}`).join(' · '); };
  // One answer per row, used by the row's pill and by the totals, so the two can never disagree.
  const judge = (r) => {
    const state = r.kind === 'invoice' ? (r.bill?.status === 'ready' ? ['Ready', 'good'] : [r.bill?.status === 'held' ? 'Held' : String(r.bill?.status ?? 'Held'), 'bad']) : r.kind === 'unreadable' ? ['Unreadable', 'bad'] : r.kind === 'ignored' && r.linked === true ? ['Invoice behind a link, not read', 'warn'] : r.kind === 'ignored' && r.reminder === true ? ['Reminder', ''] : [KIND_WORD[r.kind] ?? r.kind, ''];
    const d = r.decision ?? null;
    // The same answer the overview gives: a question the store's own Xero file settles is not asked here either.
    // A bill Xero already holds is settled whatever Books would have asked about it. A regular supplier's ordinary bill only settles a question to the owner.
    const settled = (r.kind === 'invoice' || r.kind === 'statement' || d?.action === 'ask-owner') && !d?.urgent && history[r.store] ? settleFromHistory(r, history[r.store]) : null;
    const answered = Boolean(settled && (settled.state === 'in-xero' || ((d?.action === 'ask-owner' || r.kind === 'statement' || waitsOnPayee(d)) && ['regular', 'statement-agrees'].includes(settled.state))));
    if (answered) state.splice(0, 2, 'Settled from Xero', 'good');
    else if (r.kind === 'invoice' && d?.action === 'file') state.splice(0, 2, d.receipt === true ? `Receipt kept${Number.isInteger(d.gstCents) && d.gstCents > 0 ? ` · GST ${dollars(d.gstCents)}` : ''}` : 'Filed', d.receipt === true ? 'good' : '');
    else if (d?.ready === true && (d.action === 'enter-bill' || d.action === 'enter-service-bill') && r.kind === 'invoice') state.splice(0, 2, 'Ready', 'good');
    // The bills job has the last word on a bill it could not build: the invoice is right, and it waits on an account in this store's Xero.
    const built = r.kind === 'invoice' && r.invoice?.number ? entered.find((b) => b.store === r.store && String(b.number) === String(r.invoice.number)) : null;
    if (!answered && built?.state === 'cannot' && state[0] === 'Ready') { state.splice(0, 2, 'Waiting on Xero', ''); return { state, settled: { why: `The invoice is right. ${built.why ?? 'It waits on an account in this store\'s Xero.'}` }, answered: true, waiting: true }; }
    return { state, settled, answered };
  };
  const short = (text, n) => (text.length <= n ? text : `${text.slice(0, text.lastIndexOf(' ', n))} …`);
  const row = (r, copies = 1) => {
    const { state, settled, answered } = judge(r);
    const reasons = [...(r.bill?.heldFor ?? []).map(lineOf), ...(r.check?.issues ?? []).map(lineOf), ...(r.flags ?? []).map(lineOf), r.summary]
      .filter(Boolean).map(String).filter((v, i, all) => all.indexOf(v) === i).slice(0, 8);
    const who = r.supplier?.name ?? r.decision?.supplier?.name ?? r.issuer?.name ?? 'No supplier matched';
    const d = r.decision ?? null;
    const next = answered ? settled.why : d ? `${d.waitingOn ? `Waiting on: ${String(d.waitingOn).replace(/\.$/, '')}. ${payeeWaitNote(r, history[r.store] ?? null) ?? ''} ` : ''}${reasonOf(r)}`.trim() || (ACTION_WORD[d.action] ?? d.action) : null;
    const owing = r.kind === 'statement' && Number.isInteger(r.statement?.owingCents) ? r.statement.owingCents : d?.amountCents;
    const weighed = (r.invoice?.lines ?? []).filter((l) => l.byWeight === true).length;
    const facts = [STORE_NAME[r.store] ?? null, niceDay(String(r.invoice?.date ?? r.at ?? '').slice(0, 10)), r.order?.id ? 'matched to its order' : r.kind === 'invoice' ? 'no order' : null, weighed ? `${weighed} line${weighed === 1 ? '' : 's'} by weight` : null, copies > 1 ? `emailed ${copies} times` : null, r.dextSent ? `passed to Dext ${new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Adelaide', weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(r.dextSent))}` : null];
    const mail = [r.message?.from ?? r.message?.sender ?? null, r.message?.subject ? `"${String(r.message.subject).slice(0, 80)}"` : null, r.file?.name ?? (typeof r.file === 'string' ? r.file : null)];
    const HOW = { abn: 'its ABN', 'sender-domain': "the sender's email address", sender: "the sender's email address", name: 'its name' };
    // What Books saw behind an invoice link: shapes only, so the next step can be worked out without the address itself.
    const seen = r.linkSeen ? `Link seen: ${JSON.stringify(r.linkSeen).slice(0, 2000)}` : null;
    const more = [mail.filter(Boolean).join(' · '), seen, r.supplier?.matchedBy ? `Recognised by ${HOW[r.supplier.matchedBy] ?? r.supplier.matchedBy}` : null, r.order?.id ? `Workforce order ${r.order.id}` : null, ...reasons.filter((x) => x !== d?.why).map((x) => x.replace(/^[a-z]+(?:-[a-z]+)*:\s*/, '')).filter((x) => !/^[a-z]+(?:-[a-z]+)*$/.test(x) && !/ held: [a-z-]+(?:, [a-z-]+)*\.?$/.test(x)).filter((v, i, all) => all.indexOf(v) === i)].filter(Boolean);
    return `<div class="row" style="flex-wrap:nowrap;align-items:flex-start"><div class="main"><b>${esc(who)}${r.invoice?.number ? ` · ${esc(r.invoice.number)}` : ''} <span class="pill ${state[1]}" style="margin-left:6px;vertical-align:1px">${esc(state[0])}</span>${d?.urgent && !answered ? ' <span class="pill bad" style="vertical-align:1px">Urgent</span>' : ''}</b>
      <span style="display:block">${esc(facts.filter(Boolean).join(' · '))}</span>
      ${next ? `<span style="display:block;white-space:normal;color:hsl(var(--foreground))">${esc(short(plainWords(next), 240))}</span>` : ''}
      ${more.length ? `<details class="about" style="margin:0"><summary>Detail</summary>${more.map((x) => `<span style="display:block;white-space:normal">${esc(x.startsWith('Link seen: ') ? x : plainWords(x).slice(0, 320))}</span>`).join('')}</details>` : ''}</div><b style="white-space:nowrap">${dollars(r.invoice?.totalCents ?? owing)}</b></div>`;
  };
  const ordered = [...results.filter((r) => r.decision?.urgent), ...results.filter((r) => !r.decision?.urgent)];
  // What is read is sorted by what happens next, so the few that need a person come first and the settled and filed ones fold away.
  const GROUPS = [['you', 'Needs you', '', false], ['supplier', 'Questions for the supplier', 'Books would ask the supplier about these. Nothing is sent.', false], ['ready', 'Ready to enter as a bill', '', false], ['statement', 'Statements to check', '', false],
    ['settled', 'Settled from Xero', 'Xero already holds these, or they are an ordinary bill from a regular supplier.', true], ['filed', 'Filed, nothing to do', 'Copies, emails with no invoice and messages that are not invoices.', true]];
  const groupOf = (r) => {
    const { state, answered } = judge(r), action = r.decision?.action;
    if (r.decision?.urgent) return 'you';
    if (answered) return 'settled';
    if (state[0] === 'Ready') return 'ready';
    if (action === 'query-supplier') return 'supplier';
    if (action === 'file' || state[0] === 'Filed' || ['not-an-invoice', 'ignored'].includes(r.kind)) return 'filed';
    if (action === 'reconcile-statement') return 'statement';
    return 'you';
  };
  // The same paper emailed more than once (a statement sent again, a copy to both mailboxes) is one line, with how many times it came.
  const sameAs = (r) => [r.store, r.kind, r.supplier?.name ?? r.decision?.supplier?.name ?? r.issuer?.name ?? '', r.invoice?.number ?? '', String(r.invoice?.date ?? (r.kind === 'statement' ? r.statement?.date ?? '' : r.at ?? '')).slice(0, 10), r.invoice?.totalCents ?? r.statement?.owingCents ?? r.decision?.amountCents ?? '', r.decision?.action ?? ''].join('|');
  const oneEach = (rows) => { const seen = new Map(); for (const r of rows) { const k = (r.invoice?.number || r.kind === 'statement') ? sameAs(r) : Symbol('own'); if (seen.has(k)) seen.get(k)[1] += 1; else seen.set(k, [r, 1]); } return [...seen.values()]; };
  // Needs you has one line for each supplier and reason: three statements with the same fault are one thing to do, not three.
  const whoOf = (r) => r.supplier?.name ?? r.decision?.supplier?.name ?? r.issuer?.name ?? 'No supplier matched';
  const reasonOf = (r) => String(r.decision?.why ?? r.summary ?? '').replace(new RegExp(`^.*?${String(r.invoice?.number ?? '\u0000').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*`), '').trim();
  const bySupplier = (rows) => { const sets = new Map(); for (const x of rows) { const [r] = x, k = [whoOf(r), r.kind, r.decision?.urgent ? 'u' : '', reasonOf(r)].join('|'); if (sets.has(k)) sets.get(k).push(x); else sets.set(k, [x]); } return [...sets.values()]; };
  const together = (set) => { const [r] = set[0], urgent = set.some(([x]) => x.decision?.urgent), total = set.reduce((t, [x]) => t + (x.invoice?.totalCents ?? (x.kind === 'statement' ? x.statement?.owingCents : x.decision?.amountCents) ?? 0), 0), stores = [...new Set(set.map(([x]) => STORE_NAME[x.store]).filter(Boolean))];
    return `<details class="row" style="display:block"><summary style="cursor:pointer;display:flex;align-items:flex-start;gap:12px;list-style:none"><div class="main"><b>${esc(whoOf(r))} · ${set.length} ${r.kind === 'statement' ? 'statements' : 'invoices'}${urgent ? ' <span class="pill bad" style="margin-left:6px;vertical-align:1px">Urgent</span>' : ''}</b>
      <span style="display:block">${esc(stores.join(' and '))}</span>
      <span style="display:block;white-space:normal;color:hsl(var(--foreground))">${esc(short(plainWords(reasonOf(r)), 240))}</span>
      <span class="about" style="text-decoration:underline">Show all ${set.length}</span></div><b style="white-space:nowrap">${dollars(total)}</b></summary>${set.map(([x, n]) => row(x, n)).join('')}</details>`; };
  const judged = results.map((r) => ({ r, ...judge(r) }));
  const actions = tally(judged.map(({ r, answered }) => (answered ? null : r.decision ? ACTION_WORD[r.decision.action] ?? r.decision.action : null)));
  const kinds = tally(judged.map(({ state }) => String(state[0]).toLowerCase()));
  const held = tally(judged.filter(({ state }) => state[0] === 'Held').flatMap(({ r }) => [...(r.bill?.heldFor ?? []).map(codeOf), ...(r.bill?.heldFor?.length ? [] : (r.check?.issues ?? []).map(codeOf))]).map((c) => HELD_WORD[c] ?? String(c).replace(/-/g, ' ')));
  const enteredCard = `${entered.length ? `<div class="card"><div class="label">Bills into Xero · ${entered.length}</div>${entered.slice(0, 60).map((b) => `<div class="row" style="flex-wrap:nowrap;align-items:flex-start"><div class="main"><b>${esc(b.supplierName ?? 'Supplier')} · ${esc(b.number)} <span class="pill ${BILL_STATE[b.state]?.[1] ?? ''}" style="margin-left:6px;vertical-align:1px">${esc(BILL_STATE[b.state]?.[0] ?? b.state)}</span></b><span style="display:block;white-space:normal">${esc(STORE_NAME[b.store] ?? '')} · ${esc(b.why ?? '')}</span></div><b style="white-space:nowrap">${dollars(b.totalCents)}</b></div>`).join('')}</div>` : ''}`;
  return `${nav('invoices')}<h1>Invoices read</h1><details class="about"><summary>About this page</summary><p class="sub">What Books has read from the two accounts mailboxes, newest first. Test mode: nothing is entered, paid or sent.</p></details>
    ${job ? `<p class="sub">${esc(/found 0 invoices/.test(job.detail ?? '') ? 'Nothing new at the last read.' : job.detail)}</p>` : ''}
    ${results.length ? `<div class="card full"><div class="label">Totals</div><div class="row"><div class="main"><b style="font-weight:500;white-space:normal">${results.length} read · ${esc(GROUPS.map(([key, title]) => { const n = oneEach(ordered.filter((r) => groupOf(r) === key)).length; return n ? `${n} ${title.toLowerCase().replace('needs you', n === 1 ? 'needs you' : 'need you').replace(', nothing to do', '').replace(/^(statement|question)s/, n === 1 ? '$1' : '$1s').replace('xero', 'Xero')}` : ''; }).filter(Boolean).join(' · '))}</b><details class="about" style="margin:0"><summary>Detail</summary><span style="display:block;white-space:normal">${esc(kinds)}</span><span style="display:block;white-space:normal">${held ? `Held for: ${esc(held)}` : 'Nothing held'}${actions ? ` · Next steps: ${esc(actions)}` : ''}</span></details></div></div></div>` : ''}
    ${results.length ? '' : '<div class="card"><div class="label">Nothing read yet</div><div class="row"><div class="main"><span>The first read happens within 15 minutes of a mailbox being connected.</span></div></div></div>'}
    ${((cards) => `<div class="pair"><div>${cards.filter((c) => !c[0]).map((c) => c[1]).join('')}</div><div>${enteredCard}${cards.filter((c) => c[0]).map((c) => c[1]).join('')}</div></div>`)(GROUPS.map(([key, title, note, folded]) => { const rows = oneEach(ordered.filter((r) => groupOf(r) === key)); if (!rows.length) return [folded, '']; const body = `${note ? `<div class="row"><div class="main"><span style="white-space:normal">${esc(note)}</span></div></div>` : ''}${(key === 'you' ? bySupplier(rows) : rows.map((x) => [x])).map((set) => (set.length === 1 ? row(set[0][0], set[0][1]) : together(set))).join('')}`;
      return [folded, folded ? `<details class="card"><summary class="label" style="cursor:pointer;min-height:44px;display:flex;align-items:center">${esc(title)} · ${rows.length}</summary>${body}</details>` : `<div class="card"><div class="label">${esc(title)} · ${rows.length}</div>${body}</div>`]; }))}`;
};

// Today's date in Adelaide, 'YYYY-MM-DD'.
const adelaideDay = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Adelaide', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));

const noteLine = (note, ok) => (note ? `<p class="note ${ok ? 'ok' : ''}" role="${ok ? 'status' : 'alert'}">${esc(note)}</p>` : '');

/** Payees that share one bank account are one business under two names (one contact in each store's Xero): one row, the other names beside it. */
export const sameAccount = (list) => {
  const by = new Map();
  for (const p of list) {
    const k = `${p.bsb}|${p.accountEnding}`, had = by.get(k);
    if (!had) { by.set(k, { ...p, also: [] }); continue; }
    const name = plainPayee(p.name);
    if (name.toLowerCase() !== plainPayee(had.name).toLowerCase() && !had.also.includes(name)) had.also.push(name);
    had.changes = Math.max(had.changes ?? 0, p.changes ?? 0);
  }
  return [...by.values()];
};
const payeesPage = (list, note, ok) => `${nav('payees')}<h1>Payees</h1>
  <details class="about"><summary>About this page</summary><p class="sub">Books pays a supplier only from this list. Nothing on an invoice or in an email can add to it or change it.</p></details>${noteLine(note, ok)}
  <div class="card full"><div class="label">Confirmed suppliers</div><div class="rows2">${sameAccount(list).map((p) => `<div class="row"><div class="main"><b>${esc(plainPayee(p.name))}</b><span style="white-space:normal">${p.also.length ? `Also in Xero as ${esc(p.also.join(', '))} · ` : ''}${esc(plainPayee(p.accountName))} · BSB ${esc(p.bsb)} · account ${esc(p.accountEnding)}${p.changes ? ` · changed ${p.changes} time${p.changes === 1 ? '' : 's'}` : ''}</span></div><span class="pill good">Confirmed</span>
    <details class="remove"><summary>Remove</summary><form method="post" action="payees/remove"><p>Books stops paying ${esc(p.name)} until you confirm them again.</p><input type="hidden" name="supplierId" value="${esc(p.supplierId)}"><input name="password" type="password" placeholder="Your password" autocomplete="current-password" required aria-label="Your password"><button class="btn" type="submit">Remove ${esc(p.name)}</button></form></details></div>`).join('') || '<div class="row"><div class="main"><span>No suppliers confirmed yet. Add the first one below.</span></div></div>'}</div></div>
  <div class="pair"><form method="post" action="payees/from-xero" class="card"><div class="label">Fill from Xero</div>
    <p class="sub" style="margin:0 0 4px">Adds suppliers whose bank details and ABN Xero holds. Never changes one already listed.</p>
    <label for="fpw">Your password again</label><input id="fpw" name="password" type="password" autocomplete="current-password" required>
    <button class="btn primary" type="submit">Add suppliers from Xero</button></form>
  <form method="post" action="payees" class="card"><div class="label">Add or change a supplier</div>
    <label for="sid" style="margin-top:0">Supplier code <small>as in Workforce</small></label><input id="sid" name="supplierId" required maxlength="80" autocapitalize="off" autocomplete="off">
    <label for="sn">Supplier name</label><input id="sn" name="name" required maxlength="120" autocomplete="off">
    <label for="an">Account name</label><input id="an" name="accountName" required maxlength="32" autocomplete="off">
    <label for="bsb">BSB</label><input id="bsb" name="bsb" required inputmode="numeric" maxlength="7" placeholder="000-000" autocomplete="off">
    <label for="acc">Account number</label><input id="acc" name="accountNumber" required inputmode="numeric" maxlength="11" autocomplete="off">
    <label for="pw">Your password again</label><input id="pw" name="password" type="password" autocomplete="current-password" required>
    <button class="btn primary" type="submit">Confirm payee</button></form></div>`;

const loginForm = (problem = '') => `<div class="signin"><form method="post" action="login" class="card"><h1>Stax Books</h1><p class="sub">Owner only</p>${noteLine(problem, false)}
  <label for="p" style="margin-top:0">Password</label><input id="p" name="password" type="password" autocomplete="current-password" required autofocus><button class="btn primary" type="submit">Sign in</button></form></div>`;

// The one page a store's senior people open from Workforce: pick the store, take the photo, done. It shows no figures and links nowhere.
const uploadShut = () => `<h1>Take photo</h1><p class="sub">Open this from Workforce: Books tab, Take photo. The link in Workforce signs this phone in for 30 days.</p>`;
const uploadPage = (recent) => `<h1>Take photo</h1><p class="sub">Photograph a paper invoice or docket. It goes straight to Books.</p>
<div class="card" style="padding-bottom:16px"><div class="label">Store</div>
<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">${Object.entries(UPLOAD_STORES).map(([k, name]) => `<button class="btn" type="button" data-store="${k}">${esc(name)}</button>`).join('')}</div>
<label class="btn primary" for="cam" style="width:100%;min-height:64px;font-size:17px">Take photo</label><input id="cam" type="file" accept="image/*" capture="environment" hidden>
<label class="btn" for="pick" style="width:100%;margin-top:8px">Choose from this phone</label><input id="pick" type="file" accept="image/*,application/pdf" multiple hidden>
<div id="log" aria-live="polite" style="margin-top:10px"></div></div>
<div class="card" style="padding-bottom:12px"><div class="label">Sent lately</div>${recent.length ? recent.map((m) => `<div class="row"><div class="main"><b style="font-weight:500">${esc(UPLOAD_STORES[m.store] ?? m.store)}</b><span>${esc(new Date(m.at).toLocaleString('en-AU', { timeZone: 'Australia/Adelaide', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }))}</span></div></div>`).join('') : '<p class="sub" style="margin:0">Nothing yet.</p>'}</div>
<script>(() => {
  let store = null; try { store = localStorage.getItem('books-upload-store'); } catch {}
  const buttons = [...document.querySelectorAll('[data-store]')], log = document.getElementById('log');
  const show = () => buttons.forEach((b) => { const on = b.dataset.store === store; b.style.background = on ? 'hsl(var(--brand))' : 'none'; b.style.color = on ? '#121212' : 'inherit'; b.setAttribute('aria-pressed', on); });
  buttons.forEach((b) => b.addEventListener('click', () => { store = b.dataset.store; try { localStorage.setItem('books-upload-store', store); } catch {} show(); }));
  show();
  const line = (text) => { const d = document.createElement('div'); d.className = 'row'; d.textContent = text; log.prepend(d); return d; };
  // A phone photo is far bigger than a reading needs: it is made smaller here before it is sent.
  // Read as a data: address, the only kind of picture this page's own rules let it load.
  const smaller = (file) => new Promise((done, fail) => { const img = new Image(), reader = new FileReader();
    img.onload = () => { const k = Math.min(1, 2200 / Math.max(img.width, img.height)), c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); c.toBlob((b) => (b ? done(b) : fail(new Error('no picture'))), 'image/jpeg', 0.85); };
    img.onerror = () => fail(new Error('no picture')); reader.onerror = () => fail(new Error('no picture'));
    reader.onload = () => { img.src = reader.result; }; reader.readAsDataURL(file); });
  const sendAll = async (input) => {
    const files = [...input.files]; input.value = '';
    if (!store) { line('Pick the store first.'); return; }
    for (const file of files) {
      const row = line('Sending...');
      try {
        const pdf = file.type === 'application/pdf', body = pdf ? file : await smaller(file);
        const r = await fetch('upload', { method: 'POST', headers: { 'content-type': pdf ? 'application/pdf' : 'image/jpeg', 'x-store': store }, body });
        const out = await r.json().catch(() => ({}));
        row.textContent = r.ok ? (out.again ? 'Already sent, not sent twice.' : 'Sent. Books reads it within 15 minutes.') : (out.error || 'Not sent. Try again.');
      } catch { row.textContent = 'Not sent. Check the signal and try again.'; }
    }
  };
  for (const id of ['cam', 'pick']) document.getElementById(id).addEventListener('change', (e) => sendAll(e.target));
})();</script>`;
const shell = (title, inner) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="robots" content="noindex"><link rel="icon" type="image/png" href="/favicon.png"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><title>${esc(title)} · Stax Books</title><style>
  :root { --background: 0 0% 7%; --foreground: 0 0% 94%; --card: 0 0% 10%; --muted: 0 0% 18%; --muted-foreground: 0 0% 62%; --border: 0 0% 25%; --hair: #ffffff14; --brand: 45 86% 56%; --good: 142 55% 45%; --warn: 28 95% 55%; --critical: 0 84% 55%; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; color: hsl(var(--foreground)); background: hsl(var(--background)); font: 14px/1.4 Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; font-variant-numeric: tabular-nums;
    background-image: radial-gradient(min(1100px, 95vw) min(800px, 50vh) at 0 0, #f0c03026, transparent 70%), radial-gradient(min(1100px, 95vw) min(800px, 50vh) at 100% 100%, #14a8ad2e, transparent 70%); background-attachment: fixed; }
  main { max-width: 560px; margin: 0 auto; padding: 16px 16px 48px; }
  nav { display: flex; align-items: center; gap: 6px; overflow-x: auto; margin-bottom: 10px; padding-bottom: 2px; scrollbar-width: none; }
  nav::-webkit-scrollbar { display: none; }
  nav a { flex: none; min-height: 40px; display: inline-flex; align-items: center; padding: 0 14px; border-radius: 999px; border: 1px solid hsl(var(--border)); color: hsl(var(--muted-foreground)); font-size: 14px; font-weight: 500; text-decoration: none; }
  nav a[aria-current] { background: hsl(var(--foreground)); color: hsl(var(--background)); border-color: transparent; font-weight: 600; }
  nav button { all: unset; cursor: pointer; flex: none; min-height: 40px; display: inline-flex; align-items: center; padding: 0 8px; color: hsl(var(--muted-foreground)); font-size: 13px; }
  nav .spacer { flex: 1; } nav form { margin: 0; flex: none; }
  h1 { font-size: 20px; font-weight: 700; margin: 4px 0 6px; } .sub { color: hsl(var(--muted-foreground)); margin: 0 0 12px; }
  .label { font-size: 11px; text-transform: uppercase; letter-spacing: .06em; font-weight: 600; color: hsl(var(--muted-foreground)); padding: 14px 0 6px; }
  .card { background: hsl(var(--card) / .5); backdrop-filter: blur(24px); -webkit-backdrop-filter: blur(24px); border: 1px solid var(--hair); border-radius: 12px; padding: 0 16px; margin: 12px 0; }
  form.card { padding: 0 16px 16px; display: grid; gap: 6px; }
  .row { display: flex; align-items: center; gap: 12px; min-height: 60px; padding: 10px 0; border-top: 1px solid var(--hair); flex-wrap: wrap; } .label + .row, .row:first-child { border-top: 0; }
  .main { flex: 1; min-width: 0; } .main b { display: block; font-weight: 600; } .main > span { color: hsl(var(--muted-foreground)); font-size: 12px; overflow-wrap: anywhere; }
  .pill { display: inline-block; font-size: 11px; font-weight: 600; border-radius: 999px; padding: 0 7px; line-height: 18px; border: 1px solid hsl(var(--b, var(--muted-foreground)) / .45); background: hsl(var(--b, var(--muted-foreground)) / .16); white-space: nowrap; color: hsl(var(--b, var(--muted-foreground))); } .pill.good { --b: var(--good); } .pill.bad { --b: var(--critical); } .pill.warn { --b: var(--warn); }
  .btn { font: inherit; font-weight: 600; display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 0 16px; border-radius: 10px; border: 1px solid hsl(var(--border)); background: none; color: inherit; text-decoration: none; cursor: pointer; white-space: nowrap; }
  .btn.primary { background: hsl(var(--brand)); color: #121212; border-color: transparent; margin-top: 10px; }
  a:focus-visible, button:focus-visible, summary:focus-visible { outline: 2px solid hsl(var(--brand)); outline-offset: 2px; }
  input { min-height: 44px; width: 100%; border-radius: 10px; border: 1px solid hsl(var(--border)); background: hsl(var(--muted) / .5); color: inherit; padding: 0 12px; font: inherit; font-size: 16px; }
  input:focus { outline: 2px solid hsl(var(--brand)); outline-offset: 1px; }
  label { color: hsl(var(--muted-foreground)); font-size: 12px; margin-top: 8px; } label small { font-size: 12px; opacity: .8; }
  details.remove { flex-basis: 100%; } details.remove summary { list-style: none; cursor: pointer; color: hsl(var(--muted-foreground)); font-size: 13px; min-height: 44px; display: inline-flex; align-items: center; } details.remove summary::-webkit-details-marker { display: none; }
  details.remove form { display: grid; gap: 8px; padding-bottom: 8px; } details.remove p { margin: 0; color: hsl(var(--muted-foreground)); font-size: 12px; }
  .phead { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding-top: 12px; margin-bottom: 10px; } .phead b { font-size: 17px; font-weight: 600; }
  .halves { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 14px 28px; padding-bottom: 14px; } .half { min-width: 0; } .half .label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .half .amt { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 8px; } .half .amt b { font-size: 26px; line-height: 34px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .half .mv { font-size: 14px; font-weight: 600; color: hsl(var(--muted-foreground)); } .half .mv.up { color: hsl(var(--good)); } .half .mv.dn { color: hsl(var(--critical)); }
  .half .bar { margin-top: 2px; height: 6px; border-radius: 999px; overflow: hidden; background: hsl(var(--muted)); } .half .bar i { display: block; height: 100%; border-radius: 999px; background: hsl(var(--brand)); } .half .bar i.up { background: hsl(var(--good)); } .half .bar i.dn { background: hsl(var(--critical)); }
  .half .cap { margin-top: 4px; font-size: 11px; color: hsl(var(--muted-foreground)); } .half .cap b { color: hsl(var(--foreground)); font-weight: 600; }
  .note { border: 1px solid hsl(var(--critical) / .55); background: hsl(var(--critical) / .1); border-radius: 10px; padding: 10px 12px; margin: 0 0 12px; }
  .note.ok { border-color: hsl(var(--good) / .5); background: hsl(var(--good) / .1); }
  .brand { display: none; }
  details.about { margin: 0 0 8px; } details.about summary { list-style: none; cursor: pointer; display: inline-flex; align-items: center; min-height: 32px; font-size: 12px; color: hsl(var(--muted-foreground)); text-decoration: underline; text-underline-offset: 3px; } details.about summary::-webkit-details-marker { display: none; } details.about .sub { margin: 4px 0 8px; }
  @media (min-width: 1100px) {
    main:has(> nav.menu) { max-width: none; margin: 0 0 0 232px; padding: 28px 40px 56px; }
    nav.menu { position: fixed; inset: 0 auto 0 0; width: 232px; flex-direction: column; align-items: stretch; gap: 2px; margin: 0; padding: 22px 14px; overflow-y: auto; border-right: 1px solid var(--hair); background: hsl(var(--card) / .55); backdrop-filter: blur(24px); -webkit-backdrop-filter: blur(24px); }
    nav.menu .brand { display: block; font-size: 18px; font-weight: 700; padding: 2px 12px 18px; }
    nav.menu a { border: 0; border-radius: 8px; min-height: 38px; padding: 0 12px; }
    nav.menu a:hover { background: hsl(var(--muted) / .5); }
    nav.menu a[aria-current] { background: hsl(var(--muted)); color: hsl(var(--foreground)); box-shadow: inset 3px 0 0 hsl(var(--brand)); }
    nav.menu button { padding: 0 12px; }
    h1 { font-size: 26px; margin: 0 0 6px; } .sub { max-width: 860px; }
    .pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; align-items: start; margin: 12px 0; } .pair > .card { margin: 0; }
    .flow { columns: 2; column-gap: 16px; } .flow > .card { break-inside: avoid; margin: 0 0 16px; }
    main > .card, main > form.card { max-width: 1100px; } main > .card.full, main > .pair, main > .flow { max-width: 1680px; }
    body { font-size: 15px; } .label { font-size: 12px; padding-top: 16px; } .main > span { font-size: 13.5px; } .sub { font-size: 14px; }
    .pill { font-size: 12px; line-height: 20px; padding: 0 9px; } .card { padding: 0 20px; } form.card { padding: 0 20px 20px; }
    .row { min-height: 56px; padding: 12px 0; } .card > .row:hover, .rows2 > .row:hover { background: linear-gradient(90deg, transparent, hsl(var(--foreground) / .04) 12px, hsl(var(--foreground) / .04) calc(100% - 12px), transparent); }
    .rows2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 40px; } .rows2 > .row:nth-child(2) { border-top: 0; }
    .rows2 details.remove { flex-basis: auto; } .rows2 details.remove[open] { flex-basis: 100%; } .rows2 details.remove summary { min-height: 32px; text-decoration: underline; text-underline-offset: 3px; }
    .pair > div > .card:first-child { margin-top: 0; } .pair > div > .card:last-child { margin-bottom: 0; }
    details.about summary { font-size: 13px; }
    table.grid { width: 100%; border-collapse: collapse; font-size: 15px; } table.grid tbody tr:hover td { background: hsl(var(--foreground) / .04); } table.grid th { text-align: left; font-size: 12px; font-weight: 500; color: hsl(var(--muted-foreground)); padding: 8px 12px 8px 0; } table.grid td { padding: 9px 12px 9px 0; border-top: 1px solid hsl(var(--border)); vertical-align: top; } table.grid td:nth-child(n+3), table.grid th:nth-child(n+3) { text-align: right; white-space: nowrap; padding-right: 0; padding-left: 12px; } table.grid.cash td:nth-child(2), table.grid.cash th:nth-child(2) { text-align: right; white-space: nowrap; } table.grid .kind { color: hsl(var(--muted-foreground)); font-size: 12px; } table.grid .bad { color: hsl(var(--destructive, 0 72% 45%)); font-weight: 600; }
  }
  .signin { max-width: 380px; margin: 12vh auto 0; } .signin .card { border-radius: 28px; padding: 8px 24px 24px; } .signin h1 { font-size: 24px; text-align: center; } .signin .sub { text-align: center; }
</style></head><body><main>${inner}</main></body></html>`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 8787);
  const host = process.env.BOOKS_BIND ?? (process.env.RENDER ? '0.0.0.0' : '127.0.0.1');
  createBooksServer({ startRuns: true }).listen(port, host, () => console.log(`Stax Books on http://${host}:${port} (mode ${loadSettings().mode})`));
}
