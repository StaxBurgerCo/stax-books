import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STORE_ACCOUNTS, sharedLine } from '../src/chart-of-accounts.mjs';
import { costReport, bothStores, costsPage } from '../src/cost-report.mjs';
import { createBooksServer } from '../src/server.mjs';

// Made-up accounts, suppliers and amounts.
const chartOf = (store) => STORE_ACCOUNTS[store].map((r, i) => {
  const to = r.to ? sharedLine(r.to) : null;
  return { AccountID: `${store}-${i}`, Code: r.code, Name: r.name, Type: to ? to.type : 'EXPENSE', TaxType: to ? to.tax : 'INPUT', Status: 'ACTIVE' };
});
const idOf = (accounts, code) => accounts.find((a) => a.Code === code).AccountID;

test('a month is re-laid on the detailed lines, checked against Xero, and placed lines move', () => {
  const accounts = chartOf('prospect');
  const months = [
    { month: '2026-09', rows: [{ accountId: idOf(accounts, '211'), cents: 1_000_000 }, { accountId: idOf(accounts, '319'), cents: 300_000 }, { accountId: idOf(accounts, '477'), cents: 250_000 }], totals: { 'Net Profit': 450_000 } },
    { month: '2026-10', rows: [{ code: '211', cents: 1_200_000 }, { code: '319', cents: 360_000 }, { code: '477', cents: 260_000 }], netCents: 999 },
  ];
  const lines = [
    { source: 'bill', accountCode: '319', contact: 'Made Up Wholesale', description: 'Chips - Crinkle Cut', netCents: 50_000, number: 'A1', date: '2026-09-04' },
    { source: 'bill', accountCode: '319', contact: 'Made Up Wholesale', description: 'Chips - Crinkle Cut', netCents: 70_000, number: 'A2', date: '2026-10-04' },
    { source: 'bill', accountCode: '319', contact: 'Made Up Wholesale', description: 'Hubdoc - 1', netCents: 10_000, number: 'A3', date: '2026-10-05' },
  ];
  const r = costReport({ store: 'prospect', accounts, months, lines });
  assert.deepEqual(r.months.map((m) => [m.month, m.agrees]), [['2026-09', true], ['2026-10', false]]); // October's made-up Xero total is wrong on purpose
  assert.equal(r.months[0].foodCost, 300_000);
  const chips = r.lines.find((l) => l.code === '3030');
  assert.deepEqual(chips.byMonth, { '2026-09': 50_000, '2026-10': 70_000 });
  assert.deepEqual(r.lines.find((l) => l.code === '3190').byMonth, { '2026-09': 250_000, '2026-10': 290_000 }); // the rest stays on "not split"
  assert.equal(r.problems.length, 0);

  const both = bothStores(r, { ...r, store: 'grove', months: r.months.slice(1), problems: [] });
  assert.deepEqual(both.months.map((m) => m.month), ['2026-10']); // only months both stores have
  assert.equal(both.months[0].sales, 2_400_000);
  assert.deepEqual(both.lines.find((l) => l.code === '3030').byMonth, { '2026-10': 140_000 });

  const html = costsPage({ saved: { readAt: '2026-11-01T00:00:00Z', reports: { prospect: r } }, view: 'prospect', month: '2026-09', canRead: true });
  assert.match(html, />Chips and frozen sides</); // "Food - " dropped inside the Food section
  assert.match(html, /\$500\.00/);
  assert.match(html, /agrees with Xero's own profit to the cent/);
  assert.match(costsPage({ saved: { reports: { prospect: r } }, view: 'prospect' }), /does not agree with Xero/); // latest month is October
  assert.doesNotMatch(html, /<script/);
});

test('an account with no code is reported, never guessed', () => {
  const accounts = chartOf('grove');
  const r = costReport({ store: 'grove', accounts, months: [{ month: '2026-10', rows: [{ accountId: 'no-such-account', name: 'Mystery', cents: 1234 }], netCents: 0 }] });
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0].why, /Mystery/);
});

test('the Costs page needs the owner sign-in and says when nothing has been read', async () => {
  const env = { BOOKS_TODAY: '2026-11-28', BOOKS_PUBLIC_URL: 'https://books.example', BOOKS_OWNER_PASSWORD: 'a made up owner password', BOOKS_KEY: 'ab'.repeat(32), BOOKS_DATA_DIR: mkdtempSync(join(tmpdir(), 'books-')) };
  const server = createBooksServer({ env, connections: { xero: null, mail: null } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/costs`, { redirect: 'manual' })).status, 303);
    const login = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base }, body: new URLSearchParams({ password: env.BOOKS_OWNER_PASSWORD }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const page = await fetch(`${base}/costs`, { headers: { cookie } });
    assert.equal(page.status, 200);
    const text = await page.text();
    assert.match(text, /Nothing read yet/);
    assert.match(text, /Connect each store to Xero/);
    assert.equal((await fetch(`${base}/costs/read`, { method: 'POST', redirect: 'manual', headers: { cookie, origin: 'https://elsewhere.example' } })).status, 403);
  } finally { server.close(); }
});
