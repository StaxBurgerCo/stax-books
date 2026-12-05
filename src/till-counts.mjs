// The second till count, typed by a named person into the Stax staff app or the time clock before they clock out
// (owner, 5 Dec 2026), and who was last out of each store each night. Workforce holds both and serves them at
// GET /api/books/till-counts (the pay week key). Books only reads. Names appear on the Cash page as facts
// ("closed by", "counted by"); Books draws no conclusion from them.
// Contract: server/till-count.mjs in StaxBurgerCo/stax. Change both or neither.

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const STORES = ['prospect', 'grove'];
const text = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
const stamp = (v) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null);
const cents = (v) => (Number.isInteger(v) && v >= 0 ? v : null);

/** Checks the feed and files it by store and night: { prospect: { '2026-12-05': { count, lastOut } }, grove: {...} }. */
export function shapeTillCounts(feed) {
  if (feed?.schema !== 'stax-books-till-counts' || feed.version !== 1 || !Array.isArray(feed.nights)) throw new Error('Workforce sent till counts Books could not read.');
  const float = cents(feed.floatCents);
  const by = Object.fromEntries(STORES.map((s) => [s, {}]));
  for (const n of feed.nights.slice(0, 600)) {
    if (!STORES.includes(n?.site) || !DAY.test(String(n?.date ?? ''))) continue;
    const counted = cents(n.count?.countedCents), countFloat = cents(n.count?.floatCents) ?? float;
    by[n.site][n.date] = {
      // The count is all the cash in the till. The float comes off before it is set beside the till's cash sales; unknown float, no comparison.
      count: counted === null ? null : { name: text(n.count.name, 80) || 'Team member', at: stamp(n.count.at), countedCents: counted, takingsCents: countFloat === null ? null : counted - countFloat },
      lastOut: n.lastOut && text(n.lastOut.name, 80) ? { name: text(n.lastOut.name, 80), role: text(n.lastOut.role, 40) || null, at: stamp(n.lastOut.at), frontOfHouse: n.lastOut.frontOfHouse === true } : null,
    };
  }
  return by;
}

export async function fetchTillCounts({ baseUrl, token, from, fetcher = fetch }) {
  const base = new URL(baseUrl);
  if (base.protocol !== 'https:') throw new Error('The Workforce address must be https.');
  if (typeof token !== 'string' || token.length < 32) throw new Error('The Workforce payroll feed key is missing.');
  if (!DAY.test(from)) throw new Error('from must be YYYY-MM-DD');
  const url = new URL(`${base.pathname.replace(/\/$/, '')}/api/books/till-counts?from=${from}`, base);
  const response = await fetcher(url.href, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(30000), headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
  if (!response.ok) throw new Error(`Workforce answered ${response.status} for the till counts.`);
  return shapeTillCounts(await response.json());
}
