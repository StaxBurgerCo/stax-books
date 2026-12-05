// Opening an invoice link from an email: only the two invoicing services, only https, every redirect checked, only a real PDF kept.
// All made up; nothing here touches the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { allowedLink, invoiceLinks, fetchLinkedInvoice, storedPdf } from '../src/invoice-links.mjs';

const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(2000, 32)]);
const answer = (status, body = '', headers = {}) => ({ status, ok: status >= 200 && status < 300, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, arrayBuffer: async () => { const b = Buffer.from(body); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); } });
const web = (pages) => { const asked = []; const fetcher = async (url, o) => { asked.push([url, o.method, o.redirect]); const p = pages[url]; if (!p) return answer(404); return p; }; return { fetcher, asked }; };

test('only https addresses on the invoicing services are ever allowed', () => {
  assert.equal(allowedLink('https://app.tradifyhq.com/i/abc'), true);
  assert.equal(allowedLink('https://apps.myob.com/invoice/1'), true);
  for (const bad of ['http://app.tradifyhq.com/i/abc', 'https://tradifyhq.com.evil.example/i', 'https://evil.example/?u=https://app.tradifyhq.com', 'https://user:pw@app.tradifyhq.com/i', 'https://app.tradifyhq.com:8443/i', 'https://nottradifyhq.com/i', 'file:///etc/passwd', 'not a link'])
    assert.equal(allowedLink(bad), false, bad);
  const body = '<a href="https://evil.example/pay-now">Pay</a> <a href="https://app.tradifyhq.com/unsubscribe">x</a> <a href="https://app.tradifyhq.com/view/invoice/abc?x=1&amp;y=2">View invoice</a>';
  assert.deepEqual(invoiceLinks(body), ['https://app.tradifyhq.com/view/invoice/abc?x=1&y=2']);
});

test('a link straight to a PDF is read; a page is looked at once for a PDF on the same services', async () => {
  const direct = web({ 'https://app.tradifyhq.com/view/invoice/abc': answer(200, pdf, { 'content-type': 'application/pdf' }) });
  const got = await fetchLinkedInvoice({ text: 'See https://app.tradifyhq.com/view/invoice/abc', fetcher: direct.fetcher });
  assert.deepEqual([got.file.type, got.file.kind, got.file.viaLink, Buffer.from(got.file.data, 'base64').subarray(0, 5).toString()], ['application/pdf', 'pdf', 'app.tradifyhq.com', '%PDF-']);
  assert.deepEqual(direct.asked, [['https://app.tradifyhq.com/view/invoice/abc', 'GET', 'manual']]);
  const page = web({ 'https://app.tradifyhq.com/view/invoice/abc': answer(200, '<html><a href="https://files.tradifyhq.com/download/abc.pdf">Download PDF</a><a href="https://evil.example/x.pdf">x</a></html>', { 'content-type': 'text/html' }),
    'https://files.tradifyhq.com/download/abc.pdf': answer(200, pdf, { 'content-type': 'application/octet-stream' }) });
  assert.equal((await fetchLinkedInvoice({ text: 'https://app.tradifyhq.com/view/invoice/abc', fetcher: page.fetcher })).file.viaLink, 'files.tradifyhq.com');
  assert.equal(page.asked.some(([u]) => u.includes('evil')), false);
});

test('a redirect off the services, a page with no PDF, something that is not a PDF and an email with no allowed link all give nothing', async () => {
  const off = web({ 'https://app.tradifyhq.com/view/invoice/abc': answer(302, '', { location: 'https://evil.example/invoice.pdf' }), 'https://evil.example/invoice.pdf': answer(200, pdf) });
  const led = await fetchLinkedInvoice({ text: 'https://app.tradifyhq.com/view/invoice/abc', fetcher: off.fetcher });
  assert.deepEqual([led.file, led.why], [null, 'the link led outside the invoicing service']);
  assert.equal(off.asked.length, 1);
  const signIn = web({ 'https://app.tradifyhq.com/view/invoice/abc': answer(200, '<html>Please sign in</html>', { 'content-type': 'text/html' }) });
  assert.match((await fetchLinkedInvoice({ text: 'https://app.tradifyhq.com/view/invoice/abc', fetcher: signIn.fetcher })).why, /web page with no PDF/);
  assert.equal((await fetchLinkedInvoice({ text: 'Pay at https://evil.example/invoice.pdf', fetcher: off.fetcher })).file, null);
  // The service being down is worth another try later.
  const down = web({ 'https://app.tradifyhq.com/view/invoice/abc': answer(503) });
  assert.equal((await fetchLinkedInvoice({ text: 'https://app.tradifyhq.com/view/invoice/abc', fetcher: down.fetcher })).passing, true);
});

test('a page with no PDF leaves only its shape: hosts and paths, with every token taken out', async () => {
  const { linkShape } = await import('../src/invoice-links.mjs');
  assert.equal(linkShape('https://app.tradifyhq.com/i/AbC123xyz987QQ/view?token=SECRETsecret123&x=1'), 'app.tradifyhq.com/i/{id}/view?token&x');
  const page = web({ 'https://app.tradifyhq.com/i/AbC123xyz987QQ': answer(200, '<html><title>Invoice 123 - Made Up Co</title><script src="https://cdn.tradifyhq.com/app.js"></script><script>fetch("/api/v2/invoices/AbC123xyz987QQ/pdf?key=SECRETsecret123")</script></html>', { 'content-type': 'text/html' }) });
  const got = await fetchLinkedInvoice({ text: 'https://app.tradifyhq.com/i/AbC123xyz987QQ', fetcher: page.fetcher });
  assert.equal(got.file, null);
  assert.deepEqual([got.seen.page, got.seen.hosts, got.seen.paths], ['app.tradifyhq.com/i/{id}', ['cdn.tradifyhq.com'], ['app.tradifyhq.com/api/v2/invoices/{id}/pdf?key']]);
  assert.doesNotMatch(JSON.stringify(got.seen), /SECRET|AbC123|123/);
});

test('the advertising link in the footer is never followed, and every link in the email is kept by shape only', async () => {
  const text = '<a href="https://click.mailer.example/ls/click?upn=SECRETtoken1234567890">View invoice</a> <a href="https://www.tradifyhq.com/?utm_source=invoice&utm_medium=email">Powered by Tradify</a>';
  assert.deepEqual(invoiceLinks(text), []);
  const none = web({});
  const got = await fetchLinkedInvoice({ text, fetcher: none.fetcher });
  assert.deepEqual([got.file, none.asked.length, got.seen.emailLinks], [null, 0, ['click.mailer.example/ls/click?upn', 'www.tradifyhq.com/?utm_source&utm_medium']]);
  assert.doesNotMatch(JSON.stringify(got), /SECRET/);
});

test('a button that does something (already paid, accept, pay) is never followed; an invoice link with advertising keys still is', () => {
  const text = 'https://app.tradifyhq.com/invoice/Abc123456789xyz?utm_source=x&utm_medium=email https://app.tradifyhq.com/invoice/Abc123456789xyz?utm_source=x&already_paid=1 https://app.tradifyhq.com/invoice/Abc123456789xyz/accept https://app.tradifyhq.com/pay/Abc123456789xyz https://www.tradifyhq.com/?utm_source=x';
  assert.deepEqual(invoiceLinks(text), ['https://app.tradifyhq.com/invoice/Abc123456789xyz?utm_source=x&utm_medium=email']);
});

test('the invoice button site: invoice pages only, and a PDF address written from the site root is found', async () => {
  assert.equal(allowedLink('https://tradehq.com.au/invoice/Abc123456789xyz?utm_source=x'), true);
  for (const bad of ['https://tradehq.com.au/', 'https://tradehq.com.au/login', 'https://tradehq.com.au/files/x.pdf', 'http://tradehq.com.au/invoice/x', 'https://tradehq.com.au.evil.example/invoice/x']) assert.equal(allowedLink(bad), false, bad);
  const text = 'https://tradehq.com.au/invoice/Abc123456789xyz?utm_source=x https://tradehq.com.au/invoice/Abc123456789xyz?utm_source=x&already_paid=1 https://www.tradifyhq.com/?utm_source=x';
  assert.deepEqual(invoiceLinks(text), ['https://tradehq.com.au/invoice/Abc123456789xyz?utm_source=x']);
  const site = web({ 'https://tradehq.com.au/invoice/Abc123456789xyz?utm_source=x': answer(200, '<html><a href="/invoice/Abc123456789xyz/pdf">Download PDF</a><a href="/invoice/Abc123456789xyz/pay">Pay now</a><a href="/files/other.pdf">x</a></html>', { 'content-type': 'text/html' }),
    'https://tradehq.com.au/invoice/Abc123456789xyz/pdf': answer(200, pdf, { 'content-type': 'application/pdf' }) });
  const got = await fetchLinkedInvoice({ text, fetcher: site.fetcher });
  assert.equal(got.file.viaLink, 'tradehq.com.au');
  assert.deepEqual(site.asked.map(([u]) => u), ['https://tradehq.com.au/invoice/Abc123456789xyz?utm_source=x', 'https://tradehq.com.au/invoice/Abc123456789xyz/pdf']);
});

test('a page that keeps its PDF on a storage host shows that address by shape: bucket kept, file name and signature values gone', async () => {
  const page = web({ 'https://tradehq.com.au/invoice/Abc123456789xyz': answer(200, '<html><script>PDFObject.embed("https://s3.us-west-1.amazonaws.com/made-up-bucket/acct9988/Invoice-MadeUp-123.pdf?X-Amz-Signature=SECRETsig&X-Amz-Expires=600", "#v")</script></html>', { 'content-type': 'text/html' }) });
  const got = await fetchLinkedInvoice({ text: 'https://tradehq.com.au/invoice/Abc123456789xyz', fetcher: page.fetcher });
  assert.deepEqual([got.file, page.asked.length], [null, 1]); // the storage host is not allowed, so it is never opened
  assert.deepEqual(got.seen.all, ['s3.us-west-1.amazonaws.com/made-up-bucket/{id}/{id}.pdf?X-Amz-Signature&X-Amz-Expires']);
  assert.doesNotMatch(JSON.stringify(got.seen), /SECRET|MadeUp|9988/);
});

test('the PDF in Tradify\'s file store is read only from a tradehq invoice page, and nothing else on Amazon is', async () => {
  const good = 'https://s3.us-west-1.amazonaws.com/attachments.tradehq.com/acct9988/Invoice-MadeUp-123.pdf?X-Amz-Signature=madeupsig&X-Amz-Expires=600';
  assert.equal(storedPdf(good), true);
  for (const bad of ['https://s3.us-west-1.amazonaws.com/made-up-bucket/a/b.pdf', 'https://s3.us-west-1.amazonaws.com/attachments.tradehq.com/a/b.html', 'https://s3.us-west-1.amazonaws.com/attachments.tradehq.com/../other/b.pdf', 'https://s3.us-west-1.amazonaws.com/attachments.tradehq.com/a/b.exe?x=.pdf', 'http://s3.us-west-1.amazonaws.com/attachments.tradehq.com/a/b.pdf', 'https://s3.us-east-1.amazonaws.com/attachments.tradehq.com/a/b.pdf', 'https://s3.us-west-1.amazonaws.com.evil.example/attachments.tradehq.com/a/b.pdf', 'https://attachments.tradehq.com/a/b.pdf'])
    assert.equal(storedPdf(bad), false, bad);
  assert.equal(allowedLink(good), false);
  // From an email it is never opened.
  const mail = web({ [good]: answer(200, pdf, { 'content-type': 'application/pdf' }) });
  const fromMail = await fetchLinkedInvoice({ text: `Your invoice: ${good}`, fetcher: mail.fetcher });
  assert.equal(fromMail.file, null); assert.deepEqual(mail.asked, []);
  // From the invoice page it is, with its signed query untouched (written with &amp; or as JSON in the page).
  for (const written of [good.replace(/&/g, '&amp;'), good.replace(/&/g, '\\u0026').replace(/\//g, '\\/')]) {
    const site = web({ 'https://tradehq.com.au/invoice/Abc123456789xyz': answer(200, `<html><script>PDFObject.embed("${written}", "#v")</script><a href="https://s3.us-west-1.amazonaws.com/made-up-bucket/x.pdf">x</a></html>`, { 'content-type': 'text/html' }), [good]: answer(200, pdf, { 'content-type': 'application/pdf' }) });
    const got = await fetchLinkedInvoice({ text: 'https://tradehq.com.au/invoice/Abc123456789xyz', fetcher: site.fetcher });
    assert.deepEqual([got.file.kind, got.file.viaLink], ['pdf', 'tradehq.com.au']);
    assert.deepEqual(site.asked, [['https://tradehq.com.au/invoice/Abc123456789xyz', 'GET', 'manual'], [good, 'GET', 'manual']]);
  }
  // A store address that is not a PDF inside, or that redirects out of the store, is dropped.
  const html = web({ 'https://tradehq.com.au/invoice/Abc123456789xyz': answer(200, `<html>"${good}"</html>`, { 'content-type': 'text/html' }), [good]: answer(302, '', { location: 'https://evil.example/x.pdf' }), 'https://evil.example/x.pdf': answer(200, pdf) });
  const out = await fetchLinkedInvoice({ text: 'https://tradehq.com.au/invoice/Abc123456789xyz', fetcher: html.fetcher });
  assert.equal(out.file, null); assert.equal(html.asked.length, 2);
  // The same address on a page of another allowed service is not opened.
  const other = web({ 'https://app.tradifyhq.com/view/invoice/abc': answer(200, `<html>"${good}"</html>`, { 'content-type': 'text/html' }), [good]: answer(200, pdf) });
  assert.equal((await fetchLinkedInvoice({ text: 'https://app.tradifyhq.com/view/invoice/abc', fetcher: other.fetcher })).file, null); assert.equal(other.asked.length, 1);
});
