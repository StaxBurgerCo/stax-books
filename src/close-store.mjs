// Keeps every nightly till-close answer Books has read from Kitchen, one per store and day, in one
// JSON file under the private data folder (never committed). Reading again replaces the day's answer
// and counts a revision when the figures changed, so a close edited after the fact is visible.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const figures = (feed) => JSON.stringify(feed.reconciliations ?? []);

export function createCloseStore({ file }) {
  if (!file) throw new Error('The till-close store needs a file.');
  let data = null;
  const load = async () => {
    if (data) return data;
    try { data = JSON.parse(await readFile(file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; data = { version: 1, closes: {} }; }
    if (data.version !== 1 || typeof data.closes !== 'object') throw new Error('The till-close store is not a version this code understands.');
    return data;
  };
  return {
    /** Saves one feed answer. Returns { changed, revisions }. An empty answer never replaces a day that had closes. */
    async save(feed) {
      const { closes } = await load();
      const key = `${feed.site}|${feed.date}`;
      const before = closes[key];
      if (before && before.feed.reconciliations.length > 0 && feed.reconciliations.length === 0) {
        before.lastEmptyAt = feed.pulledAt ?? null;
        return { changed: false, revisions: before.revisions, keptEarlier: true };
      }
      const changed = Boolean(before) && figures(before.feed) !== figures(feed);
      closes[key] = { feed, firstPulledAt: before?.firstPulledAt ?? feed.pulledAt ?? null, revisions: (before?.revisions ?? 0) + (changed ? 1 : 0) };
      return { changed, revisions: closes[key].revisions };
    },
    async get(site, date) { return (await load()).closes[`${site}|${date}`] ?? null; },
    /** Every stored answer for a store, oldest first. */
    async all(site) {
      return Object.values((await load()).closes).filter((c) => c.feed.site === site).sort((a, b) => a.feed.date.localeCompare(b.feed.date));
    },
    async flush() {
      await load();
      await mkdir(dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, JSON.stringify(data));
      await rename(`${file}.tmp`, file);
    },
  };
}
