// Reads the nightly till close for one store and day from Kitchen's read-only Books feed.
// GET only. Kitchen holds the Lightspeed connection; Books never talks to Lightspeed itself.

import { closeToRows } from './lightspeed-close.mjs';

// The feed answer as Kitchen sent it (checked for store and day). Keep this one: it is what gets stored.
export async function fetchCloseFeed({ baseUrl, token, site, date, fetcher = fetch }) {
  const base = new URL(baseUrl);
  if (base.protocol !== 'https:') throw new Error('The Kitchen address must be https.');
  if (typeof token !== 'string' || token.length < 32) throw new Error('The Kitchen feed key is missing.');
  if (!['prospect', 'grove'].includes(site)) throw new Error('site must be prospect or grove');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('date must be YYYY-MM-DD');
  const url = new URL(`/api/lightspeed/books-feed?site=${site}&date=${date}`, base);
  const response = await fetcher(url.href, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(30000), headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
  if (!response.ok) { const error = new Error(`Kitchen answered ${response.status} for the till close.`); error.status = response.status; throw error; }
  const feed = await response.json();
  if (feed.site !== site || feed.date !== date) throw new Error('Kitchen answered for a different store or day.');
  if (feed.schema !== 'stax-books-close' || feed.version !== 1 || !Array.isArray(feed.reconciliations)) throw new Error('Not a Books till-close feed this version understands.');
  return feed;
}

export async function fetchTillClose({ tenders, ...ask }) {
  return closeToRows(await fetchCloseFeed(ask), { tenders });
}
