// The ABN register check. Made-up businesses; the page is shaped like the register's "Current details" page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validAbn, parseAbnPage, lookupAbn, createAbnChecks } from '../src/abn-lookup.mjs';
import { supplierHistory, settleFromHistory, abnsToCheck, payeeWaitNote } from '../src/xero-history.mjs';

const NEW = '51824753556', OLD = '53004085616';
const page = ({ abn = NEW, entity = 'MADE UP HOLDINGS PTY LTD', status = 'Active from 29&nbsp;Aug&nbsp;2025', names = ['Crispy Oil SA'] } = {}) => `<html><head><title>Current details for ABN ${abn.replace(/(\d\d)(\d{3})(\d{3})(\d{3})/, '$1 $2 $3 $4')} | ABN Lookup</title></head><body>
  <table> <caption><span class="toggle open"></span>ABN details <span class="help"><a href="/Help/Glossary">help</a></span></caption><tbody>
  <tr> <th>Entity name:</th> <td> <span itemprop="legalName">${entity}</span> </td> </tr> <tr> <th>ABN status:</th> <td> ${status} </td> </tr></tbody> </table>
  ${names.length ? `<table> <caption><span class="toggle open"></span>Business name(s) <span class="help"><a href="/Help/Glossary#businessname">help</a></span></caption><tbody><tr> <td colspan="2"> A business name is the registered name a business operates under. </td> </tr>
  <tr> <th>Business name</th> <th>From</th> </tr>${names.map((n) => `<tr> <td> <a href="https://example.test/x" target="_blank">${n} <img alt="External site"></a> </td> <td> 05&nbsp;Dec&nbsp;2025 </td> </tr>`).join('')}</tbody></table>` : ''}
  <table> <caption>ASIC registration</caption> <tbody><tr> <td>000 000 000 <a href="https://example.test/y">View record</a></td> </tr></tbody></table></body></html>`;

test('an ABN is only valid when its check digits are right', () => {
  assert.equal(validAbn(NEW), true);
  assert.equal(validAbn('51 824 753 556'), true);
  assert.equal(validAbn('51824753557'), false);
  assert.equal(validAbn('1234'), false);
});

test('the register page gives the entity, whether it is active, and its registered names', () => {
  assert.deepEqual(parseAbnPage(page()), { abn: NEW, entityName: 'MADE UP HOLDINGS PTY LTD', active: true, status: 'Active from 29 Aug 2025', names: ['Crispy Oil SA'] });
  assert.equal(parseAbnPage(page({ status: 'Cancelled from 01&nbsp;Jul&nbsp;2024' })).active, false);
  assert.deepEqual(parseAbnPage('<html></html>'), { abn: null, entityName: null, active: false, status: null, names: [] });
});

test('a look-up asks one host with GET and refuses a page about another ABN', async () => {
  const calls = [];
  const fetcher = async (url, opts) => { calls.push([url, opts.method, opts.redirect]); return { status: 200, text: async () => page() }; };
  assert.equal((await lookupAbn('51 824 753 556', { fetcher })).entityName, 'MADE UP HOLDINGS PTY LTD');
  assert.deepEqual(calls, [[`https://abr.business.gov.au/ABN/View?abn=${NEW}`, 'GET', 'manual']]);
  await assert.rejects(lookupAbn(OLD, { fetcher }), /did not show this ABN/);
  await assert.rejects(lookupAbn('51824753557', { fetcher }), /not a valid ABN/);
  await assert.rejects(lookupAbn(NEW, { fetcher: async () => ({ status: 302, text: async () => '' }) }), /answered 302/);
});

test('look-ups are kept, so the register is asked once per ABN', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'abn-')); let asked = 0;
  const checks = createAbnChecks({ file: join(dir, 'abn.json'), fetcher: async () => { asked += 1; return { status: 200, text: async () => page() }; } });
  await checks.ensure([NEW]); await checks.ensure([NEW, 'junk']);
  assert.equal(asked, 1);
  assert.equal((await checks.all())[NEW].active, true);
});

const bills = Array.from({ length: 8 }, (_, i) => ({ Type: 'ACCPAY', Status: 'PAID', Contact: { ContactID: 'c1', Name: 'Crispy Oil SA' }, InvoiceNumber: `CO-${100 + i}`, Total: 1200, DateString: `2026-0${i + 1}-10T00:00:00` }));
const history = (abnChecks) => ({ ...supplierHistory({ bills, contacts: [{ ContactID: 'c1', TaxNumber: OLD }], today: '2026-12-05' }), abnChecks });
const waiting = { store: 'prospect', kind: 'invoice', issuer: { name: 'Crispy Oil SA', abn: NEW }, invoice: { number: 'CO-900', totalCents: 110000 }, decision: { action: 'enter-service-bill', ready: false, waitingOn: 'They are not on the confirmed payee list yet.' } };

test('a printed ABN that differs from the Xero contact is asked about, and settles only when the register names the same business', () => {
  assert.deepEqual(abnsToCheck([waiting], { prospect: history({}) }), [NEW]);
  assert.equal(settleFromHistory(waiting, history({})), null);
  assert.match(payeeWaitNote(waiting, history({})), /holds a different ABN/);
  const good = settleFromHistory(waiting, history({ [NEW]: { ok: true, active: true, entityName: 'MADE UP HOLDINGS PTY LTD', names: ['Crispy Oil SA'] } }));
  assert.equal(good.state, 'regular');
  assert.match(good.why, /ABN on the Xero contact is out of date: the invoice's ABN is MADE UP HOLDINGS PTY LTD, active/);
  // Not active, or registered under another name: still held.
  assert.equal(settleFromHistory(waiting, history({ [NEW]: { ok: true, active: false, entityName: 'MADE UP HOLDINGS PTY LTD', names: ['Crispy Oil SA'] } })), null);
  assert.equal(settleFromHistory(waiting, history({ [NEW]: { ok: true, active: true, entityName: 'SOMEONE ELSE PTY LTD', names: ['Other Trading'] } })), null);
  // A bill bigger than any of theirs is still for the owner.
  assert.equal(settleFromHistory({ ...waiting, invoice: { number: 'CO-901', totalCents: 990000 } }, history({ [NEW]: { ok: true, active: true, entityName: 'X', names: ['Crispy Oil SA'] } })).state, 'over-usual');
});
