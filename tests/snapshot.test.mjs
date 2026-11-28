import test from 'node:test';
import assert from 'node:assert/strict';
import { weekResult, combineWeeks } from '../src/performance.mjs';
import { reconcileTakings } from '../src/takings.mjs';
import { buildSnapshot } from '../src/snapshot.mjs';
import { createBooksServer } from '../src/server.mjs';
import { sampleBooks } from '../fixtures/sample.mjs';

const weekDates = ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-21', '2026-11-22'];
const pos = weekDates.map((date) => ({ date, tender: 'eftpos', grossCents: 110000 }));
const bank = weekDates.map((date) => ({ id: date, date, tender: 'eftpos', amountCents: 110000 }));
const base = { weekEnding: '2026-11-22', weekDates, pos, stock: { openingCents: 200000, purchasesCents: 230000, closingCents: 220000 }, payRun: { posted: true, wagesCents: 175000, superCents: 21000 }, runningCents: 140000 };

test('performance: a closed week gives the true result from matched and posted figures', () => {
  const takings = reconcileTakings({ pos, bank, today: '2026-11-28' });
  const r = weekResult({ ...base, takings });
  assert.equal(r.final, true);
  assert.equal(r.salesCents, 700000); // $7,700 at the till, GST out
  assert.equal(r.foodCents, 210000); // 2,000 + 2,300 - 2,200
  assert.equal(r.foodBasis, 'counted');
  assert.equal(r.labourCents, 196000);
  assert.equal(r.profitCents, 700000 - 210000 - 196000 - 140000);
  assert.equal(r.foodPct, 30);
  assert.equal(r.labourPct, 28);
  assert.equal(r.marginPct, 22);
});

test('performance: an open week shows no profit and says exactly why', () => {
  const short = bank.map((b, i) => (i === 3 ? { ...b, amountCents: 100000 } : b));
  const takings = reconcileTakings({ pos, bank: short, today: '2026-11-28' });
  const r = weekResult({ ...base, takings, payRun: { posted: false, wagesCents: 0, superCents: 0 }, stock: { ...base.stock, closingCents: null }, invoicesOutstanding: 1 });
  assert.equal(r.final, false);
  assert.equal(r.profitCents, null);
  assert.equal(r.marginPct, null);
  assert.equal(r.foodBasis, 'purchases');
  assert.deepEqual(r.open, ['1 day of takings not matched to the bank', 'pay run not posted', '1 supplier invoice not in yet', 'stock not counted']);
});

test('performance: delivery app commission comes off profit, and two stores add up', () => {
  const uberPos = weekDates.map((date) => ({ date, tender: 'uber', grossCents: 110000 }));
  const payout = [{ id: 'u', date: '2026-11-24', tender: 'uber', amountCents: 539000, feeCents: 231000, coversFrom: weekDates[0], coversTo: weekDates[6] }];
  const takings = reconcileTakings({ pos: uberPos, bank: payout, today: '2026-11-28' });
  const r = weekResult({ ...base, pos: uberPos, takings });
  assert.equal(r.final, true);
  assert.equal(r.feesCents, 210000);
  assert.equal(r.profitCents, 700000 - 210000 - 196000 - 210000 - 140000);
  const both = combineWeeks([r, weekResult({ ...base, takings: reconcileTakings({ pos, bank, today: '2026-11-28' }) })]);
  assert.equal(both.salesCents, 1400000);
  assert.equal(both.final, true);
  assert.equal(both.profitCents, r.profitCents + 154000);
});

test('snapshot: the dashboard figures come out of the real checks', () => {
  const snap = buildSnapshot(sampleBooks('2026-11-28'));
  assert.equal(snap.sample, true);
  assert.deepEqual(snap.holds.map((h) => [h.store, h.kind]), [['grove', 'Bank details changed'], ['prospect', '$25.00 short at close'], ['prospect', 'Over the per-bill cap'], ['grove', 'First pay']]);
  // The nightly till count: Prospect was $25 short at one close, Golden Grove counted every night.
  assert.equal(snap.stores.prospect.nightly.countedNights, 6);
  assert.equal(snap.stores.prospect.nightly.totalNights, 7);
  assert.equal(snap.stores.prospect.nightly.varianceCents, -2500);
  assert.deepEqual(snap.stores.prospect.nightly.nights.find((n) => n.status === 'variance').lines.map((l) => l.tender), ['cash']);
  assert.equal(snap.stores.grove.nightly.countedNights, 7);
  for (const key of ['prospect', 'grove']) {
    const weeks = snap.stores[key].weeks;
    assert.equal(weeks.length, 9);
    assert.ok(weeks.slice(0, 8).every((w) => w.final && w.profitCents != null), 'eight closed weeks');
    assert.equal(weeks[8].final, false);
    assert.equal(weeks[8].profitCents, null);
  }
  assert.equal(snap.stores.grove.takings.outCents, 4000);
  assert.equal(snap.stores.prospect.takings.outCents, 0);
  assert.equal(snap.stores.grove.out.payRunCanPost, false);
  assert.equal(snap.stores.prospect.out.payRunCanPost, true);
  const lastBoth = snap.both.weeks[7];
  assert.equal(lastBoth.profitCents, snap.stores.prospect.weeks[7].profitCents + snap.stores.grove.weeks[7].profitCents);
  assert.deepEqual(snap.prices.map((p) => [p.sku, p.direction]).sort(), [['BOX', 'down'], ['BUNS', 'up'], ['CHICK', 'up'], ['LETT', 'down']]);
  // The frozen supplier's bill never reaches the payment run.
  assert.ok(!JSON.stringify(snap.stores.grove.out).includes('P-48213'));
});

test('server: serves the page and the numbers, and the off switch works in test mode only', async () => {
  const server = createBooksServer({ env: { BOOKS_TODAY: '2026-11-28' } });
  await new Promise((r) => server.listen(0, r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await fetch(`${url}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<title>Stax Books<\/title>/);
    const snap = await (await fetch(`${url}/api/dashboard`)).json();
    assert.equal(snap.paused, false);
    assert.equal((await (await fetch(`${url}/api/pause`, { method: 'POST' })).json()).paused, true);
    assert.equal((await (await fetch(`${url}/api/dashboard`)).json()).paused, true);
    assert.equal((await fetch(`${url}/nope`)).status, 404);
  } finally { server.close(); }

  const live = createBooksServer({ env: { BOOKS_MODE: 'shadow' } });
  await new Promise((r) => live.listen(0, r));
  try {
    assert.equal((await fetch(`http://127.0.0.1:${live.address().port}/api/pause`, { method: 'POST' })).status, 403);
  } finally { live.close(); }
});
