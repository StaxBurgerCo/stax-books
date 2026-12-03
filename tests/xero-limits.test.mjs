import test from 'node:test';
import assert from 'node:assert/strict';
import { createXero } from '../src/xero.mjs';

const link = (tenantId, fetcher, sleeps = []) => createXero({ store: 'prospect', tenantId, getAccessToken: async () => 'token', settings: { mode: 'test' }, audit: { record() {} }, fetcher, sleep: async (ms) => { sleeps.push(ms); } });

test('xero limits: a per-minute refusal waits as long as Xero says and carries on', async () => {
  let n = 0;
  const sleeps = [];
  const client = link('t-minute', async () => { n += 1; return n < 6 ? new Response('', { status: 429, headers: { 'retry-after': '7', 'x-rate-limit-problem': 'minute' } }) : Response.json({ Contacts: [{ ContactID: 'c-1' }] }); }, sleeps);
  assert.equal((await client.contacts()).length, 1);
  assert.deepEqual(sleeps, [7000, 7000, 7000, 7000, 7000]);
});

test('xero limits: once the day is used up, Books says so and makes no more calls until it is back', async () => {
  let n = 0;
  const client = link('t-day', async () => { n += 1; return new Response('', { status: 429, headers: { 'retry-after': '3600', 'x-rate-limit-problem': 'day' } }); });
  await assert.rejects(() => client.contacts(), (e) => e.dailyLimit === true && /daily allowance/.test(e.message));
  await assert.rejects(() => client.accounts(), (e) => e.dailyLimit === true);
  assert.equal(n, 1);
});

test('xero limits: accounting lists are asked for 1,000 a page and stop at the last page Xero names', async () => {
  const urls = [];
  const client = link('t-pages', async (url) => { urls.push(String(url)); const page = Number(new URL(url).searchParams.get('page')); return Response.json({ pagination: { page, pageSize: 1000, pageCount: 2 }, BankTransactions: Array.from({ length: page === 1 ? 1000 : 400 }, (_, i) => ({ BankTransactionID: `${page}-${i}` })) }); });
  assert.equal((await client.moneyInAndOut({ from: '2026-01-01' })).length, 1400);
  assert.equal(urls.length, 2);
  assert.match(urls[0], /pageSize=1000&page=1$/);
});

test('xero ledger: the first read takes the window, later reads ask only for what changed, and no bank details are kept', async () => {
  const { withLedger } = await import('../src/xero-ledger.mjs');
  const { mkdtempSync, readFileSync } = await import('node:fs'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'books-ledger-'));
  const asked = [];
  let clock = Date.parse('2026-12-02T02:00:00Z');
  const tx = (id, day, extra = {}) => ({ BankTransactionID: id, Type: 'SPEND', Status: 'AUTHORISED', DateString: `${day}T00:00:00`, BankAccount: { Code: '090', BankAccountNumber: '012345 99887766' }, ...extra });
  const fetcher = async (url, init) => {
    const u = new URL(url); asked.push({ path: u.pathname, since: init.headers['if-modified-since'] ?? null, where: u.searchParams.get('where') });
    if (!u.pathname.endsWith('/BankTransactions')) return Response.json({});
    return Response.json({ BankTransactions: asked.length === 1 ? [tx('a', '2026-11-01'), tx('b', '2026-06-01')] : [tx('a', '2026-11-01', { Status: 'DELETED' }), tx('c', '2026-12-01')] });
  };
  const make = () => withLedger(link('t-ledger', fetcher), { dir, tenantId: 't-ledger', store: 'prospect', now: () => clock });
  assert.deepEqual((await make().moneyInAndOut({ from: '2026-10-01' })).map((t) => t.BankTransactionID), ['a']);
  assert.deepEqual((await make().moneyInAndOut({ from: '2026-01-01' })).map((t) => t.BankTransactionID), ['a', 'b']);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].where, null);
  assert.doesNotMatch(readFileSync(join(dir, 'xero-ledger-prospect-money.json'), 'utf8'), /99887766/);
  clock += 20 * 60000;
  const later = await make().moneyInAndOut({ from: '2026-10-01' });
  assert.deepEqual(later.map((t) => `${t.BankTransactionID}:${t.Status}`), ['a:DELETED', 'c:AUTHORISED']);
  assert.equal(asked.length, 2);
  assert.equal(new Date(asked[1].since).getTime(), Date.parse('2026-12-02T01:55:00Z'));
  // A date before the window goes to Xero itself.
  await make().moneyInAndOut({ from: '2024-01-01' });
  assert.match(asked[2].where, /2024/);
});
