// The link to Xero. Reads go straight through. Every write goes through `guardedWrite`, which
// refuses unless BOOKS_MODE is live AND the organisation on the other end is proven to be the
// store's own (id, legal name and ABN). Prospect and Golden Grove are separate organisations:
// one link per store, never shared.
//
// Paths follow Xero's published API definition (github.com/XeroAPI/Xero-OpenAPI).

import { guardedWrite } from './guard.mjs';

const BASES = { accounting: 'https://api.xero.com/api.xro/2.0/', payroll: 'https://api.xero.com/payroll.xro/1.0/' };
const TOKEN_URL = 'https://identity.xero.com/connect/token';
const CONNECTIONS_URL = 'https://api.xero.com/connections';

/** Swap a refresh token for a new access token. Xero replaces the refresh token each time: save the new one. */
export async function refreshAccessToken({ clientId, clientSecret, refreshToken, fetcher = fetch, now = Date.now() }) {
  if (!clientId || !clientSecret || !refreshToken) throw new Error('Xero sign-in details are missing.');
  const response = await fetcher(TOKEN_URL, {
    method: 'POST',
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
 */
export function createXero({ store, tenantId, expected, getAccessToken, settings, audit, fetcher = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  if (!store || !tenantId) throw new Error('A Xero link needs a store and its organisation id.');

  async function call(method, url, { body, modifiedSince, tenant = true } = {}) {
    if (!url.startsWith('https://api.xero.com/')) throw new Error('Unexpected Xero address.');
    for (let attempt = 1; ; attempt += 1) {
      const headers = { authorization: `Bearer ${await getAccessToken()}`, accept: 'application/json' };
      if (tenant) headers['xero-tenant-id'] = tenantId;
      if (modifiedSince) headers['if-modified-since'] = new Date(modifiedSince).toUTCString();
      if (body !== undefined) headers['content-type'] = 'application/json';
      const response = await fetcher(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      if (response.status === 429 && attempt < 4) { await sleep(Math.min(Number(response.headers.get('retry-after')) || 5, 60) * 1000); continue; }
      if (response.status === 304) return null;
      if (!response.ok) { const error = new Error(`Xero answered ${response.status} for ${method} ${new URL(url).pathname}.`); error.status = response.status; throw error; }
      const text = await response.text();
      return text ? JSON.parse(text) : null;
    }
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
      const body = await get(api, path, { ...query, page }, options);
      const rows = body?.[key] ?? [];
      all.push(...rows);
      if (rows.length < 100) return all;
    }
    throw new Error(`Xero returned more ${key} than Books will read in one go.`);
  }

  /** Who is really on the other end. Used before every write. */
  async function identify() {
    const connections = await call('GET', CONNECTIONS_URL, { tenant: false });
    const linked = (connections ?? []).some((c) => c.tenantId === tenantId);
    const org = (await get('accounting', 'Organisation'))?.Organisations?.[0];
    return { tenantId: linked ? tenantId : null, legalName: org?.LegalName ?? null, abn: org?.TaxNumber ?? null, name: org?.Name ?? null, isDemo: Boolean(org?.IsDemoCompany) };
  }

  async function write({ action, api, method = 'POST', path, body, detail }) {
    if (!['POST', 'PUT'].includes(method)) throw new Error('Books only creates or updates in Xero. It never deletes.');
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
    bills: ({ modifiedSince } = {}) => pages('accounting', 'Invoices', 'Invoices', { where: 'Type=="ACCPAY"' }, { modifiedSince }),
    bankTransactions: ({ modifiedSince } = {}) => pages('accounting', 'BankTransactions', 'BankTransactions', {}, { modifiedSince }),
    payRuns: () => pages('payroll', 'PayRuns', 'PayRuns'),
    payRun: async (id) => (await get('payroll', `PayRuns/${encodeURIComponent(id)}`))?.PayRuns?.[0] ?? null,
    /** Post a draft pay run. Only after checkPayRun passes. Goes through the guard like every write. */
    postPayRun: (id, detail = {}) => write({ action: 'post-pay-run', api: 'payroll', path: `PayRuns/${encodeURIComponent(id)}`, body: [{ PayRunStatus: 'POSTED' }], detail: { payRunId: id, ...detail } }),
    write,
  };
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
        const value = Number(String(second?.Value ?? '').replace(/,/g, ''));
        if (accountId && Number.isFinite(value)) out.push({ section: section ?? '', name: String(first.Value ?? ''), accountId, cents: Math.round(value * 100) });
      }
    }
  };
  walk(body?.Reports?.[0]?.Rows, '');
  return out;
}
