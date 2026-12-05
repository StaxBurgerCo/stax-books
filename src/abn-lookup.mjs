// The public ABN register, read to settle one question without the owner (5 Dec 2026: "I don't want to manually do anything"): an invoice
// prints an ABN that is not the one on the supplier's Xero contact. Is it still the same business? ABNs and the names registered to them
// are public. This is narrow on purpose, because it loosens a guard:
//   - one host only (abr.business.gov.au), one page (/ABN/View), GET only, no cookies, no redirects followed;
//   - an ABN is looked up only when its check digits are right, and the page must be about that same ABN;
//   - it answers only "active, and registered under these names". It never says anything about bank details, and nothing here pays.
// A look-up is kept per ABN (a week when it answered, an hour when it failed), so each supplier is looked up once, not per invoice.
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

const HOST = 'abr.business.gov.au', TIMEOUT_MS = 15000, MAX_BYTES = 600000;
const KEEP_MS = 7 * 86400000, RETRY_MS = 3600000;
const digits = (v) => String(v ?? '').replace(/\D/g, '');
const plain = (html) => String(html ?? '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();

/** True when the 11 digits pass the ABN's own check sum. */
export function validAbn(value) {
  const d = digits(value);
  if (d.length !== 11) return false;
  const w = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19];
  return [...d].reduce((t, c, i) => t + (Number(c) - (i === 0 ? 1 : 0)) * w[i], 0) % 89 === 0;
}

/**
 * What the register's "Current details" page says. Anything not found stays null or empty; nothing is guessed.
 * @returns {{ abn: string|null, entityName: string|null, active: boolean, status: string|null, names: string[] }}
 */
export function parseAbnPage(html) {
  const page = String(html ?? '');
  const abn = digits(/<title>[^<]*?ABN\s+([\d ]{11,14})/i.exec(page)?.[1]);
  const entityName = plain(/itemprop="legalName"[^>]*>([^<]*)</i.exec(page)?.[1]) || null;
  const status = plain(/<th>\s*ABN status:\s*<\/th>\s*<td>([\s\S]*?)<\/td>/i.exec(page)?.[1]) || null;
  const names = [];
  // "Business name(s)" and "Trading name(s)": one name in the first cell of each row under the heading row.
  for (const table of page.match(/<table[\s\S]*?<\/table>/gi) ?? []) {
    if (!/<caption>[\s\S]*?(Business|Trading) name\(s\)/i.test(table)) continue;
    for (const row of table.match(/<tr[\s\S]*?<\/tr>/gi) ?? []) {
      const cells = row.match(/<td[\s\S]*?<\/td>/gi) ?? [];
      if (cells.length !== 2 || /colspan/i.test(cells[0])) continue;
      const name = plain(cells[0]);
      if (name && name.length <= 120 && !names.includes(name)) names.push(name);
    }
  }
  return { abn: abn.length === 11 ? abn : null, entityName, active: /^Active from\b/i.test(status ?? ''), status, names };
}

/** One look-up. Throws with a plain reason when the register did not give a page about this ABN. */
export async function lookupAbn(abn, { fetcher = fetch } = {}) {
  const d = digits(abn);
  if (!validAbn(d)) throw new Error('not a valid ABN');
  const response = await fetcher(`https://${HOST}/ABN/View?abn=${d}`, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: 'text/html', 'user-agent': 'abn-check/1.0' } });
  if (response.status !== 200) throw new Error(`the ABN register answered ${response.status}`);
  const text = (await response.text()).slice(0, MAX_BYTES), seen = parseAbnPage(text);
  if (seen.abn !== d) throw new Error('the ABN register did not show this ABN');
  return { abn: d, entityName: seen.entityName, active: seen.active, status: seen.status, names: seen.names };
}

/**
 * Look-ups kept in one file, { [abn]: { at, ok, entityName, active, status, names } | { at, ok: false, why } }.
 * all() is what the history check reads; ensure() looks up what is missing or old, a few at a time, and never throws.
 */
export function createAbnChecks({ file, fetcher = fetch, now = () => Date.now() }) {
  let kept = null, busy = null;
  const load = async () => { if (kept) return kept; try { kept = JSON.parse(await readFile(file, 'utf8')); } catch { kept = {}; } return kept; };
  const fresh = (c) => c && now() - Date.parse(c.at) < (c.ok ? KEEP_MS : RETRY_MS);
  return {
    all: async () => Object.fromEntries(Object.entries(await load()).filter(([, c]) => c.ok)),
    ensure: (abns) => {
      busy = (busy ?? Promise.resolve()).then(async () => {
        const all = await load(), want = [...new Set(abns.map(digits))].filter((a) => validAbn(a) && !fresh(all[a])).slice(0, 5);
        if (!want.length) return;
        for (const abn of want) {
          try { all[abn] = { at: new Date(now()).toISOString(), ok: true, ...(await lookupAbn(abn, { fetcher })) }; }
          catch (error) { all[abn] = { at: new Date(now()).toISOString(), ok: false, why: String(error?.message ?? error).slice(0, 120) }; }
        }
        await mkdir(dirname(file), { recursive: true });
        await writeFile(`${file}.tmp`, JSON.stringify(all));
        await rename(`${file}.tmp`, file);
      }).catch(() => {});
      return busy;
    },
  };
}
