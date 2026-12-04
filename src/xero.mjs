// The link to Xero. Reads go straight through. A link is read-only unless it is made with
// `readOnly: false`; a read-only link never sends anything but GET. Every write goes through
// `guardedWrite`, which refuses unless BOOKS_MODE is live AND the organisation on the other end
// is proven to be the store's own (id, legal name and ABN). Prospect and Golden Grove are separate organisations:
// one link per store, never shared.
//
// Paths follow Xero's published API definition (github.com/XeroAPI/Xero-OpenAPI).

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { guardedWrite } from './guard.mjs';

const BASES = { accounting: 'https://api.xero.com/api.xro/2.0/', payroll: 'https://api.xero.com/payroll.xro/1.0/' };
const TOKEN_URL = 'https://identity.xero.com/connect/token';
const CONNECTIONS_URL = 'https://api.xero.com/connections';

/** Swap a refresh token for a new access token. Xero replaces the refresh token each time: save the new one. */
export async function refreshAccessToken({ clientId, clientSecret, refreshToken, fetcher = fetch, now = Date.now() }) {
  if (!clientId || !clientSecret || !refreshToken) throw new Error('Xero sign-in details are missing.');
  const response = await fetcher(TOKEN_URL, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }).toString(),
  });
  if (!response.ok) throw new Error(`Xero would not renew the sign-in (${response.status}). It needs connecting again.`);
  const body = await response.json();
  if (!body.access_token || !body.refresh_token) throw new Error('Xero returned an incomplete sign-in.');
  return { accessToken: body.access_token, refreshToken: body.refresh_token, expiresAt: now + (Number(body.expires_in) || 1800) * 1000 };
}

/**
 * @param {object} o
 * @param {string} o.store            'prospect' | 'grove'
 * @param {string} o.tenantId         the Xero organisation this link is for
 * @param {object} o.expected         { legalName, abn } as Zaynn confirmed them for this store
 * @param {Function} o.getAccessToken async () => string
 * @param {object} o.settings         from loadSettings
 * @param {object} o.audit            from openAudit
 * @param {boolean} [o.readOnly]      true unless said otherwise: the link can only look
 */
// Xero allows each organisation 60 calls a minute and 5,000 a day. Once the day's allowance is gone, no call is made until it is back.
const dayLimitUntil = new Map();
// The day's limit outlives a restart: kept in a small file (times only) once the service says where.
let limitFile = null;
export function keepXeroLimits(file) {
  limitFile = file;
  try { for (const [tenant, until] of Object.entries(JSON.parse(readFileSync(file, 'utf8')))) if (until > Date.now()) dayLimitUntil.set(tenant, until); } catch { /* nothing kept */ }
  // What Xero last said was left today is kept too, so the guard that stops a page spending the last calls still knows after a restart
  // (4 Dec 2026: after a deploy the count was unknown and a page read took Golden Grove's last 8 calls). A count older than a day is dropped.
  try { for (const [tenant, h] of Object.entries(JSON.parse(readFileSync(`${file}.left`, 'utf8')))) if (Number.isInteger(h?.dayRemaining) && Date.parse(h.at) > Date.now() - 86400000 && !seen.has(tenant)) seen.set(tenant, { dayRemaining: h.dayRemaining, minuteRemaining: null, at: h.at, kept: true }); } catch { /* nothing kept */ }
}
const saveLimits = () => { if (!limitFile) return; try { mkdirSync(dirname(limitFile), { recursive: true }); writeFileSync(limitFile, JSON.stringify(Object.fromEntries(dayLimitUntil))); } catch { /* still held in memory */ } };
const saveLeft = () => { if (!limitFile) return; try { writeFileSync(`${limitFile}.left`, JSON.stringify(Object.fromEntries([...seen].filter(([, h]) => Number.isInteger(h?.dayRemaining)).map(([t, h]) => [t, { dayRemaining: h.dayRemaining, at: h.at ?? new Date().toISOString() }])))); } catch { /* still held in memory */ } };
/** Calls left today for one organisation as Xero last reported it, or null when not yet known. */
export function xeroCallsLeft(tenantId) { return dayLimitUntil.get(tenantId) > Date.now() ? 0 : seen.get(tenantId)?.dayRemaining ?? null; }
// What Xero last said about each organisation's allowance, and the last refusal, for the health read. No figures from the books.
const seen = new Map();
/** { dayRemaining, minuteRemaining, at, dayLimitUntil, lastError: { path, status, at } } for one organisation, or null. */
export function xeroHealth(tenantId) { const h = seen.get(tenantId); return h || dayLimitUntil.get(tenantId) ? { ...(h ?? {}), dayLimitUntil: dayLimitUntil.get(tenantId) > Date.now() ? new Date(dayLimitUntil.get(tenantId)).toISOString() : null } : null; }

export function createXero({ store, tenantId, expected, getAccessToken, settings, audit, readOnly = true, job = 'other', fetcher = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  if (!store || !tenantId) throw new Error('A Xero link needs a store and its organisation id.');

  async function call(method, url, { body, modifiedSince, tenant = true } = {}) {
    if (!url.startsWith('https://api.xero.com/')) throw new Error('Unexpected Xero address.');
    if (readOnly && method !== 'GET') throw new Error('This Xero link is read-only.');
    const stopped = tenant ? dayLimitUntil.get(tenantId) : null;
    if (stopped && stopped > Date.now()) throw dailyLimit(stopped);
    for (let attempt = 1; ; attempt += 1) {
      const headers = { authorization: `Bearer ${await getAccessToken()}`, accept: 'application/json' };
      if (tenant) headers['xero-tenant-id'] = tenantId;
      if (modifiedSince) headers['if-modified-since'] = new Date(modifiedSince).toUTCString();
      if (body !== undefined) headers['content-type'] = 'application/json';
      const response = await fetcher(url, { method, headers, redirect: 'error', signal: AbortSignal.timeout(60000), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      if (tenant) {
        const h = seen.get(tenantId) ?? {}, n = (name) => { const v = response.headers.get(name); return v === null || v === '' || Number.isNaN(Number(v)) ? undefined : Number(v); };
        (h.calls ??= {})[job] = (h.calls[job] ?? 0) + 1;
        h.dayRemaining = n('x-daylimit-remaining') ?? h.dayRemaining; h.minuteRemaining = n('x-minlimit-remaining') ?? h.minuteRemaining; h.at = new Date().toISOString();
        if (!response.ok && response.status !== 304) h.lastError = { path: new URL(url).pathname, status: response.status, problem: response.headers.get('x-rate-limit-problem') ?? undefined, at: h.at };
        seen.set(tenantId, h); saveLeft();
      }
      if (response.status === 429) {
        const wait = Number(response.headers.get('retry-after')) || 5;
        if (/day/i.test(response.headers.get('x-rate-limit-problem') ?? '') || wait > 120) { const until = Date.now() + wait * 1000; if (tenant) { dayLimitUntil.set(tenantId, until); saveLimits(); } throw dailyLimit(until); }
        if (attempt < 7) { await sleep(Math.min(wait, 60) * 1000); continue; }
      }
      if (response.status === 304) return null;
      if (!response.ok) {
        const error = new Error(`Xero answered ${response.status} for ${method} ${new URL(url).pathname}.`);
        error.status = response.status;
        // A new Xero app is given each permission one by one; a missing one answers 401 or 403 with insufficient_scope.
        error.notAllowed = response.status === 403 || /insufficient_scope/i.test(response.headers.get('www-authenticate') ?? '');
        throw error;
      }
      const text = await response.text();
      return text ? JSON.parse(text) : null;
    }
  }
  function dailyLimit(until) {
    const error = new Error(`Xero's daily allowance of calls for this store is used up. It comes back at about ${new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Adelaide', hour: 'numeric', minute: '2-digit' }).format(new Date(until))}.`);
    error.status = 429; error.dailyLimit = true; error.until = until;
    return error;
  }
  const url = (api, path, query) => {
    const u = new URL(path, BASES[api]);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    return u.href;
  };
  const get = (api, path, query, options) => call('GET', url(api, path, query), options);

  async function pages(api, path, key, query = {}, options) {
    const all = [];
    for (let page = 1; page <= 200; page += 1) {
      // The accounting lists give up to 1,000 a page when asked, a tenth of the calls. Payroll gives 100.
      const body = await get(api, path, api === 'accounting' ? { ...query, pageSize: 1000, page } : { ...query, page }, options);
      const rows = body?.[key] ?? [];
      all.push(...rows);
      const last = Number(body?.pagination?.pageCount);
      if (rows.length < 100 || (last >= 1 && page >= last)) return all;
    }
    throw new Error(`Xero returned more ${key} than Books will read in one go.`);
  }

  /** Who is really on the other end. Used before every write. */
  async function identify() {
    const connections = await call('GET', CONNECTIONS_URL, { tenant: false });
    const linked = (connections ?? []).some((c) => c.tenantId === tenantId);
    const org = (await get('accounting', 'Organisation'))?.Organisations?.[0];
    return { tenantId: linked ? tenantId : null, legalName: org?.LegalName ?? null, abn: org?.TaxNumber || org?.RegistrationNumber || null, name: org?.Name ?? null, isDemo: Boolean(org?.IsDemoCompany) };
  }

  async function write({ action, api, method = 'POST', path, body, detail }) {
    if (!['POST', 'PUT'].includes(method)) throw new Error('Books only creates or updates in Xero. It never deletes.');
    if (readOnly) {
      audit.record({ store, action: `would:${action}`, mode: settings.mode, detail: { ...detail, notDone: 'this Xero link is read-only' } });
      return { done: false, reason: 'this Xero link is read-only' };
    }
    const actual = await identify();
    return guardedWrite({
      settings, audit, store, kind: 'xero', action, detail,
      tenant: { expected: { tenantId, ...expected }, actual },
      run: () => call(method, url(api, path), { body }),
    });
  }

  return {
    store, identify,
    organisation: async () => (await get('accounting', 'Organisation'))?.Organisations?.[0] ?? null,
    accounts: async () => (await get('accounting', 'Accounts'))?.Accounts ?? [],
    taxRates: async () => (await get('accounting', 'TaxRates'))?.TaxRates ?? [],
    trackingCategories: async () => (await get('accounting', 'TrackingCategories'))?.TrackingCategories ?? [],
    profitAndLoss: async ({ from, to }) => reportRows(await get('accounting', 'Reports/ProfitAndLoss', { fromDate: from, toDate: to, standardLayout: true })),
    /** The same report with Xero's own summary lines beside the account rows, so a sum can be proven against them. */
    profitAndLossWithTotals: async ({ from, to }) => { const body = await get('accounting', 'Reports/ProfitAndLoss', { fromDate: from, toDate: to, standardLayout: true }); return { rows: reportRows(body), totals: reportTotals(body) }; },
    /**
     * The profit and loss for each whole month, one request per month so every figure is Xero's own
     * for exactly that month. `months` are 'YYYY-MM'. Returns [{ month, rows, totals }].
     */
    profitAndLossByMonth: async (months) => {
      const out = [];
      for (const month of months) {
        const { from, to } = monthRange(month);
        const body = await get('accounting', 'Reports/ProfitAndLoss', { fromDate: from, toDate: to, standardLayout: true });
        out.push({ month, rows: reportRows(body), totals: reportTotals(body) });
      }
      return out;
    },
    trialBalance: async ({ date }) => { const body = await get('accounting', 'Reports/TrialBalance', { date }); return { rows: trialBalanceRows(body) }; },
    /** Approved and paid bills and sales invoices with their lines, from a date ('YYYY-MM-DD'). Drafts are left out: they are not in the books yet. */
    invoices: ({ from, modifiedSince } = {}) => pages('accounting', 'Invoices', 'Invoices', { where: from ? `Date>=${xeroDate(from)}` : undefined, Statuses: 'AUTHORISED,PAID' }, { modifiedSince }),
    /** Spend and receive money with their lines, from a date. */
    moneyInAndOut: ({ from, modifiedSince } = {}) => pages('accounting', 'BankTransactions', 'BankTransactions', { where: from ? `Date>=${xeroDate(from)}` : undefined }, { modifiedSince }),
    /** Supplier and customer credit notes with their lines, from a date. Voided and deleted ones are left out by documentLines. */
    creditNotes: ({ from, modifiedSince } = {}) => pages('accounting', 'CreditNotes', 'CreditNotes', { where: from ? `Date>=${xeroDate(from)}` : undefined }, { modifiedSince }),
    /** Every contact (suppliers and customers), for their default accounts and tax codes. */
    contacts: () => pages('accounting', 'Contacts', 'Contacts'),
    manualJournals: ({ from, modifiedSince } = {}) => pages('accounting', 'ManualJournals', 'ManualJournals', { where: from ? `Date>=${xeroDate(from)}` : undefined }, { modifiedSince }),
    /** Everything Xero holds that has not been matched to a bank statement line. */
    unreconciled: async () => ({
      moneyInAndOut: await pages('accounting', 'BankTransactions', 'BankTransactions', { where: 'IsReconciled==false&&Status=="AUTHORISED"' }),
      payments: await pages('accounting', 'Payments', 'Payments', { where: 'IsReconciled==false&&Status=="AUTHORISED"' }),
      transfers: ((await get('accounting', 'BankTransfers'))?.BankTransfers ?? []).filter((t) => t.FromIsReconciled === false || t.ToIsReconciled === false),
    }),
    bills: ({ modifiedSince } = {}) => pages('accounting', 'Invoices', 'Invoices', { where: 'Type=="ACCPAY"' }, { modifiedSince }),
    /** Payments made against bills and sales, from a date: for a cash-basis activity statement. */
    payments: ({ from, modifiedSince } = {}) => pages('accounting', 'Payments', 'Payments', { where: from ? `Date>=${xeroDate(from)}` : undefined }, { modifiedSince }),
    /** Every invoice and bill of any status changed since a time: for the shared copy (src/xero-ledger.mjs). */
    allInvoices: ({ modifiedSince } = {}) => pages('accounting', 'Invoices', 'Invoices', {}, { modifiedSince }),
    /** Xero's own notes on one bill: who made it, who approved it, and when. */
    billHistory: async (id) => (await get('accounting', `Invoices/${encodeURIComponent(id)}/History`))?.HistoryRecords ?? [],
    bankTransactions: ({ modifiedSince } = {}) => pages('accounting', 'BankTransactions', 'BankTransactions', {}, { modifiedSince }),
    payRuns: () => pages('payroll', 'PayRuns', 'PayRuns'),
    payRun: async (id) => (await get('payroll', `PayRuns/${encodeURIComponent(id)}`))?.PayRuns?.[0] ?? null,
    // Look-only payroll reads for the pay run checks, super and leave (src/payroll-run.mjs).
    payslip: async (id) => (await get('payroll', `Payslip/${encodeURIComponent(id)}`))?.Payslip ?? null,
    payrollEmployees: () => pages('payroll', 'Employees', 'Employees'),
    payrollEmployee: async (id) => (await get('payroll', `Employees/${encodeURIComponent(id)}`))?.Employees?.[0] ?? null,
    payItems: async () => (await get('payroll', 'PayItems'))?.PayItems ?? {},
    payrollSettings: async () => (await get('payroll', 'Settings'))?.Settings ?? {},
    /** Post a draft pay run. Only after checkPayRun passes. Goes through the guard like every write. */
    postPayRun: (id, detail = {}) => write({ action: 'post-pay-run', api: 'payroll', path: `PayRuns/${encodeURIComponent(id)}`, body: [{ PayRunStatus: 'POSTED' }], detail: { payRunId: id, ...detail } }),
    /** Enter a supplier bill as a draft. The payload comes from xeroBillFor (src/bill-entry.mjs). Goes through the guard like every write. */
    createBill: (payload, detail = {}) => write({ action: 'enter-bill', api: 'accounting', method: 'POST', path: 'Invoices', body: { Invoices: [payload] }, detail }),
    write,
  };
}

const xeroDate = (iso) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso); if (!m) throw new Error(`Not a date: ${iso}`); return `DateTime(${Number(m[1])},${Number(m[2])},${Number(m[3])})`; };

/** First and last day of a 'YYYY-MM' month. */
export function monthRange(month) {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) throw new Error(`Not a month: ${month}`);
  const last = new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
}

/** The `count` whole months that finished before `today` ('YYYY-MM-DD'), oldest first. */
export function lastWholeMonths(today, count = 12) {
  const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(today);
  if (!m) throw new Error(`Not a date: ${today}`);
  const out = [];
  for (let i = count; i >= 1; i -= 1) { const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 - i, 1)); out.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`); }
  return out;
}

/** Xero writes dates as /Date(1550793549392+0000)/ or as text. Returns 'YYYY-MM-DD' or null. */
export function xeroDay(value) {
  if (!value) return null;
  const ms = /\/Date\((-?\d+)/.exec(String(value));
  if (ms) return new Date(Number(ms[1])).toISOString().slice(0, 10);
  const text = /^(\d{4}-\d{2}-\d{2})/.exec(String(value));
  return text ? text[1] : null;
}

/** Exact cents from a figure in a Xero report or document ('1,234.50', '(12.00)', 12.3). Null when it is not a figure. */
export function figureCents(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value * 100) : null;
  const m = /^(\()?(-)?(\d+)(?:\.(\d+))?\)?$/.exec(String(value ?? '').trim().replace(/[$,\s]/g, ''));
  if (!m) return null;
  if ((m[4] ?? '').length > 2 && /[1-9]/.test(m[4].slice(2))) return Math.round(Number(`${m[3]}.${m[4]}`) * 100) * (m[1] || m[2] ? -1 : 1);
  const cents = Number(m[3]) * 100 + Number((m[4] ?? '').slice(0, 2).padEnd(2, '0'));
  return m[1] || m[2] ? -cents : cents;
}

/** The totals Xero prints on a report (Gross Profit, Net Profit, Total Income ...), as { label: cents }. */
export function reportTotals(body) {
  const out = {};
  const walk = (rows) => {
    for (const row of rows ?? []) {
      if (row.RowType === 'Section') walk(row.Rows);
      else if (row.RowType === 'SummaryRow' || (row.RowType === 'Row' && !(row.Cells?.[0]?.Attributes ?? []).some((a) => a.Id === 'account'))) {
        const cents = figureCents(row.Cells?.[1]?.Value);
        const name = String(row.Cells?.[0]?.Value ?? '').trim();
        if (name && cents !== null) out[name] = cents;
      }
    }
  };
  walk(body?.Reports?.[0]?.Rows);
  return out;
}

/** Trial balance rows: [{ section, name, accountId, debitCents, creditCents }] for the period to date columns. */
export function trialBalanceRows(body) {
  const out = [];
  for (const section of body?.Reports?.[0]?.Rows ?? []) {
    if (section.RowType !== 'Section') continue;
    for (const row of section.Rows ?? []) {
      const [first, , , debit, credit] = row.Cells ?? [];
      const accountId = first?.Attributes?.find((a) => a.Id === 'account')?.Value ?? null;
      if (row.RowType === 'Row' && accountId) out.push({ section: section.Title ?? '', name: String(first.Value ?? ''), accountId, debitCents: figureCents(debit?.Value) ?? 0, creditCents: figureCents(credit?.Value) ?? 0 });
    }
  }
  return out;
}

/** Flatten a Xero report into rows: [{ section, name, accountId, cents }]. Totals and headings are left out. */
export function reportRows(body) {
  const out = [];
  const walk = (rows, section) => {
    for (const row of rows ?? []) {
      if (row.RowType === 'Section') walk(row.Rows, row.Title || section);
      else if (row.RowType === 'Row') {
        const [first, second] = row.Cells ?? [];
        const accountId = first?.Attributes?.find((a) => a.Id === 'account')?.Value ?? null;
        const cents = figureCents(second?.Value);
        if (accountId && cents !== null) out.push({ section: section ?? '', name: String(first.Value ?? ''), accountId, cents });
      }
    }
  };
  walk(body?.Reports?.[0]?.Rows, '');
  return out;
}
