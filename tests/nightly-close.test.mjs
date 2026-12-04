import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchCloseFeed } from '../src/kitchen-feed.mjs';
import { createCloseStore } from '../src/close-store.mjs';
import { closeToRows } from '../src/lightspeed-close.mjs';
import { assignCloses, nightlyReport, pullCloses, tradingDay } from '../src/nightly-close.mjs';

// Made-up figures, ids and names throughout.
const pay = (name, recorded, counted, moneyIn = name === 'Cash' ? 0 : null, moneyOut = null) => ({ name, sales: { recordedCents: recorded, countedCents: counted }, moneyInCents: moneyIn, moneyOutCents: moneyOut });
const close = (id, createdAt, payments, level = 'site') => ({ id, level, createdAt, payments });
const feed = (date, reconciliations, site = 'prospect') => ({ schema: 'stax-books-close', version: 1, site, date, pulledAt: `${date}T22:00:00Z`, closed: reconciliations.length > 0, reconciliations });

// 23 Nov: closed 9:40 pm, to the cent. 24 Nov: closed 12:20 am on the 25th, cash $25 short.
// 25 Nov: closed, with a payment type Books has never seen. 26 Nov: read, nobody closed. 27 Nov: never read.
const feeds = [
  feed('2026-11-23', [close('1', '2026-11-23T11:10:00Z', [pay('Cash', 41200, 41200), pay('EFTPOS', 312450, 312450), pay('Uber Eats', 90000, null)])]),
  feed('2026-11-24', []),
  feed('2026-11-25', [
    close('2', '2026-11-24T13:50:00Z', [pay('Cash', 38000, 35500), pay('EFTPOS', 298010, 298010)]),
    close('3', '2026-11-25T11:00:00Z', [pay('Cash', 20000, 20000), pay('Staff shout', 1500, 1500)]),
  ]),
  feed('2026-11-26', []),
];
const dates = ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27'];

test('trading day: a till closed after midnight belongs to the night before, in Adelaide time', () => {
  assert.equal(tradingDay('2026-11-23T11:10:00Z'), '2026-11-23'); // 9:40 pm
  assert.equal(tradingDay('2026-11-24T13:50:00Z'), '2026-11-24'); // 12:20 am on the 25th
  assert.equal(tradingDay('2026-11-24T19:00:00Z'), '2026-11-25'); // 5:30 am on the 25th
  assert.equal(tradingDay('2026-06-10T14:45:00+00:00'), '2026-06-10'); // 12:15 am in winter (no daylight saving)
  assert.equal(tradingDay(null), null);
  assert.equal(tradingDay('not a time'), null);
});

test('closes are counted once and placed on their own night, whichever date Lightspeed filed them under', () => {
  const again = feed('2026-11-24', [close('2', '2026-11-24T13:50:00Z', [pay('Cash', 38000, 35500)])]);
  const days = assignCloses([...feeds, again, feed('2026-11-28', [close('9', null, [pay('Cash', 100, 100)])])]);
  assert.deepEqual([...days.keys()].sort(), ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-28']);
  assert.equal(days.get('2026-11-24').length, 1);
  assert.equal(days.get('2026-11-24')[0].filedUnder, '2026-11-24');
  assert.equal(days.get('2026-11-28')[0].filedUnder, '2026-11-28'); // no readable time: stays where it was filed
});

test('nightly report: count against the till per way of paying, without bank figures nothing is proven', () => {
  const r = nightlyReport({ feeds, dates, today: '2026-11-28' });
  assert.deepEqual(r.nights.map((n) => n.status), ['ok', 'variance', 'check', 'not-closed', 'not-read']);
  assert.equal(r.nights[0].lines.find((l) => l.tender === 'uber').status, 'bank-only');
  assert.equal(r.nights[1].lines.find((l) => l.tender === 'cash').status, 'short');
  assert.equal(r.nights[1].varianceCents, -2500);
  assert.match(r.nights[1].flags.join('|'), /Closed after midnight/);
  assert.match(r.nights[2].flags.join('|'), /Staff shout/);
  assert.equal(r.varianceCents, -2500);
  assert.equal(r.provenDays, 0);
  assert.equal(r.allProven, false);
  assert.ok(r.nights.every((n) => n.bank === null));
});

test('nightly report: a night is proven only when the count is right and the counted money reached the bank', () => {
  const rules = { eftpos: { settleDays: 2 }, cash: { settleDays: 7 }, uber: { settleDays: 10, maxFeeRate: 0.35 } };
  const bank = [
    { id: 'b1', date: '2026-11-23', tender: 'eftpos', amountCents: 312450 },
    { id: 'b2', date: '2026-11-23', tender: 'cash', amountCents: 41200 },
    { id: 'b3', date: '2026-11-23', tender: 'uber', amountCents: 63000, feeCents: 27000 },
    { id: 'b4', date: '2026-11-24', tender: 'eftpos', amountCents: 298010 },
    { id: 'b5', date: '2026-11-24', tender: 'cash', amountCents: 35500 }, // the counted cash, not the till figure
  ];
  const r = nightlyReport({ feeds, dates: dates.slice(0, 2), today: '2026-11-28', bank, rules });
  assert.deepEqual(r.nights.map((n) => [n.status, n.bank, n.proven]), [['ok', 'matched', true], ['variance', 'matched', false]]);
  assert.equal(r.provenDays, 1);

  const short = nightlyReport({ feeds, dates: dates.slice(0, 1), today: '2026-11-28', rules, bank: bank.map((b) => (b.id === 'b2' ? { ...b, amountCents: 41199 } : b)) });
  assert.deepEqual([short.nights[0].status, short.nights[0].bank, short.nights[0].proven], ['ok', 'out', false]); // one cent out is out
  const late = nightlyReport({ feeds, dates: dates.slice(0, 1), today: '2026-12-10', rules, bank: bank.filter((b) => b.id !== 'b2') });
  assert.equal(late.nights[0].bank, 'missing');
});

test('nightly report: closes at two levels on one night are not added up as if proven', () => {
  const mixed = [feed('2026-11-23', [close('1', '2026-11-23T11:10:00Z', [pay('Cash', 100, 100)], 'site'), close('2', '2026-11-23T11:11:00Z', [pay('Cash', 100, 100)], 'register')])];
  assert.equal(closeToRows(mixed[0]).mixedLevels, true);
  const night = nightlyReport({ feeds: mixed, dates: ['2026-11-23'], today: '2026-11-28' }).nights[0];
  assert.equal(night.status, 'check');
  assert.match(night.flags.join('|'), /more than one level/);
});

test('morning run: reads each store and day with GET, keeps them, survives a failed read, sees a changed close', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'books-closes-')), 'private', 'till-closes.json');
  const token = 'made-up-feed-key-0123456789012345678901', calls = [];
  let cash = 41200;
  const fetcher = async (url, init) => {
    const q = new URL(url).searchParams; calls.push([init.method, q.get('site'), q.get('date')]);
    if (q.get('site') === 'grove' && q.get('date') === '2026-11-24') return new Response('', { status: 502 });
    return Response.json(feed(q.get('date'), q.get('date') === '2026-11-23' ? [close(`${q.get('site')}-1`, '2026-11-23T11:10:00Z', [pay('Cash', 41200, cash)])] : [], q.get('site')));
  };
  const fetchFeed = (ask) => fetchCloseFeed({ baseUrl: 'https://kitchen.example', token, fetcher, ...ask });
  const run = () => pullCloses({ sites: ['prospect', 'grove'], from: '2026-11-23', to: '2026-11-24', today: '2026-11-25', fetchFeed, store: createCloseStore({ file }) });

  const first = await run();
  assert.equal(first.read, 5);
  assert.deepEqual(first.failed.map((f) => [f.site, f.date, f.status]), [['grove', '2026-11-24', 502]]);
  assert.ok(calls.every((c) => c[0] === 'GET'));
  assert.deepEqual(calls.filter((c) => c[1] === 'prospect').map((c) => c[2]), ['2026-11-23', '2026-11-24', '2026-11-25']); // the day after too

  cash = 40000; // someone edited the count after the first read
  const second = await run();
  assert.deepEqual(second.changed.map((c) => [c.site, c.date, c.revisions]), [['prospect', '2026-11-23', 1], ['grove', '2026-11-23', 1]]);

  const store = createCloseStore({ file });
  assert.equal((await store.get('prospect', '2026-11-23')).feed.reconciliations[0].payments[0].sales.countedCents, 40000);
  assert.equal((await store.all('grove')).length, 2);
  // An empty answer later never wipes a night that had a close.
  assert.equal((await store.save(feed('2026-11-23', []))).keptEarlier, true);
  assert.equal((await store.get('prospect', '2026-11-23')).feed.reconciliations.length, 1);
  assert.doesNotMatch(await readFile(file, 'utf8'), new RegExp(token));

  // The day after is not read while it has not started.
  const n = calls.length;
  await pullCloses({ sites: ['prospect'], from: '2026-11-24', to: '2026-11-24', today: '2026-11-24', fetchFeed, store });
  assert.deepEqual(calls.slice(n).map((c) => c[2]), ['2026-11-24']);
  await assert.rejects(fetchCloseFeed({ baseUrl: 'https://kitchen.example', token, site: 'prospect', date: '2026-11-23', fetcher: async () => Response.json({ site: 'prospect', date: '2026-11-23', schema: 'other' }) }), /understands/);
});

test('the stores\' real payment types: App Payments is Loke, and the float (money in) comes off the cash count', () => {
  const day = (cash) => feed('2026-11-28', [close('1', '2026-11-28T22:10:58+10:30', [pay('App Payments', 100, 100), cash, pay('DoorDash', 300, 300), pay('Loke', 400, 400), pay('Tyro', 500, 500)])]);
  const report = (cash) => nightlyReport({ feeds: [day(cash)], dates: ['2026-11-28'], today: '2026-11-29' }).nights[0];

  const rows = closeToRows(day(pay('Cash', 20000, 50000, 30000)));
  assert.deepEqual(Object.fromEntries(rows.pos.map((p) => [p.tender, p.grossCents])), { loke: 500, cash: 20000, doordash: 300, eftpos: 500 });
  assert.deepEqual(rows.unmapped, []);
  assert.deepEqual(rows.adjustments.cash, { moneyInCents: 30000, moneyOutCents: null });

  const exact = report(pay('Cash', 20000, 50000, 30000)); // counted $500 with a $300 float = $200 of takings
  assert.equal(exact.status, 'ok');
  assert.deepEqual(exact.flags, []);
  assert.equal(exact.lines.find((l) => l.tender === 'cash').countedCents, 20000);

  const short = report(pay('Cash', 20000, 49000, 30000));
  assert.equal(short.status, 'variance');
  assert.equal(short.varianceCents, -1000);

  // No float entered at close: the standing $550 float comes off the count, so the night is still compared.
  assert.equal(report(pay('Cash', 20000, 75000, null)).status, 'ok');
  const under = report(pay('Cash', 20000, 73000, null));
  assert.deepEqual([under.status, under.varianceCents], ['variance', -2000]);
  // A count of nothing against cash the till took is a count nobody entered, not $200 missing.
  assert.notEqual(report(pay('Cash', 20000, 0, null)).varianceCents, -20000);
  const noFloat = nightlyReport({ feeds: [day(pay('Cash', 20000, 50000, null))], dates: ['2026-11-28'], today: '2026-11-29', floatCents: null }).nights[0];
  assert.equal(noFloat.status, 'check');
  assert.match(noFloat.flags.join('|'), /Cash float unknown/);

  const takenOut = report(pay('Cash', 20000, 48000, 30000, 2000));
  assert.equal(takenOut.status, 'check');
  assert.match(takenOut.flags.join('|'), /taken out/);
});

test('the counted cash that must reach the bank is the count without the float', () => {
  const feeds2 = [feed('2026-11-28', [close('1', '2026-11-28T22:10:58+10:30', [pay('Cash', 20000, 50000, 30000)])])];
  const r = nightlyReport({ feeds: feeds2, dates: ['2026-11-28'], today: '2026-11-30', bank: [{ id: 'c1', date: '2026-11-28', tender: 'cash', amountCents: 20000 }], rules: { cash: { settleDays: 7 } } });
  assert.deepEqual([r.nights[0].status, r.nights[0].bank, r.nights[0].proven], ['ok', 'matched', true]);
});

test('nightly report: a night with no close before a close holding two nights of takings was closed with the next night', () => {
  const night = (d, cents, id) => feed(d, [close(id, `${d}T11:10:00Z`, [pay('EFTPOS', cents, cents)])]);
  const week = [night('2026-11-23', 500000, 'a'), night('2026-11-24', 480000, 'b'), feed('2026-11-25', []), night('2026-11-26', 1070000, 'c'), night('2026-11-27', 600000, 'd')];
  const out = nightlyReport({ feeds: week, dates: ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27'], today: '2026-12-01' });
  assert.deepEqual(out.nights.map((n) => n.status), ['ok', 'ok', 'with-next', 'ok', 'ok']);
  // An ordinary night after a missed close leaves the missed night as not closed.
  const plain = week.map((f) => (f.date === '2026-11-26' ? night('2026-11-26', 520000, 'c') : f));
  assert.equal(nightlyReport({ feeds: plain, dates: ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27'], today: '2026-12-01' }).nights[2].status, 'not-closed');
});
