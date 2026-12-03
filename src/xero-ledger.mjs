// One shared copy of each store's Xero records, so every page and job reads the same data instead of asking Xero again.
// The first read takes the whole window; after that Books asks Xero only for what changed since the last read
// (one call per kind when nothing did). Kept on the data disk, so a restart costs a handful of calls, not hundreds.
// Look-only. No bank details are kept: contacts stay in memory, and bank fields are dropped from everything else.

import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { xeroDay } from './xero.mjs';

const DAY = 86400000;
const KINDS = {
  money: { days: 400, id: 'BankTransactionID', read: (c, since) => c.bankTransactions({ modifiedSince: since }) },
  invoices: { days: 640, id: 'InvoiceID', read: (c, since) => c.allInvoices({ modifiedSince: since }) },
  creditNotes: { days: 640, id: 'CreditNoteID', read: (c, since) => c.creditNotes({ modifiedSince: since }) },
  journals: { days: 400, id: 'ManualJournalID', read: (c, since) => c.manualJournals({ modifiedSince: since }) },
  payments: { days: 400, id: 'PaymentID', read: (c, since) => c.payments({ modifiedSince: since }) },
};
const PRIVATE = /^(BankAccountNumber|BankAccountDetails|BatchPayments|TaxNumber)$/;
const scrub = (v) => {
  if (Array.isArray(v)) { for (const x of v) scrub(x); return v; }
  if (v && typeof v === 'object') for (const k of Object.keys(v)) { if (PRIVATE.test(k)) delete v[k]; else scrub(v[k]); }
  return v;
};

const ledgers = new Map();

/**
 * Wraps one store's Xero reader (from createXero) so its list reads come from the shared copy.
 * @param {object} client  from createXero
 * @param {object} o  { dir, tenantId, store, now, freshMs = 15 minutes, fullEveryDays = 14 }
 * A read the copy cannot serve (a date before its window, a fault in the top-up) goes to Xero as before.
 */
export function withLedger(client, { dir, tenantId, store, now = () => Date.now(), freshMs = 15 * 60000, fullEveryDays = 14 }) {
  if (!dir || !tenantId) return client;
  const key = `${dir}|${tenantId}`;
  const L = ledgers.get(key) ?? { kinds: {}, memo: {} };
  ledgers.set(key, L);
  const file = (kind) => `${dir}/xero-ledger-${store}-${kind}.json`;

  async function rows(kind) {
    const K = KINDS[kind], e = (L.kinds[kind] ??= { rows: null, syncAt: 0, fullAt: 0, pending: null });
    if (e.pending) await e.pending;
    else if (!e.rows || now() - e.syncAt > freshMs) {
      e.pending = (async () => {
        if (!e.rows) {
          try { const had = JSON.parse(await readFile(file(kind), 'utf8')); if (had.tenantId === tenantId) { e.rows = new Map(had.rows.map((r) => [r[K.id], r])); e.syncAt = had.syncAt; e.fullAt = had.fullAt; } } catch { /* nothing kept yet */ }
          if (e.rows && now() - e.syncAt <= freshMs) return;
        }
        const started = now(), full = !e.rows || now() - e.fullAt > fullEveryDays * DAY;
        const got = await K.read(client, new Date(full ? started - K.days * DAY : e.syncAt - 5 * 60000).toISOString());
        if (full) { e.rows = new Map(); e.fullAt = started; }
        for (const r of got) if (r?.[K.id]) e.rows.set(r[K.id], scrub(r));
        e.syncAt = started;
        if (full || got.length) {
          try { await mkdir(dir, { recursive: true }); await writeFile(`${file(kind)}.tmp`, JSON.stringify({ tenantId, syncAt: e.syncAt, fullAt: e.fullAt, rows: [...e.rows.values()] })); await rename(`${file(kind)}.tmp`, file(kind)); } catch { /* the copy still serves from memory */ }
        }
      })().then(() => { e.lastError = null; }, (error) => { e.lastError = String(error?.message ?? error).slice(0, 200); throw error; }).finally(() => { e.pending = null; });
      await e.pending;
    }
    return { list: [...e.rows.values()], from: new Date(e.fullAt - (K.days - 2) * DAY).toISOString().slice(0, 10) };
  }
  const dayOf = (d) => xeroDay(d.DateString ?? d.Date);
  // From the copy when it covers the dates asked for; from Xero itself otherwise. Xero's daily limit is never worked around.
  const served = (kind, raw, pick) => async (o = {}) => {
    if (o.modifiedSince && kind !== 'bills') return raw(o);
    try {
      const { list, from } = await rows(kind === 'bills' ? 'invoices' : kind);
      if (kind === 'bills') { if (!o.modifiedSince || new Date(o.modifiedSince).toISOString().slice(0, 10) < from) return raw(o); const since = new Date(o.modifiedSince).getTime(); return list.filter((d) => { if (d.Type !== 'ACCPAY') return false; const at = Number(/\((\d+)/.exec(String(d.UpdatedDateUTC ?? ''))?.[1]); return !at || at >= since; }); }
      if (!o.from || o.from < from) return raw(o);
      return list.filter((d) => { const day = dayOf(d); return day && day >= o.from && pick(d); });
    } catch (error) { if (error?.dailyLimit) throw error; return raw(o); }
  };
  const memo = (name, raw) => async () => {
    const m = L.memo[name];
    if (m && now() - m.at < freshMs) return m.value;
    const value = await raw();
    L.memo[name] = { at: now(), value };
    return value;
  };
  return {
    ...client,
    moneyInAndOut: served('money', client.moneyInAndOut, () => true),
    invoices: served('invoices', client.invoices, (d) => d.Status === 'AUTHORISED' || d.Status === 'PAID'),
    bills: served('bills', client.bills),
    creditNotes: served('creditNotes', client.creditNotes, () => true),
    manualJournals: served('journals', client.manualJournals, () => true),
    payments: served('payments', client.payments, () => true),
    contacts: memo('contacts', client.contacts),
    accounts: memo('accounts', client.accounts),
    taxRates: memo('taxRates', client.taxRates),
    organisation: memo('organisation', client.organisation),
  };
}

/** How full and how fresh the shared copy is for one store, for the health read. Counts and times only. */
export function ledgerHealth({ dir, tenantId }) {
  const L = ledgers.get(`${dir}|${tenantId}`);
  return L ? Object.fromEntries(Object.entries(L.kinds).map(([kind, e]) => [kind, { rows: e.rows?.size ?? null, syncAt: e.syncAt ? new Date(e.syncAt).toISOString() : null, fullAt: e.fullAt ? new Date(e.fullAt).toISOString() : null, reading: Boolean(e.pending), lastError: e.lastError ?? null }])) : null;
}
