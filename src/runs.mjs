// The two jobs the Books service runs by itself, and what each is waiting on:
//   - the supplier invoice run (every 15 minutes): reads the connected store mailboxes, matches each invoice to its
//     Workforce order and the confirmed payee list, and raises supplier queries through the write guard;
//   - the till close pull (at start, then every few hours): reads the last nights' closes from Kitchen and keeps them.
// Both only read. Neither starts until its settings exist, and each says in plain words what is missing.

import { createInvoiceRun, openInvoiceStore } from './mailbox-run.mjs';
import { createInvoiceReader } from './invoice-reader.mjs';
import { workforceBooksLoader } from './workforce-feed.mjs';
import { fetchCloseFeed } from './kitchen-feed.mjs';
import { createCloseStore } from './close-store.mjs';
import { addDays, pullCloses } from './nightly-close.mjs';
import { payrollJobFromEnv } from './payroll-run.mjs';
import { readFile } from 'node:fs/promises';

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
export function createRuns({ env = process.env, mail = null, xero = null, payees = null, audit, settings, fetcher = fetch, now = () => Date.now() }) {
  const dataDir = env.BOOKS_DATA_DIR ?? './private';
  const last = { feedError: null, closes: null, closesError: null };

  // Supplier invoices. The Workforce price list is not trusted (Zaynn, 28 Nov 2026), so catalogueTrusted stays off.
  const limits = () => ({ perBillCents: wholeCents(env.BOOKS_PER_BILL_CAP_CENTS, 150000), extraChargeCents: wholeCents(env.BOOKS_EXTRA_CHARGE_CENTS, 0), priceToleranceCents: 0 });
  const feedSet = Boolean(env.BOOKS_WORKFORCE_URL && env.BOOKS_WORKFORCE_FEED_TOKEN);
  const loadInvoiceBooks = workforceBooksLoader({ baseUrl: env.BOOKS_WORKFORCE_URL, token: env.BOOKS_WORKFORCE_FEED_TOKEN, payees: () => payees?.forChecks() ?? {}, limits, fetcher,
    onError: (error) => { last.feedError = String(error?.message ?? error); } });
  const reader = createInvoiceReader({ apiKey: env.ANTHROPIC_API_KEY ?? '', fetcher });
  const invoiceStore = mail ? openInvoiceStore(env.BOOKS_INVOICE_DB ?? `${dataDir}/invoices.sqlite`) : null;
  const invoices = mail ? createInvoiceRun({ mailboxes: Object.values(mail), reader, store: invoiceStore, audit, settings, fetcher, now,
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

  // Payroll: checks the draft pay run against Workforce, tracks super and leave. Posting stays off unless
  // BOOKS_PAYRUN_POST says otherwise, and even then goes through the write guard. See docs/payroll.md.
  const payroll = payrollJobFromEnv({ env, xeroLink: xero, audit, settings, fetcher, now });

  return {
    invoices, closes, payroll,
    /** What Books has really read, for the dashboard (src/live-snapshot.mjs). No bank details are in any of it. */
    async liveData() {
      const today = env.BOOKS_TODAY ?? adelaideToday(now());
      const closesBy = {};
      for (const site of SITES) closesBy[site] = closeStore ? (await closeStore.all(site)).map((c) => c.feed) : [];
      let pay = null;
      try { pay = JSON.parse(await readFile(`${dataDir}/payroll.json`, 'utf8')); } catch { /* no pay run checked yet */ }
      return { today, closes: closesBy, invoiceResults: invoiceStore?.list(300) ?? [], payroll: pay };
    },
    /** After the confirmed payee list changes: invoices held only for that are read again on the next run. Returns how many. */
    payeesChanged: () => invoiceStore?.forgetWaitingOnPayees?.() ?? 0,
    /** What the invoice run has read so far, newest first. Bank details are never stored. */
    invoiceResults: (limit = 100) => invoiceStore?.list(limit) ?? [],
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
      const stopPayroll = payroll.start({ everyMinutes: 30 });
      if (typeof stopPayroll === 'function') stops.push(stopPayroll);
      return () => stops.forEach((stop) => stop());
    },
    /** One line per job for the Connections page. */
    status() {
      const run = invoices?.status() ?? null;
      const invoiceLine = !mail ? ['waiting', 'The accounts mailboxes are not set up yet.']
        : !Object.values(mail).some((m) => m.status().connected) ? ['waiting', 'No mailbox is connected yet.']
        : !reader.enabled ? ['waiting', 'Invoice reading is not set up yet.']
        : !feedSet ? ['waiting', 'The Workforce orders and suppliers link is not set up yet.']
        : last.feedError ? ['failed', `Workforce did not answer: ${last.feedError}`]
        : !run ? ['running', 'First read has not finished yet.']
        : run.skipped ? ['waiting', `Waiting: ${run.skipped}.`]
        : run.stopped ? ['failed', `The last read stopped early: ${String(run.stopped).slice(0, 300)}`]
        : ['running', `Last read found ${run.found} invoice${run.found === 1 ? '' : 's'}: ${run.ready} ready, ${run.held} held, ${run.supplierQueries} supplier quer${run.supplierQueries === 1 ? 'y' : 'ies'} (${run.sent} sent).`];
      const closeLine = !closesSet ? ['waiting', 'The Kitchen feed is not set up yet.']
        : last.closesError ? ['failed', `Could not read the closes: ${last.closesError}`]
        : !last.closes ? ['running', 'First read has not finished yet.']
        : last.closes.failed ? ['failed', `${last.closes.failed} of ${last.closes.read + last.closes.failed} store-days could not be read. ${last.closes.firstFailure ?? ''}`.trim()]
        : ['running', `Last read ${last.closes.read} store-days${last.closes.changed ? `, ${last.closes.changed} changed since the read before` : ''}.`];
      return [
        { name: 'Supplier invoices', every: 'Every 15 minutes', state: invoiceLine[0], detail: invoiceLine[1], at: run?.at ?? null },
        { name: 'Nightly till closes', every: 'Every 3 hours', state: closeLine[0], detail: closeLine[1], at: last.closes?.at ?? null },
        payroll.status(),
      ];
    },
  };
}
