// Reads the suppliers, catalogue prices and placed orders from Workforce's look-only Books feed
// (GET /api/books/feed in StaxBurgerCo/stax, server/books-feed.mjs). GET only. Change both sides or neither.
// The feed has no bank details: "confirmed" and the bank details come only from Books' own payee list.

import { fromWorkforce } from './invoice-reader-workforce.mjs';

export const WORKFORCE_FEED_SCHEMA = 'stax-books-suppliers-orders';

/** The feed as Workforce sent it, checked for shape. */
export async function fetchWorkforceFeed({ baseUrl, token, from, fetcher = fetch }) {
  const base = new URL(baseUrl);
  if (base.protocol !== 'https:') throw new Error('The Workforce address must be https.');
  if (typeof token !== 'string' || token.length < 32) throw new Error('The Workforce feed key is missing.');
  if (from != null && !/^\d{4}-\d{2}-\d{2}$/.test(from)) throw new Error('from must be YYYY-MM-DD');
  const url = new URL(`${base.pathname.replace(/\/$/, '')}/api/books/feed${from ? `?from=${from}` : ''}`, base);
  const response = await fetcher(url.href, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(30000), headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
  if (!response.ok) { const error = new Error(`Workforce answered ${response.status} for suppliers and orders.`); error.status = response.status; throw error; }
  const feed = await response.json();
  if (feed.schema !== WORKFORCE_FEED_SCHEMA || feed.version !== 1 || !Array.isArray(feed.suppliers) || !Array.isArray(feed.orders)) throw new Error('Not a Workforce feed this version understands.');
  return feed;
}

/**
 * The feed in the shapes the invoice matcher uses.
 * @param {object} feed    from fetchWorkforceFeed
 * @param {object} payees  Books' confirmed payee list: { [supplierId]: { confirmed, bank } }
 * @returns {{ suppliers: object, orders: Array }}
 */
export function feedToBooks(feed, payees = {}) {
  return fromWorkforce({
    suppliers: Object.fromEntries(feed.suppliers.map(({ id, ...s }) => [id, s])),
    orders: feed.orders.map((o) => ({ ...o, deliveryReview: o.received ? { lines: o.received.lines } : null })),
  }, payees);
}

/** For createInvoiceRun: returns null (the run waits) while the feed is not set up or not answering. */
export function workforceBooksLoader({ baseUrl, token, payees = () => ({}), limits = () => ({}), catalogueTrusted = () => false, fetcher = fetch, onError = () => {} }) {
  return async () => {
    if (!baseUrl || !token) return null;
    try {
      const list = await payees();
      // Payees Stax pays but never orders from in Workforce (services, a few stock suppliers) are keyed "abn:<11 digits>".
      const payeesByAbn = Object.fromEntries(Object.entries(list ?? {}).filter(([key]) => /^abn:\d{11}$/.test(key)).map(([key, p]) => [key.slice(4), { confirmed: p?.confirmed === true, bank: p?.bank ?? null }]));
      return { ...feedToBooks(await fetchWorkforceFeed({ baseUrl, token, fetcher }), list), payeesByAbn, limits: await limits(), catalogueTrusted: (await catalogueTrusted()) === true };
    }
    catch (error) { onError(error); return null; }
  };
}
