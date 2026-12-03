import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STORE_ACCOUNTS, sharedLine } from '../src/chart-of-accounts.mjs';
import { actualsFor, buildTargets, foodBySupplier, openTargets, storeTargets, targetsFeed, targetsPage, feedAccess } from '../src/targets.mjs';
import { createBooksServer } from '../src/server.mjs';
import { hashPassword } from '../src/owner-access.mjs';

// Made-up suppliers, amounts, password and secrets.
const month = (m, sales, labour, foodCost) => ({ month: m, sales, otherIncome: 0, foodCost, labour, runningCosts: 0, netCents: sales - labour - foodCost, xeroNetCents: sales - labour - foodCost, agrees: true });
const report = { store: 'prospect', months: [month('2026-08', 10_000_000, 2_500_000, 4_000_000), month('2026-09', 10_000_000, 2_500_000, 4_000_000), month('2026-10', 10_000_000, 2_500_000, 4_000_000)],
  foodBySupplier: [{ name: 'Made Up Wholesale', cents: 6_000_000 }, { name: 'Pretend Packaging', cents: 3_000_000 }, { name: 'Corner Shop', cents: 30_000 }] };
const dir = () => mkdtempSync(join(tmpdir(), 'books-targets-'));

test('real figures come from the saved cost report, as shares of sales before GST', () => {
  const a = actualsFor('prospect', report);
  assert.equal(a.source, 'xero');
  assert.deepEqual([a.from, a.to, a.months, a.checked], ['2026-08', '2026-10', 3, true]);
  assert.equal(a.wagesBp, 2500);
  assert.equal(a.purchasesBp, 4000);
  assert.equal(a.weeklySalesCents, Math.round((30_000_000 * 7) / 92)); // August to October is 92 days
  assert.deepEqual(a.suppliers, [{ name: 'Made Up Wholesale', actualBp: 2000 }, { name: 'Pretend Packaging', actualBp: 1000 }]); // the corner shop is under a quarter of a percent
});

test('with nothing read yet the earlier Xero read stands in, with no dollar figures', () => {
  const a = actualsFor('grove', null);
  assert.equal(a.source, 'baseline');
  assert.equal(a.weeklySalesCents, null);
  assert.ok(a.wagesBp > 2000 && a.purchasesBp > 3000 && a.suppliers.length > 3);
  assert.equal(actualsFor('nowhere', null), null);
});

test('each supplier comes down by the same proportion as the whole, and the weekly dollars follow', () => {
  const s = storeTargets({ target: { wagesBp: 2200, purchasesBp: 3500, setAt: null }, actual: actualsFor('prospect', report),
    payWeeks: [{ weekStart: '2026-11-16', weekEnd: '2026-11-22', salesCents: 4_000_000, labourCents: 1_000_000, final: true }, { weekStart: '2026-11-23', weekEnd: '2026-11-29', salesCents: 3_000_000, labourCents: 900_000, final: false }] });
  assert.deepEqual(s.wages, { targetBp: 2200, actualBp: 2500 });
  assert.deepEqual(s.purchases.suppliers, [{ name: 'Made Up Wholesale', actualBp: 2000, targetBp: 1750 }, { name: 'Pretend Packaging', actualBp: 1000, targetBp: 875 }]);
  assert.equal(s.primeTargetBp, 5700);
  assert.equal(s.weekly.wagesCents, Math.round(s.weeklySalesCents * 0.22));
  assert.equal(s.weekly.purchasesOverCents, Math.round(s.weeklySalesCents * 0.05));
  assert.deepEqual(s.payWeeks, [{ weekStart: '2026-11-16', weekEnd: '2026-11-22', salesCents: 4_000_000, labourCents: 1_000_000, labourBp: 2500 }]); // a week still open is left out
});

test('what was bought from each supplier counts only the food, drinks and packaging lines', () => {
  const food = STORE_ACCOUNTS.prospect.find((r) => r.to && sharedLine(r.to)?.group === 'foodCost').code;
  const other = STORE_ACCOUNTS.prospect.find((r) => r.to && sharedLine(r.to)?.group === 'runningCosts').code;
  const lines = [
    { source: 'bill', accountCode: food, contact: 'Made Up Wholesale', description: 'Hubdoc - 1', netCents: 50_000, debitCents: 50_000, date: '2026-10-01' },
    { source: 'supplier credit note', accountCode: food, contact: 'Made Up Wholesale', description: 'Hubdoc - 2', netCents: -5_000, debitCents: -5_000, date: '2026-10-02' },
    { source: 'bill', accountCode: other, contact: 'Pretend Electrician', description: 'Hubdoc - 3', netCents: 90_000, debitCents: 90_000, date: '2026-10-03' },
    { source: 'manual journal', accountCode: food, contact: null, description: 'month end', netCents: 1_000, debitCents: 1_000, date: '2026-10-31' },
  ];
  assert.deepEqual(foodBySupplier('prospect', lines), [{ name: 'Made Up Wholesale', cents: 45_000 }]);
});

test("the owner's targets are kept, checked, and default to wages 25% and purchases 35%", () => {
  const file = join(dir(), 'targets.json');
  const t = openTargets({ file });
  assert.deepEqual(t.get('prospect'), { wagesBp: 2500, purchasesBp: 3500, setAt: null });
  assert.throws(() => t.set('prospect', { wages: '80', purchases: '35' }, 'now'), /wages target must be between/);
  assert.throws(() => t.set('prospect', { wages: 'lots', purchases: '35' }, 'now'), /wages target/);
  assert.throws(() => t.set('elsewhere', { wages: '22', purchases: '35' }, 'now'), /Prospect or Golden Grove/);
  t.set('grove', { wages: '24.5%', purchases: '34' }, '2026-12-02T00:00:00.000Z');
  assert.deepEqual(openTargets({ file }).get('grove'), { wagesBp: 2450, purchasesBp: 3400, setAt: '2026-12-02T00:00:00.000Z' });
  assert.equal(openTargets({ file }).get('prospect').wagesBp, 2500);
});

test('the feed carries shares and supplier names only', () => {
  const stores = buildTargets({ targets: openTargets({ file: join(dir(), 'targets.json') }), reports: { prospect: report } });
  const feed = targetsFeed(stores, { now: Date.parse('2026-12-02T01:00:00Z') });
  assert.equal(feed.schema, 'stax-books-targets');
  assert.equal(feed.version, 1);
  assert.equal(feed.stores.prospect.wages.targetBp, 2500);
  assert.equal(feed.stores.prospect.purchases.suppliers[0].targetBp, 1750);
  assert.equal(feed.stores.grove.period.source, 'baseline');
  assert.doesNotMatch(JSON.stringify(feed), /Cents|bsb|account/i);
  assert.equal(feedAccess('', 'Bearer x'), 'off');
  assert.equal(feedAccess('s'.repeat(32), 'Bearer nope'), 'refused');
  assert.equal(feedAccess('s'.repeat(32), `Bearer ${'s'.repeat(32)}`), 'ok');
});

test('the page says each target, what it is now and how far over', () => {
  const targets = openTargets({ file: join(dir(), 'targets.json') });
  targets.set('prospect', { wages: '22', purchases: '35' }, '2026-12-02T00:00:00.000Z');
  const stores = buildTargets({ targets, reports: { prospect: report } });
  const html = targetsPage({ stores, feedOn: true });
  assert.match(html, /Wages 22\.0%/);
  assert.match(html, /Over the last year 25\.0%/);
  assert.match(html, /3\.0 points over · \$\d/);
  assert.match(html, /Made Up Wholesale<\/th><td>20\.0%<\/td><td>17\.5%/);
  assert.match(html, /Golden Grove/);
});

async function running(options, run) {
  const server = createBooksServer(options);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await run(base); } finally { server.close(); }
}

test('server: Workforce reads the feed with the shared secret; everyone else is refused; the owner changes a target', async () => {
  const PASSWORD = 'a made up owner password', TOKEN = 't'.repeat(40);
  const env = { BOOKS_TODAY: '2026-12-02', BOOKS_PUBLIC_URL: 'https://books.example', BOOKS_OWNER_PASSWORD_HASH: hashPassword(PASSWORD), BOOKS_KEY: 'ab'.repeat(32), BOOKS_DATA_DIR: dir(), BOOKS_WORKFORCE_FEED_TOKEN: TOKEN };
  await running({ env, connections: { xero: null, mail: null }, runs: { status: () => [], start: () => () => {} } }, async (base) => {
    assert.equal((await fetch(`${base}/api/targets/feed`)).status, 401);
    assert.equal((await fetch(`${base}/api/targets/feed`, { headers: { authorization: 'Bearer wrong' } })).status, 401);
    assert.equal((await fetch(`${base}/api/targets/feed`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } })).status, 405);
    const feed = await (await fetch(`${base}/api/targets/feed`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    assert.equal((await fetch(`${base}/api/health/feed`)).status, 401);
    const health = await (await fetch(`${base}/api/health/feed`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    assert.equal(health.schema, 'stax-books-health');
    assert.deepEqual(Object.keys(health.stores), ['prospect', 'grove']);
    assert.doesNotMatch(JSON.stringify(health), /Cents|"name":"Sample|"who"/);
    assert.equal(feed.stores.prospect.wages.targetBp, 2500);
    assert.equal(feed.stores.grove.purchases.targetBp, 3500);

    assert.equal((await fetch(`${base}/targets`, { redirect: 'manual' })).status, 303); // the page needs the sign-in
    const signedIn = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base }, body: new URLSearchParams({ password: PASSWORD }) });
    const cookie = signedIn.headers.get('set-cookie').split(';')[0];
    assert.match(await (await fetch(`${base}/targets`, { headers: { cookie } })).text(), /<h1>Targets<\/h1>/);
    const post = (body, headers = { origin: base }) => fetch(`${base}/targets`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie, ...headers }, body: new URLSearchParams(body) });
    assert.equal((await post({ store: 'grove', wages: '24', purchases: '34' }, { origin: 'https://elsewhere.example' })).status, 403);
    const saved = await post({ store: 'grove', wages: '24', purchases: '34' });
    assert.equal(saved.status, 303);
    assert.match(decodeURIComponent(saved.headers.get('location')), /Golden Grove: wages 24%/);
    assert.match(decodeURIComponent((await post({ store: 'grove', wages: '2', purchases: '34' })).headers.get('location')), /must be between/);
    const after = await (await fetch(`${base}/api/targets/feed`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    assert.equal(after.stores.grove.wages.targetBp, 2400);
    assert.equal(after.stores.prospect.wages.targetBp, 2500);
  });
  // With no shared secret set the feed is off.
  await running({ env: { ...env, BOOKS_DATA_DIR: dir(), BOOKS_WORKFORCE_FEED_TOKEN: '' }, connections: { xero: null, mail: null }, runs: { status: () => [], start: () => () => {} } }, async (base) => {
    assert.equal((await fetch(`${base}/api/targets/feed`, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 503);
  });
});
