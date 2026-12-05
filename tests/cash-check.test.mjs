import test from 'node:test';
import assert from 'node:assert/strict';
import { cashCheck } from '../src/cash-check.mjs';

const feed = (date, cash, counted, { float = 30000, out = null, card = 200000 } = {}) => ({ schema: 'stax-books-close', version: 1, site: 'prospect', date, closed: cash != null, pulledAt: `${date}T22:00:00Z`,
  reconciliations: cash == null ? [] : [{ id: `c-${date}`, level: 'site', createdAt: `${date}T12:45:00Z`, payments: [
    { name: 'Cash', sales: { recordedCents: cash, countedCents: counted == null ? null : counted + (float ?? 0) }, moneyInCents: float, moneyOutCents: out },
    { name: 'Tyro', sales: { recordedCents: card, countedCents: card } }] }] });

test('cash check: each night the till, the count less the float and the difference, with a running total; unclear nights are never compared', async () => {
  const { closeToRows } = await import('../src/lightspeed-close.mjs');
  const probe = closeToRows(feed('2026-11-20', 50000, 50000));
  assert.equal(probe.adjustments.cash.moneyInCents, 30000, 'the fixture uses the feed\'s own float field');
  const feeds = [feed('2026-11-20', 50000, 50000), feed('2026-11-21', 60000, 58000), feed('2026-11-22', 40000, 40500), feed('2026-11-23', 30000, 30000, { float: null }), feed('2026-11-24', null), feed('2026-11-25', 20000, null), feed('2026-11-26', 45000, 44000)];
  const deposits = [{ date: '2026-11-19', tender: 'cash', amountCents: 99900 }, { date: '2026-11-23', tender: 'cash', amountCents: 150000 }, { date: '2026-11-24', tender: 'eftpos', amountCents: 400000 }];
  const out = cashCheck({ floatCents: null, feeds, deposits, depositsFrom: '2026-09-18', today: '2026-12-02' });
  assert.deepEqual([...out.nights].reverse().map((n) => [n.date, n.closed, n.differenceCents ?? null, n.runningCents ?? null]), [['2026-11-20', true, 0, 0], ['2026-11-21', true, -2000, -2000], ['2026-11-22', true, 500, -1500],
    ['2026-11-23', true, null, null], ['2026-11-24', false, null, null], ['2026-11-25', true, null, null], ['2026-11-26', true, -1000, -2500]]);
  assert.deepEqual(out.summary, { nights: 6, notClosed: 1, compared: 4, notCompared: 2, shortCents: -3000, overCents: 500, netCents: -2500, shortNights: 2, overNights: 1, from: '2026-11-20', to: '2026-11-26' });
  assert.deepEqual([out.banking.covers, out.banking.tillCashCents, out.banking.bankedCents, out.banking.lastBanked, out.banking.tillCashToLastBankingCents, out.banking.sinceLastBankingCents], [true, 245000, 150000, '2026-11-23', 180000, 65000]);
  // Week by week, newest first: till cash, the count, what was banked in the week, and what should still be on hand.
  assert.deepEqual(out.banking.weeks.map((w) => [w.weekStart, w.weekEnd, w.nights, w.notClosed, w.tillCents, w.countCents, w.notCompared, w.bankedCents, w.bankings, w.onHandCents]),
    [['2026-11-23', '2026-11-29', 3, 1, 95000, -1000, 2, 150000, 1, 95000], ['2026-11-16', '2026-11-22', 3, 0, 150000, -1500, 0, 0, 0, 150000]]);
  assert.equal(out.banking.onHandCents, 95000);
  assert.deepEqual(out.tenders, [{ tender: 'cash', tillCents: 245000, xeroCents: 150000, deposits: 1, gapCents: 95000 }, { tender: 'eftpos', tillCents: 1200000, xeroCents: 400000, deposits: 1, gapCents: 800000 }]);
  const none = cashCheck({ floatCents: null, feeds, today: '2026-12-02' });
  assert.deepEqual([none.banking, none.tenders], [null, null]);
});

test('server: the Cash page shows the facts per store from what the runs have kept, signed-in only', async () => {
  const { createBooksServer } = await import('../src/server.mjs');
  const { hashPassword } = await import('../src/owner-access.mjs');
  const { mkdtempSync } = await import('node:fs'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const PASSWORD = 'a made up owner password';
  const env = { BOOKS_PUBLIC_URL: 'https://books.example.com', BOOKS_OWNER_PASSWORD_HASH: hashPassword(PASSWORD), BOOKS_KEY: 'ab'.repeat(32), BOOKS_DATA_DIR: mkdtempSync(join(tmpdir(), 'books-')) };
  const feeds = [feed('2026-11-20', 50000, 50000), feed('2026-11-21', 60000, 58000)];
  const liveData = async () => ({ today: '2026-12-02', closes: { prospect: feeds, grove: [] }, deposits: { prospect: { at: '2026-12-02T00:00:00Z', from: '2026-09-18', deposits: [{ date: '2026-11-23', tender: 'cash', amountCents: 100000 }] } },
    tillCounts: { prospect: { '2026-11-21': { count: { name: 'Sample Closer', at: '2026-11-21T11:20:00.000Z', countedCents: 113000, takingsCents: 58000 }, lastOut: { name: 'Sample Closer', at: '2026-11-21T11:30:00.000Z' } }, '2026-11-20': { count: null, lastOut: { name: 'Other Sample', at: '2026-11-20T11:45:00.000Z' } } }, grove: {} } });
  // The night before the first Stax count is left blank, not marked as missed.
  const server = createBooksServer({ env, fetcher: async () => { throw new Error('no network'); }, runs: { status: () => [], invoiceResults: () => [], liveData }, connections: { xero: null, mail: null } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/cash`, { redirect: 'manual' })).status, 303);
    const signIn = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base }, body: new URLSearchParams({ password: PASSWORD }) });
    const cookie = signIn.headers.get('set-cookie').split(';')[0];
    const html = await (await fetch(`${base}/cash`, { headers: { cookie } })).text();
    for (const text of ['Count against the till', 'of 2 nights matched · 1 short −$20.00', 'Cash not in Xero yet', 'Not in Xero yet</th>', '$1,000.00', 'No closed nights have been read for this store yet.', 'This page shows facts only', '<th>Closed by</th>', 'Sample Closer <span class="kind">counted 9:50pm</span>', 'Other Sample <span class="kind">out 10:15pm</span>', '<span class="pill good">−$20.00</span>']) assert.ok(html.includes(text), text);
    assert.ok(!html.includes('Not counted</span>'), 'no missed count before the count began');
    for (const text of []) assert.ok(html.includes(text), text);
  } finally { server.close(); }
});

test('cash check: with no float entered, the float is read from the gap between count and till, and odd nights are listed', () => {
  const day = (i) => `2026-11-${String(10 + i).padStart(2, '0')}`;
  // Ten nights with a $300 float left in the till and never entered: eight within $20, one $80 under, one $50 over.
  const offs = [0, 500, -1000, 0, -8000, 1500, 0, 5000, -500, 0];
  const steady = cashCheck({ floatCents: null, feeds: offs.map((o, i) => feed(day(i), 40000, 40000 + 30000 + o, { float: null })), today: '2026-12-02' });
  assert.deepEqual([steady.float.nights, steady.float.usualCents, steady.float.withinNights, steady.float.steady, steady.float.offShortCents, steady.float.offOverCents], [10, 30000, 8, true, -8000, 5000]);
  assert.deepEqual(steady.float.offNights, [{ date: day(4), gapCents: 22000, offCents: -8000 }, { date: day(7), gapCents: 35000, offCents: 5000 }]);
  assert.equal(steady.summary.compared, 0, 'these nights still do not count as compared against an entered float');
  // A gap that jumps about says nothing about a float: the spread is shown and no night is measured.
  const loose = cashCheck({ floatCents: null, feeds: [0, 9000, -12000, 20000, -5000, 15000, 30000, -20000].map((o, i) => feed(day(i), 40000, 70000 + o, { float: null })), today: '2026-12-02' });
  assert.deepEqual([loose.float.steady, loose.float.offNights, loose.float.offShortCents], [false, [], null]);
  assert.equal(cashCheck({ floatCents: null, feeds: [feed(day(0), 40000, 40000)], today: '2026-12-02' }).float, null);
});

test('till counts from Workforce: filed by store and night, the float off the count, set beside the till on the same night', async () => {
  const { shapeTillCounts, fetchTillCounts } = await import('../src/till-counts.mjs');
  const wire = { schema: 'stax-books-till-counts', version: 1, from: '2026-11-01', today: '2026-12-02', floatCents: 55000, nights: [
    { site: 'prospect', date: '2026-11-21', count: { countedCents: 113000, at: '2026-11-21T11:20:00.000Z', name: 'Sample Closer', floatCents: 55000 }, lastOut: { name: 'Sample Closer', role: 'Service', at: '2026-11-21T11:30:00.000Z', frontOfHouse: true } },
    { site: 'prospect', date: '2026-11-20', count: null, lastOut: { name: 'Other Sample', role: null, at: '2026-11-20T11:45:00.000Z', frontOfHouse: false } },
    { site: 'elsewhere', date: '2026-11-20', count: { countedCents: 1 } }, { site: 'grove', date: 'not a day' }] };
  const by = shapeTillCounts(wire);
  assert.deepEqual(Object.keys(by.prospect).sort(), ['2026-11-20', '2026-11-21']); assert.deepEqual(by.grove, {});
  assert.deepEqual(by.prospect['2026-11-21'].count, { name: 'Sample Closer', at: '2026-11-21T11:20:00.000Z', countedCents: 113000, takingsCents: 58000 });
  assert.equal(by.prospect['2026-11-20'].count, null);
  assert.throws(() => shapeTillCounts({ schema: 'something else' }), /could not read/);
  const out = cashCheck({ feeds: [feed('2026-11-20', 50000, 50000), feed('2026-11-21', 60000, 58000)], today: '2026-12-02', people: by.prospect });
  const night = Object.fromEntries(out.nights.map((n) => [n.date, n]));
  assert.deepEqual(night['2026-11-21'].staxCount, { name: 'Sample Closer', at: '2026-11-21T11:20:00.000Z', takingsCents: 58000, differenceCents: -2000 });
  assert.equal(night['2026-11-20'].closedBy, 'Other Sample'); assert.equal(night['2026-11-20'].staxCount, undefined);
  // GET only, the key in the header, https only.
  const calls = [];
  const fetcher = async (url, init) => { calls.push([url, init.method, init.headers.authorization]); return { ok: true, json: async () => wire }; };
  await fetchTillCounts({ baseUrl: 'https://workforce.example.com', token: 'k'.repeat(40), from: '2026-11-01', fetcher });
  assert.deepEqual(calls, [['https://workforce.example.com/api/books/till-counts?from=2026-11-01', 'GET', `Bearer ${'k'.repeat(40)}`]]);
  await assert.rejects(fetchTillCounts({ baseUrl: 'http://workforce.example.com', token: 'k'.repeat(40), from: '2026-11-01', fetcher }), /https/);
});
