// The two emails Books may send by itself once the owner names them: a link invoice's PDF to Dext, and a request to resend an invoice
// a statement lists. All made up; nothing here touches the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSettings, mayWrite } from '../src/guard.mjs';
import { dextAddress, forwardToDext, dextKey } from '../src/dext-forward.mjs';
import { resendRequest, sendSupplierQuery, memorySent } from '../src/mailbox-send.mjs';

const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(2000, 32)]).toString('base64');
const audit = () => { const log = []; return { log, record: (e) => { log.push(e); return { seq: log.length }; } }; };
const mailbox = { mailbox: 'accounts@sample.example', store: 'grove', sendAccess: async () => ({ url: 'https://graph.microsoft.com/v1.0/me/sendMail', token: 't' }) };
const post = () => { const sentOut = []; return { sentOut, fetcher: async (url, o) => { sentOut.push([url, JSON.parse(o.body)]); return { status: 202 }; } }; };
const invoice = { kind: 'invoice', store: 'grove', supplier: null, issuer: { name: 'Sample Oil SA' }, invoice: { number: 'SO-1001', totalCents: 143120 } };

test('only the two named emails can be switched on by themselves, and the off switch still stops them', () => {
  const off = loadSettings({ BOOKS_MODE: 'shadow' }), on = loadSettings({ BOOKS_MODE: 'shadow', BOOKS_LIVE_EMAILS: 'forward-to-dext, ask-resend, email-supplier, pay' });
  assert.deepEqual(on.liveEmails, ['forward-to-dext', 'ask-resend']);
  assert.equal(mayWrite({ settings: off, store: 'grove', kind: 'email', action: 'forward-to-dext' }).allowed, false);
  assert.equal(mayWrite({ settings: on, store: 'grove', kind: 'email', action: 'forward-to-dext' }).allowed, true);
  assert.equal(mayWrite({ settings: on, store: 'grove', kind: 'email', action: 'email-supplier' }).allowed, false);
  assert.equal(mayWrite({ settings: on, store: 'grove', kind: 'xero', action: 'forward-to-dext' }).allowed, false);
  assert.equal(mayWrite({ settings: loadSettings({ BOOKS_LIVE_EMAILS: 'ask-resend', BOOKS_PAUSED: 'true' }), store: 'grove', kind: 'email', action: 'ask-resend' }).allowed, false);
});

test('a link invoice goes to the Dext address and nowhere else, once, as a PDF', async () => {
  assert.equal(dextAddress(' Sample.Store@dext.cc '), 'sample.store@dext.cc');
  for (const bad of ['someone@example.com', 'x@dext.cc.evil.example', 'a@dext.cc, b@evil.example', 'dext.cc', '']) assert.equal(dextAddress(bad), null, bad);
  const settings = loadSettings({ BOOKS_LIVE_EMAILS: 'forward-to-dext' }), a = audit(), sent = memorySent(), web = post();
  const go = (over = {}) => forwardToDext({ mailbox, to: 'sample.store@dext.cc', file: { data: pdf }, result: invoice, settings, audit: a, sent, fetcher: web.fetcher, ...over });
  await assert.rejects(go({ to: 'someone@example.com' }), /not a Dext/);
  await assert.rejects(go({ file: { data: Buffer.from('<html>').toString('base64') } }), /Only a PDF/);
  assert.deepEqual(await go(), { done: true, reason: undefined });
  const [url, body] = web.sentOut[0];
  assert.equal(url, 'https://graph.microsoft.com/v1.0/me/sendMail');
  assert.deepEqual([body.message.toRecipients.map((r) => r.emailAddress.address), body.message.attachments.length, body.message.attachments[0].contentType, body.message.attachments[0].name], [['sample.store@dext.cc'], 1, 'application/pdf', 'sampleoilsa-so1001.pdf']);
  assert.equal((await go()).reason, 'already sent'); assert.equal(web.sentOut.length, 1); assert.equal(sent.has(dextKey(invoice)), true);
  assert.doesNotMatch(JSON.stringify(a.log), /sample\.store@/);
  // Not switched on: logged as would-send, nothing leaves, and it can still go later.
  const quiet = post(), later = memorySent();
  assert.equal((await forwardToDext({ mailbox, to: 'sample.store@dext.cc', file: { data: pdf }, result: invoice, settings: loadSettings({}), audit: audit(), sent: later, fetcher: quiet.fetcher })).done, false);
  assert.deepEqual([quiet.sentOut.length, later.has(dextKey(invoice))], [0, false]);
});

test('a supplier is asked once per invoice to resend what their statement lists and Stax never received', async () => {
  const miss = (reference, cents) => ({ code: 'statement-missing-invoice', to: 'supplier', reference, cents, message: 'x' });
  const statement = { kind: 'statement', store: 'grove', supplier: { id: 'sup-1', name: 'Sample Wholesale' }, statement: { date: '2026-11-30' }, check: { issues: [miss('SW-501', 256716), miss('SW-502', 117518), { code: 'statement-amount-differs', to: 'supplier', reference: 'SW-400', message: 'y' }] }, flags: [] };
  const supplier = { name: 'Sample Wholesale', emails: ['Orders@sample-wholesale.example'] }, sent = memorySent();
  const { email } = resendRequest(statement, supplier, { sent, have: (r) => r === 'SW-502' });
  assert.deepEqual([email.to, email.subject, email.keys], [['orders@sample-wholesale.example'], 'Please resend invoice SW-501 (Stax Burger Co Golden Grove)', ['resend|grove|sup-1|sw501']]);
  assert.match(email.body, /- SW-501 \(\$2,567\.16\)/); assert.doesNotMatch(email.body, /SW-502|SW-400/);
  const web = post(), settings = loadSettings({ BOOKS_LIVE_EMAILS: 'ask-resend' });
  assert.equal((await sendSupplierQuery({ mailbox, email, settings, audit: audit(), sent, fetcher: web.fetcher, action: 'ask-resend' })).done, true);
  assert.equal(web.sentOut.length, 1);
  assert.equal(resendRequest(statement, supplier, { sent, have: (r) => r === 'SW-502' }).reason, 'nothing to ask for');
  // The same email under the general supplier-query name does not go: only the named kind is switched on.
  const other = post(); assert.equal((await sendSupplierQuery({ mailbox, email: { ...email, key: 'k2', keys: ['k2'] }, settings, audit: audit(), sent: memorySent(), fetcher: other.fetcher })).done, false); assert.equal(other.sentOut.length, 0);
  // Anything about bank details, no address on file, or an unknown sender: nobody is written to.
  assert.equal(resendRequest({ ...statement, flags: [{ code: 'bank-change-notice' }] }, supplier).email, null);
  assert.equal(resendRequest(statement, { name: 'Sample Wholesale', emails: [] }).reason, 'no email address held for this supplier');
  assert.equal(resendRequest({ ...statement, supplier: null }, supplier).email, null);
});
