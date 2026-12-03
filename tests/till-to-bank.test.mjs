import test from 'node:test';
import assert from 'node:assert/strict';
import { salesDeposits, tillToBank } from '../src/till-to-bank.mjs';
import { buildLiveSnapshot } from '../src/live-snapshot.mjs';

const accounts = [{ Code: '211', Name: 'Sales - Tyro' }, { Code: '213', Name: 'Sales - Loke' }, { Code: '210', Name: 'Sales - Cash' }, { Code: '404', Name: 'Bank Fees' }, { Code: '300', Name: 'Card Fees' }];
const money = (id, date, code, amount, extra = {}) => ({ BankTransactionID: id, Type: 'RECEIVE', Status: 'AUTHORISED', DateString: `${date}T00:00:00`, LineAmountTypes: 'Inclusive', IsReconciled: true, LineItems: [{ AccountCode: code, LineAmount: amount, TaxAmount: Math.round(amount / 11 * 100) / 100 }], ...extra });
const feed = (date, card, loke = 0) => ({ schema: 'stax-books-close', version: 1, site: 'prospect', date, closed: card != null, pulledAt: `${date}T22:00:00Z`,
  reconciliations: card == null ? [] : [{ id: `c-${date}`, level: 'site', createdAt: `${date}T12:45:00Z`, payments: [{ name: 'Tyro', sales: { recordedCents: card, countedCents: card } }, ...(loke ? [{ name: 'Loke', sales: { recordedCents: loke, countedCents: null } }] : [])] }] });

test('sales deposits: only money received on a sales account, as a day, a way of paying and an amount', () => {
  const rows = salesDeposits([
    money('t1', '2026-11-24', '211', 3553), money('t2', '2026-11-24', '213', 410.5), money('t3', '2026-11-25', '404', 99), money('t4', '2026-11-25', '300', 50),
    money('t5', '2026-11-25', '211', 100, { Type: 'SPEND' }), money('t6', '2026-11-25', '211', 100, { Status: 'DELETED' }),
    money('t7', '2026-11-26', '210', 200, { LineAmountTypes: 'Exclusive', LineItems: [{ AccountCode: '210', LineAmount: 200, TaxAmount: 20 }] })], accounts);
  assert.deepEqual(rows.map((r) => [r.id, r.date, r.tender, r.amountCents]), [['t1#0', '2026-11-24', 'eftpos', 355300], ['t2#0', '2026-11-24', 'loke', 41050], ['t7#0', '2026-11-26', 'cash', 22000]]);
});

test('till to bank: a night is in the bank only on an exact card deposit; nights past the newest deposit wait; the rest are not found', () => {
  const feeds = [feed('2026-11-20', 300000, 20000), feed('2026-11-21', 450000), feed('2026-11-22', 450000), feed('2026-11-23', 280000), feed('2026-11-24', null), feed('2026-11-27', 310000), feed('2026-11-30', 290000)];
  const dep = (id, date, cents, tender = 'eftpos') => ({ id, date, tender, amountCents: cents, reconciled: true });
  const deposits = [dep('a', '2026-11-24', 300000), dep('b', '2026-11-25', 450000), dep('c', '2026-11-25', 450000), dep('d', '2026-11-26', 279000), dep('e', '2026-12-01', 310000), dep('l', '2026-11-25', 18800, 'loke')];
  const out = tillToBank({ feeds, deposits, today: '2026-12-02' });
  assert.deepEqual(out.nights.map((n) => [n.date, n.status, n.bankedOn]), [['2026-11-20', 'matched', '2026-11-24'], ['2026-11-21', 'matched', '2026-11-25'], ['2026-11-22', 'matched', '2026-11-25'],
    ['2026-11-23', 'not-found', null], ['2026-11-27', 'matched', '2026-12-01'], ['2026-11-30', 'waiting', null]]);
  assert.deepEqual([out.matched, out.waiting, out.notFound, out.outCents, out.bankedTo], [4, 1, 1, 280000, '2026-12-01']);
  assert.deepEqual(out.extra, [{ date: '2026-11-26', amountCents: 279000 }]);
  assert.deepEqual(out.others, [{ tender: 'loke', deposits: 1, bankedCents: 18800, tillCents: 20000 }]);
  // No bank lines read at all: every night waits, none is called missing.
  assert.deepEqual(tillToBank({ feeds, deposits: [], today: '2026-12-02' }).nights.map((n) => n.status), Array(6).fill('waiting'));
  const snap = buildLiveSnapshot({ today: '2026-12-02', closes: { prospect: feeds }, deposits: { prospect: { at: '2026-12-02T00:00:00Z', deposits } } });
  assert.equal(snap.stores.prospect.cardBank.matched, 4);
  assert.equal(snap.stores.grove.cardBank, null);
  assert.equal(snap.stores.prospect.takings, null);
});

test('till to bank: two nights next to each other paid as one deposit are both in the bank', () => {
  const feeds = [feed('2026-11-16', 300000), feed('2026-11-17', 297500), feed('2026-11-18', 234200), feed('2026-11-19', 280000)];
  const dep = (id, date, cents) => ({ id, date, tender: 'eftpos', amountCents: cents, reconciled: true });
  const out = tillToBank({ feeds, deposits: [dep('a', '2026-11-17', 300000), dep('b', '2026-11-19', 531700), dep('c', '2026-11-20', 280000)], today: '2026-12-02' });
  assert.deepEqual(out.nights.map((n) => [n.date, n.status, n.bankedOn]), [['2026-11-16', 'matched', '2026-11-17'], ['2026-11-17', 'matched', '2026-11-19'], ['2026-11-18', 'matched', '2026-11-19'], ['2026-11-19', 'matched', '2026-11-20']]);
  assert.deepEqual([out.notFound, out.extra], [0, []]);
});

test('till to bank: two nights and two deposits that split the same money at a different minute are in the bank', () => {
  const feeds = [feed('2026-11-17', 297500), feed('2026-11-18', 234200), feed('2026-11-19', 280000)];
  const dep = (id, date, cents) => ({ id, date, tender: 'eftpos', amountCents: cents, reconciled: true });
  const out = tillToBank({ feeds, deposits: [dep('a', '2026-11-18', 298300), dep('b', '2026-11-19', 233400), dep('c', '2026-11-20', 280000)], today: '2026-12-02' });
  assert.deepEqual(out.nights.map((n) => [n.date, n.status, n.bankedOn]), [['2026-11-17', 'matched', '2026-11-18'], ['2026-11-18', 'matched', '2026-11-19'], ['2026-11-19', 'matched', '2026-11-20']]);
  assert.deepEqual([out.notFound, out.extra], [0, []]);
  // Two deposits that do not add up to the two nights are still not found.
  assert.equal(tillToBank({ feeds, deposits: [dep('a', '2026-11-18', 298300), dep('b', '2026-11-19', 233000), dep('c', '2026-11-25', 1)], today: '2026-12-02' }).notFound >= 2, true);
});
