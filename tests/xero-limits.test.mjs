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
