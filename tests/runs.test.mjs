import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuns } from '../src/runs.mjs';

const settings = { mode: 'test', paused: false };
const audit = { rows: [], record(row) { this.rows.push(row); } };
const dir = () => mkdtempSync(join(tmpdir(), 'books-runs-'));

test('runs: with nothing set up, both jobs wait and say why, and nothing is fetched', async () => {
  let calls = 0;
  const runs = createRuns({ env: { BOOKS_DATA_DIR: dir() }, audit, settings, fetcher: async () => { calls += 1; throw new Error('no network in tests'); } });
  const [invoices, closes] = runs.status();
  assert.equal(invoices.state, 'waiting');
  assert.match(invoices.detail, /mailboxes are not set up/);
  assert.equal(closes.state, 'waiting');
  assert.deepEqual(await runs.closes.runOnce(), { skipped: 'the Kitchen feed is not set up' });
  runs.start()();
  assert.equal(calls, 0);
});

test('runs: the invoice run waits for a connected mailbox, then the reader, and marks nothing seen', async () => {
  const mailbox = (connected) => ({ store: 'prospect', mailbox: 'accounts@example.com', status: () => ({ connected }) });
  const off = createRuns({ env: { BOOKS_DATA_DIR: dir(), BOOKS_INVOICE_DB: ':memory:' }, mail: { prospect: mailbox(false) }, audit, settings, fetcher: async () => { throw new Error('no network in tests'); } });
  assert.match(off.status()[0].detail, /No mailbox is connected/);
  const on = createRuns({ env: { BOOKS_DATA_DIR: dir(), BOOKS_INVOICE_DB: ':memory:' }, mail: { prospect: mailbox(true) }, audit, settings, fetcher: async () => { throw new Error('no network in tests'); } });
  assert.match(on.status()[0].detail, /Invoice reading is not set up/);
  assert.deepEqual(await on.invoices.runOnce(), { skipped: 'invoice reading is not set up' });
});

test('runs: the till close pull only reads (GET), keeps what it read and reports failures plainly', async () => {
  const asked = [];
  const fetcher = async (url, init = {}) => {
    asked.push({ url: String(url), method: init.method ?? 'GET' });
    return new Response(JSON.stringify({ error: 'off' }), { status: 503, headers: { 'content-type': 'application/json' } });
  };
  const runs = createRuns({ env: { BOOKS_DATA_DIR: dir(), BOOKS_TODAY: '2026-11-28', BOOKS_CLOSE_DAYS: '2', BOOKS_KITCHEN_URL: 'https://kitchen.example.com', BOOKS_FEED_TOKEN: 'k'.repeat(40) }, audit, settings, fetcher });
  const out = await runs.closes.runOnce();
  assert.ok(asked.length > 0 && asked.every((a) => a.method === 'GET'));
  assert.equal(out.read, 0);
  assert.ok(out.failed > 0);
  assert.equal(runs.status()[1].state, 'failed');
});
