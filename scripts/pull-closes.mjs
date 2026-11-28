#!/usr/bin/env node
// Morning run: read the last nights' till closes from Kitchen, keep them, and print the count check.
// Reads only. Settings: BOOKS_KITCHEN_URL (https), BOOKS_FEED_TOKEN (the same value as Kitchen's
// BOOKS_FEED_TOKEN), BOOKS_DATA_DIR (default ./private), BOOKS_CLOSE_DAYS (default 7), BOOKS_TODAY (tests).

import { fetchCloseFeed } from '../src/kitchen-feed.mjs';
import { createCloseStore } from '../src/close-store.mjs';
import { addDays, datesBetween, nightlyReport, pullCloses } from '../src/nightly-close.mjs';
import { formatCents } from '../src/money.mjs';

const env = process.env;
const today = env.BOOKS_TODAY ?? new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Adelaide' }).format(new Date());
const days = Math.max(1, Math.min(60, Number(env.BOOKS_CLOSE_DAYS ?? 7) || 7));
const from = addDays(today, -days), to = addDays(today, -1);
const sites = ['prospect', 'grove'];
const store = createCloseStore({ file: `${env.BOOKS_DATA_DIR ?? './private'}/till-closes.json` });

const pulled = await pullCloses({ sites, from, to, today, store, fetchFeed: (ask) => fetchCloseFeed({ baseUrl: env.BOOKS_KITCHEN_URL ?? '', token: env.BOOKS_FEED_TOKEN, ...ask }) });
console.log(`Read ${pulled.read} store-days, ${pulled.failed.length} failed, ${pulled.changed.length} changed since last read.`);
for (const f of pulled.failed.slice(0, 5)) console.log(`  failed ${f.site} ${f.date}: ${f.message}`);

for (const site of sites) {
  const report = nightlyReport({ feeds: (await store.all(site)).map((c) => c.feed), dates: datesBetween(from, to), today });
  console.log(`\n${site === 'grove' ? 'Golden Grove' : 'Prospect'}`);
  for (const n of report.nights) {
    console.log(`  ${n.date}  ${n.status}${n.varianceCents ? `  ${formatCents(n.varianceCents)}` : ''}${n.flags.length ? `  (${n.flags.join('; ')})` : ''}`);
    for (const l of n.lines) console.log(`     ${l.tender.padEnd(12)} till ${formatCents(l.tillCents).padStart(11)}  counted ${(l.countedCents === null ? '-' : formatCents(l.countedCents)).padStart(11)}  ${l.status}`);
  }
}
if (pulled.failed.length) process.exitCode = 1;
