// The scheduled run on the Books service: every so often, read what is new in each connected store mailbox,
// keep the results, and raise supplier queries through the write guard. Also keeps, on disk, which emails were
// handled and which queries have gone, so a restart never reads or sends anything twice.
// It reads the mailboxes with GET only. The one thing it can send is a supplier query, and only when Books is live.

import { DatabaseSync } from 'node:sqlite';
import { readInbox, rememberPrices, subjectSaysStatement, noAttachment } from './mailbox-invoices.mjs';
import { supplierQuery, sendSupplierQuery } from './mailbox-send.mjs';

const FIRST_LOOK_BACK_DAYS = 14;

/** What is kept about a result. Bank details printed on an invoice are never stored. */
function forKeeping(result) {
  const { invoice, ...rest } = result;
  return { ...rest, invoice: invoice ? { ...invoice, bank: invoice.bank ? '[printed on the invoice]' : null } : invoice ?? null };
}

/** Seen emails, sent queries and results, in one small database file (or in memory for tests). */
export function openInvoiceStore(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS mail_seen (key TEXT PRIMARY KEY, at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS mail_sent (key TEXT PRIMARY KEY, at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS invoice_results (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, store TEXT, kind TEXT NOT NULL, supplier_id TEXT, number TEXT,
      status TEXT, for_owner INTEGER NOT NULL, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS mail_strikes (key TEXT PRIMARY KEY, count INTEGER NOT NULL, first_at TEXT NOT NULL, last_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS one_offs (name TEXT PRIMARY KEY, at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS mail_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, summary TEXT NOT NULL);
  `);
  const set = (table) => {
    const has = db.prepare(`SELECT 1 FROM ${table} WHERE key = ?`), add = db.prepare(`INSERT OR IGNORE INTO ${table} (key, at) VALUES (?, ?)`);
    return { has: (key) => Boolean(has.get(key)), add: (key) => { add.run(key, new Date().toISOString()); } };
  };
  const insert = db.prepare('INSERT INTO invoice_results (at, store, kind, supplier_id, number, status, for_owner, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const rows = db.prepare('SELECT * FROM invoice_results ORDER BY id DESC LIMIT ?');
  const invoices = db.prepare("SELECT body FROM invoice_results WHERE kind = 'invoice'");
  const addRun = db.prepare('INSERT INTO mail_runs (at, summary) VALUES (?, ?)'), lastRun = db.prepare('SELECT * FROM mail_runs ORDER BY id DESC LIMIT 1');
  return {
    db, seen: set('mail_seen'), sent: set('mail_sent'),
    /** Emails that failed to be read: how often and since when, so one bad email is not paid for every 15 minutes for ever. */
    strikes: {
      get: (key) => { const r = db.prepare('SELECT count, first_at, last_at FROM mail_strikes WHERE key = ?').get(key); return r ? { count: r.count, firstAt: r.first_at, lastAt: r.last_at } : null; },
      add(key, at) { db.prepare('INSERT INTO mail_strikes (key, count, first_at, last_at) VALUES (?, 1, ?, ?) ON CONFLICT(key) DO UPDATE SET count = count + 1, last_at = excluded.last_at').run(key, at, at); return this.get(key); },
      clear: (key) => { db.prepare('DELETE FROM mail_strikes WHERE key = ?').run(key); },
    },
    save(result, at = new Date().toISOString()) {
      insert.run(at, result.store ?? result.message?.store ?? null, result.kind, result.supplier?.id ?? null, result.invoice?.number ?? null, result.bill?.status ?? null, result.forOwner ? 1 : 0, JSON.stringify(forKeeping(result)));
    },
    /**
     * One handled email: its results are stored and the email is marked seen together, or neither is. So a restart
     * in the middle of a run can never leave an email marked seen with its invoice thrown away.
     */
    keep(key, results, at = new Date().toISOString()) {
      db.exec('BEGIN');
      try { for (const result of results) this.save(result, at); this.seen.add(key); db.exec('COMMIT'); }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    /** Newest first. */
    list(limit = 200) { return rows.all(limit).map((r) => ({ id: r.id, at: r.at, ...JSON.parse(r.body) })); },
    /** Invoices already entered, for catching copies, and the orders already taken by a ready bill. */
    known() {
      const knownInvoices = [], usedOrderIds = new Set(), lastPrices = {};
      // Every file already read, by its fingerprint, so the same file arriving again is not read and paid for twice.
      const readFiles = new Map();
      for (const { body } of db.prepare("SELECT body FROM invoice_results WHERE body LIKE '%\"sha256\"%' ORDER BY id").all()) {
        const r = JSON.parse(body);
        if (r.file?.sha256 && !r.notRead && !readFiles.has(r.file.sha256)) readFiles.set(r.file.sha256, { kind: r.kind, number: r.invoice?.number ?? null, at: r.message?.receivedAt ?? null, mailbox: r.message?.mailbox ?? null });
      }
      for (const { body } of invoices.all()) {
        const r = JSON.parse(body);
        if (r.invoice?.number) knownInvoices.push({ supplierId: r.invoice.supplierId, number: r.invoice.number, date: r.invoice.date, totalCents: r.invoice.totalCents });
        if (r.order?.id && r.bill?.status === 'ready') usedOrderIds.add(r.order.id);
        rememberPrices(lastPrices, r);
      }
      return { knownInvoices, usedOrderIds, lastPrices, readFiles };
    },
    /**
     * The first real run (29 Nov 2026) wrote a whole inbox off as unreadable because the reader's request was rejected.
     * Forget those verdicts, and that their emails were seen, so they are read again. Returns how many were forgotten.
     */
    forgetRejectedReads() {
      const rows = db.prepare("SELECT id, body FROM invoice_results WHERE kind = 'unreadable'").all();
      const drop = db.prepare('DELETE FROM invoice_results WHERE id = ?'), unsee = db.prepare('DELETE FROM mail_seen WHERE key = ?');
      let n = 0;
      for (const row of rows) {
        const r = JSON.parse(row.body);
        if (r.summary !== 'The file could not be opened by the reader.') continue;
        drop.run(row.id); if (r.message?.mailbox && r.message?.id) unsee.run(`${r.message.mailbox}|${r.message.id}`); n += 1;
      }
      return n;
    },
    /** Statements were skipped unread until Books could read them (29 Nov 2026). Forget those, so they are read and compared. */
    forgetSkippedStatements() {
      const rows = db.prepare("SELECT id, body FROM invoice_results WHERE kind = 'not-an-invoice'").all();
      const drop = db.prepare('DELETE FROM invoice_results WHERE id = ?'), unsee = db.prepare('DELETE FROM mail_seen WHERE key = ?');
      let n = 0;
      for (const row of rows) {
        const r = JSON.parse(row.body);
        if (!r.notRead || !subjectSaysStatement(r.message?.subject)) continue;
        drop.run(row.id); if (r.message?.mailbox && r.message?.id) unsee.run(`${r.message.mailbox}|${r.message.id}`); n += 1;
      }
      return n;
    },
    /**
     * For when the confirmed payee list changes: invoices held only because a payee was not confirmed, or because of a
     * bank notice that could not be compared with anything, are forgotten so the next run reads and checks them again.
     * Costs one read each. Returns how many. `now` is passed in so the next run looks back far enough to meet them.
     */
    forgetWaitingOnPayees(now = Date.now()) {
      const WAITING = new Set(['supplier-not-confirmed', 'bank-change-notice', 'unknown-supplier', 'new-sender', 'no-order']);
      const rows = db.prepare("SELECT id, body FROM invoice_results WHERE kind = 'invoice'").all();
      const drop = db.prepare('DELETE FROM invoice_results WHERE id = ?'), unsee = db.prepare('DELETE FROM mail_seen WHERE key = ?');
      let n = 0, oldest = now;
      db.exec('BEGIN');
      try {
        for (const row of rows) {
          const r = JSON.parse(row.body);
          const codes = [...(r.check?.issues ?? []), ...(r.flags ?? [])].map((i) => i.code);
          if (r.bill?.status === 'ready' || !codes.some((c) => c === 'supplier-not-confirmed' || c === 'bank-change-notice') || !codes.every((c) => WAITING.has(c) || c === 'not-ordered' || c === 'no-account')) continue;
          drop.run(row.id); if (r.message?.mailbox && r.message?.id) unsee.run(`${r.message.mailbox}|${r.message.id}`); n += 1;
          const got = Date.parse(r.message?.receivedAt ?? ''); if (got && got < oldest) oldest = got;
        }
        if (n) addRun.run(new Date(now).toISOString(), JSON.stringify({ note: `${n} invoices forgotten to be checked again against the payee list`, readFrom: new Date(oldest - 86400000).toISOString() }));
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return n;
    },
    /**
     * Emails whose attachment raised a bank-details notice are forgotten whole (every result of that email), so they are
     * read again under the current rule: details that equal the confirmed payee's are not a notice. One read each.
     */
    forgetBankNotices(now = Date.now()) {
      const noticed = (r) => [...(r.check?.issues ?? []), ...(r.flags ?? [])].some((i) => i.code === 'bank-change-notice');
      return this.forgetEmails((r) => r.file && noticed(r), 'emails with a bank details notice forgotten to be read again', now);
    },
    /**
     * Questions put to the owner under older rules (a supplier known by its ABN called a stranger, a billing service
     * called a new sender, a photo called unreadable) are read again under the current ones. Never the urgent ones.
     */
    forgetOwnerQuestions(now = Date.now()) {
      return this.forgetEmails((r) => r.file && (r.kind === 'invoice' || r.kind === 'unreadable') && r.decision?.action === 'ask-owner' && !r.decision.urgent && !r.freezeSupplier,
        'emails with a question for the owner forgotten to be read again', now);
    },
    /** Documents written off as unreadable under stricter rules (one unclear row spoiled the whole document) are read again. */
    forgetUnreadable(now = Date.now()) {
      return this.forgetEmails((r) => r.file && r.kind === 'unreadable' && !r.gaveUp && !r.decision?.urgent, 'unreadable documents forgotten to be read again', now);
    },
    /** Forget every result of each email that has a result matching `pick`, and un-see the email. Returns how many emails. */
    forgetEmails(pick, note, now = Date.now()) {
      const rows = db.prepare('SELECT id, body FROM invoice_results').all().map((row) => ({ id: row.id, r: JSON.parse(row.body) }));
      const keyOf = (r) => (r.message?.mailbox && r.message?.id ? `${r.message.mailbox}|${r.message.id}` : null);
      const keys = new Set(rows.filter(({ r }) => keyOf(r) && pick(r)).map(({ r }) => keyOf(r)));
      if (!keys.size) return 0;
      const drop = db.prepare('DELETE FROM invoice_results WHERE id = ?'), unsee = db.prepare('DELETE FROM mail_seen WHERE key = ?');
      let oldest = now;
      db.exec('BEGIN');
      try {
        for (const { id, r } of rows) { if (!keys.has(keyOf(r))) continue; drop.run(id); const got = Date.parse(r.message?.receivedAt ?? ''); if (got && got < oldest) oldest = got; }
        for (const key of keys) unsee.run(key);
        // Never look back less far than the last run already meant to: two of these in a row must not hide each other's emails.
        const before = Date.parse(lastRun.get() ? JSON.parse(lastRun.get().summary).readFrom ?? '' : '') || Infinity;
        addRun.run(new Date(now).toISOString(), JSON.stringify({ note: `${keys.size} ${note}`, readFrom: new Date(Math.min(oldest - 86400000, before)).toISOString() }));
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return keys.size;
    },
    /** Do something once for this database, ever. Returns what `work` returned the first time, otherwise null. */
    once(name, work) {
      if (db.prepare('SELECT 1 FROM one_offs WHERE name = ?').get(name)) return null;
      const out = work();
      db.prepare('INSERT OR IGNORE INTO one_offs (name, at) VALUES (?, ?)').run(name, new Date().toISOString());
      return out;
    },
    recordRun(summary, at = new Date().toISOString()) { addRun.run(at, JSON.stringify(summary)); },
    lastRun() { const r = lastRun.get(); return r ? { at: r.at, ...JSON.parse(r.summary) } : null; },
  };
}

/**
 * @param {object} options
 *   mailboxes         the store mailboxes (from createMailbox); ones that are not connected are skipped
 *   reader            from createInvoiceReader; the run waits while it is off
 *   loadInvoiceBooks  async () => { suppliers, orders, limits } from Workforce and the payee list, or null while that link is not connected
 *   store             from openInvoiceStore
 *   audit, settings   the audit log and the Books settings (mode, paused)
 */
export function createInvoiceRun({ mailboxes, reader, loadInvoiceBooks, store, audit, settings, fetcher = fetch, now = () => Date.now(), linkReader = null }) {
  let running = false, timer = null;

  async function runOnce() {
    if (running) return { skipped: 'the last run is still going' };
    running = true;
    try {
      const connected = (mailboxes ?? []).filter((m) => m.status().connected);
      // Waiting is not a verdict: nothing is marked seen, so every email is still there when the missing piece arrives.
      const waiting = !connected.length ? 'no mailbox is connected' : !reader?.enabled ? 'invoice reading is not set up' : null;
      const books = waiting ? null : await loadInvoiceBooks();
      if (waiting || !books) {
        const summary = { skipped: waiting ?? 'the Workforce orders and suppliers are not connected' };
        store.recordRun(summary, new Date(now()).toISOString());
        return summary;
      }
      // The payee list was first filled (2 Dec 2026) before Books could check held invoices again, so that is done once here.
      const recheck = Object.values(books.suppliers ?? {}).some((s) => s.confirmed) || Object.keys(books.payeesByAbn ?? {}).length
        ? store.once?.('recheck-after-first-payee-fill', () => store.forgetWaitingOnPayees(now())) ?? 0 : 0;
      // Bank notices raised before statements were compared with the confirmed payee (3 Dec 2026) are read again once.
      store.once?.('reread-bank-notices-2026-12-03', () => store.forgetBankNotices(now()));
      store.once?.('reread-owner-questions-2026-12-03', () => store.forgetOwnerQuestions(now()));
      store.once?.('reread-unreadable-and-new-senders-2026-12-04', () => store.forgetUnreadable(now()) + store.forgetEmails((r) => r.file && r.kind === 'invoice' && !r.freezeSupplier && (r.flags ?? []).some((f) => f.code === 'new-sender'), 'invoices flagged as from a new sender forgotten to be read again', now()));
      // Invoices sent as a link were filed unread until Books could open the link (5 Dec 2026): read again once, now that it can.
      if (linkReader) store.once?.('reread-linked-invoices-2026-12-05', () => store.forgetEmails((r) => r.kind === 'ignored' && !r.file && noAttachment(r.message?.subject).linked === true, 'emails with an invoice behind a link forgotten to be read again', now()));
      // The first try met a page with no PDF and kept nothing about it; one more look, this time keeping the page's shape (hosts and paths only).
      if (linkReader) store.once?.('reread-linked-invoices-2026-12-05-shape', () => store.forgetEmails((r) => r.kind === 'ignored' && !r.file && r.linkTried && !r.linkSeen, 'linked invoices looked at again to see the page', now()));
      // The first looks followed the advertising link in the footer; look again and keep the shape of every link in the email.
      if (linkReader) store.once?.('reread-linked-invoices-2026-12-05-email-links', () => store.forgetEmails((r) => r.kind === 'ignored' && !r.file && r.linkTried && !r.linkSeen?.emailLinks, 'linked invoices looked at again for the right link', now()));
      // The invoice button's own site was allowed by the owner later the same day: the linked rows are read once more.
      if (linkReader) store.once?.('reread-linked-invoices-2026-12-05-tradehq', () => store.forgetEmails((r) => r.kind === 'ignored' && !r.file && (r.linkTried || noAttachment(r.message?.subject).linked === true), 'linked invoices read again through the invoice page', now()));
      // One more look at the invoice pages that held no PDF, keeping the shape of every address in the page.
      if (linkReader) store.once?.('reread-linked-invoices-2026-12-05-page-addresses', () => store.forgetEmails((r) => r.kind === 'ignored' && !r.file && r.linkTried && !r.linkSeen?.all, 'linked invoices looked at again for where the page keeps its PDF', now()));
      // The owner allowed Tradify's file store (5 Dec 2026): invoice pages that held no PDF are opened once more.
      if (linkReader) store.once?.('reread-linked-invoices-2026-12-05-file-store', () => store.forgetEmails((r) => r.kind === 'ignored' && !r.file && r.linkTried, 'linked invoices read again from the invoicing service\'s file store', now()));
      // Bank alarms raised on a single read are read again under the two-read rule: a real change is raised again, a misread digit is not.
      store.once?.('reread-bank-strays-2026-12-05', () => store.forgetEmails((r) => r.file && r.kind === 'invoice' && (r.check?.issues ?? []).some((i) => i.code === 'bank-details-changed'), 'invoices with a bank details alarm forgotten to be read twice', now()));
      // Bills held under rules mended the same day (a food line with no finer account, a known item added after the order) are read again once.
      store.once?.('reread-held-lines-2026-12-05', () => store.forgetEmails((r) => r.file && r.kind === 'invoice' && !r.freezeSupplier && !r.decision?.urgent && ((r.check?.issues ?? []).some((i) => i.code === 'not-ordered') || (r.bill?.lines ?? []).some((l) => l.account?.code && !(l.account.storeCodes ?? []).length)), 'invoices held on an unordered line or a missing account forgotten to be read again', now()));
      const forgotten = (store.forgetRejectedReads?.() ?? 0) + (store.forgetSkippedStatements?.() ?? 0);
      const { knownInvoices, usedOrderIds, lastPrices, readFiles } = store.known();
      const since = new Date((forgotten ? 0 : Date.parse(store.lastRun()?.readFrom ?? '')) || now() - FIRST_LOOK_BACK_DAYS * 86400000).toISOString().replace(/\.\d+Z$/, 'Z');
      const started = new Date(now()).toISOString();
      // Each email's results are kept the moment it is handled (store.keep), not at the end of the run: a run can take
      // many minutes, and a new release restarts the service in the middle of one.
      const out = await readInbox({ mailboxes: connected, reader, audit, settings, seen: store.seen, since, linkReader,
        keep: ({ key, found }) => store.keep(key, found, started), strikes: store.strikes, now,
        books: { ...books, lastPrices, readFiles, knownInvoices: [...(books.knownInvoices ?? []), ...knownInvoices], usedOrderIds: new Set([...(books.usedOrderIds ?? []), ...usedOrderIds]) } });
      let queries = 0, sent = 0;
      for (const result of out.results) {
        // One query that cannot be written or sent never stops the others.
        try {
          const { email } = supplierQuery(result, books.suppliers?.[result.supplier?.id]);
          const box = email && connected.find((m) => m.store === result.store);
          if (!email || !box) continue;
          queries += 1;
          const outcome = await sendSupplierQuery({ mailbox: box, email, store: result.store, settings, audit, sent: store.sent, fetcher });
          if (outcome.done) sent += 1;
        } catch (error) {
          audit?.record({ store: result.store ?? undefined, action: 'failed:supplier-query', mode: settings.mode, detail: { supplier: result.supplier?.name ?? null, number: result.invoice?.number ?? null, error: String(error?.message ?? error) } });
        }
      }
      // The next run looks again from a day before this one started: emails can land late, and "seen" stops repeats.
      const summary = { read: out.read, found: out.results.length, ready: out.results.filter((r) => r.bill?.status === 'ready').length,
        held: out.results.filter((r) => r.bill?.status === 'held' || r.kind === 'unreadable').length, forOwner: out.results.filter((r) => r.forOwner).length,
        supplierQueries: queries, sent, stopped: out.stopped,
        // A mailbox with more emails than one run lists: start the next run at the last one listed, so none is skipped.
        readFrom: out.stopped || out.waiting ? since : new Date(Math.min(now() - 86400000, Date.parse(out.more ?? '') || Infinity)).toISOString() };
      store.recordRun(summary, started);
      return summary;
    } finally { running = false; }
  }

  return {
    runOnce,
    /** Run now and then every `everyMinutes`. A failed run is logged and the next one still happens. */
    start({ everyMinutes = 15 } = {}) {
      const go = () => runOnce().catch((error) => { audit?.record({ action: 'failed:invoice-run', mode: settings.mode, detail: { error: String(error?.message ?? error) } }); });
      timer = setInterval(go, Math.max(1, everyMinutes) * 60000);
      timer.unref?.();
      go();
      return () => clearInterval(timer);
    },
    status: () => store.lastRun(),
  };
}
