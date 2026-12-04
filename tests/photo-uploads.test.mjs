import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPhotoUploads, createUploadAccess, uploadTicket } from '../src/photo-uploads.mjs';
import { createBooksServer } from '../src/server.mjs';
import { hashPassword } from '../src/owner-access.mjs';

// Made-up keys and a made-up picture (a JPEG header and filler, not a real invoice).
const KEY = 'ab'.repeat(32), SECRET = 'shared-made-up-feed-secret-0123456789abcdef';
const jpeg = (fill = 1) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(3000, fill)]);

test('photo upload: a Workforce ticket becomes an upload-only cookie, and nothing else gets in', () => {
  let t = Date.parse('2026-12-05T00:00:00Z');
  const access = createUploadAccess({ key: KEY, feedSecret: SECRET, hosted: true, now: () => t });
  const req = (setCookie) => ({ headers: { cookie: setCookie.split(';')[0] } });
  // The same fixed ticket is asserted in Workforce (tests/server/books-photo.test.mjs): the format is one contract.
  assert.equal(uploadTicket(SECRET, { now: t, who: 'manager' }), 'eyJleHAiOjE3OTY0Mjk0MDAwMDAsIndobyI6Im1hbmFnZXIifQ.rv6YhVQ6fWGB2OeMoEvGQcphVoGBcnJOtOww1UzRTL4');
  const cookie = access.fromTicket(uploadTicket(SECRET, { now: t, who: 'manager' }));
  assert.match(cookie, /^books_upload=.+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure$/);
  assert.deepEqual(access.allowed(req(cookie)), { who: 'manager' });
  assert.equal(access.allowed({ headers: {} }), null);
  assert.equal(access.allowed(req(`${cookie.split(';')[0]}x`)), null);
  assert.equal(access.fromTicket(uploadTicket('another-made-up-secret-0123456789abcdefgh', { now: t })), null); // signed with the wrong secret
  assert.equal(access.fromTicket(uploadTicket(SECRET, { now: t - 11 * 60000 })), null); // older than ten minutes
  assert.equal(access.fromTicket('rubbish'), null);
  t += 31 * 86400000;
  assert.equal(access.allowed(req(cookie)), null); // ran out after 30 days
  // Not set up: nobody is let in by a ticket.
  assert.equal(createUploadAccess({ key: KEY, feedSecret: '', hosted: true }).fromTicket(uploadTicket(SECRET)), null);
});

test('photo upload: photos are kept once and offered to the invoice run as one mailbox per store', async () => {
  const photos = createPhotoUploads({ dir: join(mkdtempSync(join(tmpdir(), 'books-photos-')), 'p'), now: () => Date.parse('2026-12-05T01:00:00Z') });
  const first = photos.add({ store: 'grove', type: 'image/jpeg', data: jpeg() });
  assert.equal(first.again, false);
  assert.equal(photos.add({ store: 'grove', type: 'image/jpeg', data: jpeg() }).again, true);
  assert.throws(() => photos.add({ store: 'nowhere', type: 'image/jpeg', data: jpeg() }), /store/);
  assert.throws(() => photos.add({ store: 'grove', type: 'image/png', data: jpeg() }), /not a photo/); // the bytes are not what the type says
  assert.throws(() => photos.add({ store: 'grove', type: 'text/html', data: jpeg() }), /not a photo/);
  assert.deepEqual(photos.list().map((m) => [m.store, m.who, m.bytes]), [['grove', 'manager', 3004]]);
  const [prospect, grove] = photos.boxes();
  assert.deepEqual([prospect.store, grove.store, grove.status().connected, (await prospect.listMessages()).length], ['prospect', 'grove', true, 0]);
  const [message] = await grove.listMessages({});
  assert.deepEqual([message.internetMessageId, message.subject, message.hasAttachments], [`photo:${first.id}`, 'Invoice photo, Golden Grove', true]);
  const { files } = await grove.attachments(message.id);
  assert.deepEqual([files[0].type, files[0].kind, Buffer.from(files[0].data, 'base64').equals(jpeg())], ['image/jpeg', 'image', true]);
  assert.match(files[0].name, /^invoice-photo-[0-9a-f]{8}\.jpeg$/);
});

test('server: Take photo opens only through the Workforce link, and a photo posted there is kept', async () => {
  const env = { BOOKS_TODAY: '2026-12-05', BOOKS_PUBLIC_URL: 'https://books.example', BOOKS_OWNER_PASSWORD_HASH: hashPassword('a made up owner password'), BOOKS_KEY: KEY, BOOKS_WORKFORCE_FEED_TOKEN: SECRET, BOOKS_DATA_DIR: mkdtempSync(join(tmpdir(), 'books-')) };
  const server = createBooksServer({ env });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/upload`)).status, 403);
    assert.equal((await fetch(`${base}/upload?t=rubbish`, { redirect: 'manual' })).status, 403);
    const post = (headers, body = jpeg(2)) => fetch(`${base}/upload`, { method: 'POST', headers: { 'content-type': 'image/jpeg', 'x-store': 'prospect', origin: base, ...headers }, body });
    assert.equal((await post({})).status, 401);
    const opened = await fetch(`${base}/upload?t=${uploadTicket(SECRET)}`, { redirect: 'manual' });
    assert.deepEqual([opened.status, opened.headers.get('location')], [303, 'upload']);
    const cookie = opened.headers.get('set-cookie').split(';')[0];
    const page = await (await fetch(`${base}/upload`, { headers: { cookie } })).text();
    for (const text of ['Take photo', 'Prospect', 'Golden Grove', 'Choose from this phone']) assert.ok(page.includes(text), text);
    assert.ok(!page.includes('Overview')); // no way into the rest of Books from here
    // The upload cookie opens nothing else.
    assert.equal((await fetch(`${base}/api/dashboard`, { headers: { cookie } })).status, 401);
    assert.equal((await post({ cookie, origin: 'https://elsewhere.example' })).status, 403);
    assert.deepEqual(await (await post({ cookie })).json(), { ok: true, again: false });
    assert.deepEqual(await (await post({ cookie })).json(), { ok: true, again: true });
    assert.equal((await post({ cookie, 'x-store': 'nowhere' })).status, 400);
    assert.equal((await post({ cookie, 'content-type': 'text/html' })).status, 415);
    assert.ok((await (await fetch(`${base}/upload`, { headers: { cookie } })).text()).includes('Sent lately'));
  } finally { server.close(); }
});
