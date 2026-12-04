// "Take photo": a senior person at a store photographs a paper invoice on their phone and it lands in Books the same way an
// emailed one does (owner, 5 Dec 2026: "books needs a 'take photo' for phone uploads of invoices for each site. then all 5 higher
// people can do it and nothing will slip"). The people who upload are signed in to Workforce, not Books: Workforce hands them a
// short-lived signed ticket, Books swaps it for a cookie that can do one thing only, add a photo. It shows them no figures.
// Each store's photos are offered to the invoice run as one more mailbox, so reading, checks and holds are the same code.

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync, renameSync, existsSync } from 'node:fs';

const COOKIE = 'books_upload';
const COOKIE_DAYS = 30, TICKET_MINUTES = 10, KEEP_DAYS = 90;
export const UPLOAD_TYPES = { 'image/jpeg': 'image', 'image/png': 'image', 'image/webp': 'image', 'application/pdf': 'pdf' };
export const MAX_UPLOAD_BYTES = 6 * 1024 * 1024;
export const UPLOAD_STORES = { prospect: 'Prospect', grove: 'Golden Grove' };
const TICKET_LABEL = 'stax-books-photo-upload-v1';

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** For Workforce: a ticket that lets its holder open the upload page for ten minutes. `secret` is the feed secret both services hold. */
export function uploadTicket(secret, { now = Date.now(), who = 'manager' } = {}) {
  const body = b64({ exp: now + TICKET_MINUTES * 60000, who: String(who).slice(0, 40) });
  return `${body}.${createHmac('sha256', createHmac('sha256', secret).update(TICKET_LABEL).digest()).update(body).digest('base64url')}`;
}

/**
 * Who may add a photo. Off (nobody but the signed-in owner) until both the Books key and the shared Workforce secret are set.
 * @param {object} o  { key: BOOKS_KEY, feedSecret: the Workforce feed secret, hosted, now }
 */
export function createUploadAccess({ key = '', feedSecret = '', hosted = false, now = () => Date.now() }) {
  const ready = Boolean(key && String(feedSecret).length >= 32);
  const ticketKey = ready ? createHmac('sha256', feedSecret).update(TICKET_LABEL).digest() : null;
  const cookieKey = ready ? createHmac('sha256', key).update('books-upload-session').digest() : null;
  const open = (token, k) => {
    const [body, mac] = String(token ?? '').split('.');
    if (!ready || !body || !mac || !same(mac, createHmac('sha256', k).update(body).digest('base64url'))) return null;
    try { const o = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); return o.exp > now() ? o : null; } catch { return null; }
  };
  return {
    ready,
    /** The Set-Cookie value for a good ticket, or null. */
    fromTicket(ticket) {
      const t = open(ticket, ticketKey);
      if (!t) return null;
      const body = b64({ exp: now() + COOKIE_DAYS * 86400000, who: t.who });
      return `${COOKIE}=${body}.${createHmac('sha256', cookieKey).update(body).digest('base64url')}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_DAYS * 86400}${hosted ? '; Secure' : ''}`;
    },
    /** { who } when this request carries a good upload cookie, else null. */
    allowed(request) {
      const raw = (request.headers.cookie ?? '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) ?? '';
      const c = open(raw, cookieKey);
      return c ? { who: c.who ?? 'manager' } : null;
    },
  };
}

/**
 * Photos kept on disk until read, and one mailbox-shaped reader per store for the invoice run.
 * @param {object} o  { dir, now }
 */
export function createPhotoUploads({ dir, now = () => Date.now() }) {
  const meta = (id) => `${dir}/${id}.json`, blob = (id) => `${dir}/${id}.bin`;
  const all = () => {
    if (!existsSync(dir)) return [];
    const since = now() - KEEP_DAYS * 86400000, out = [];
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      try { const m = JSON.parse(readFileSync(`${dir}/${name}`, 'utf8')); if (Date.parse(m.at) >= since) out.push(m); } catch { /* a half-written file is skipped */ }
    }
    return out.sort((a, b) => a.at.localeCompare(b.at));
  };
  return {
    /** Keep one photo. The same picture sent twice is kept once. Returns { id, again }. */
    add({ store, type, data, who = 'manager' }) {
      if (!UPLOAD_STORES[store]) throw Object.assign(new Error('Pick the store first.'), { status: 400 });
      if (!UPLOAD_TYPES[type]) throw Object.assign(new Error('That is not a photo or a PDF.'), { status: 415 });
      if (!Buffer.isBuffer(data) || data.length < 2000) throw Object.assign(new Error('The photo did not arrive. Try again.'), { status: 400 });
      if (data.length > MAX_UPLOAD_BYTES) throw Object.assign(new Error('That file is too large.'), { status: 413 });
      // The first bytes must be what the type says: nothing else is kept.
      const head = data.subarray(0, 12), looks = head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ? 'image/jpeg' : head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? 'image/png'
        : head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP' ? 'image/webp' : head.subarray(0, 5).toString('latin1') === '%PDF-' ? 'application/pdf' : null;
      if (looks !== type) throw Object.assign(new Error('That is not a photo or a PDF.'), { status: 415 });
      const id = createHash('sha256').update(store).update(data).digest('hex').slice(0, 32);
      if (existsSync(meta(id))) return { id, again: true };
      mkdirSync(dir, { recursive: true });
      writeFileSync(blob(id), data);
      writeFileSync(`${meta(id)}.tmp`, JSON.stringify({ id, store, type, bytes: data.length, who: String(who).slice(0, 40), at: new Date(now()).toISOString() }));
      renameSync(`${meta(id)}.tmp`, meta(id));
      return { id, again: false };
    },
    /** Newest first: { id, store, at, bytes, who }. No picture data. */
    list: (limit = 50) => all().reverse().slice(0, limit).map(({ type, ...m }) => m),
    count: (sinceMs) => all().filter((m) => Date.parse(m.at) >= sinceMs).length,
    /** One reader per store, shaped like an accounts mailbox (see readInbox in mailbox-invoices.mjs). It only reads. */
    boxes: () => Object.keys(UPLOAD_STORES).map((store) => ({
      mailbox: `photo upload, ${UPLOAD_STORES[store]}`, store, photos: true,
      status: () => ({ connected: true }),
      async listMessages({ limit = 200 } = {}) {
        return all().filter((m) => m.store === store).slice(0, limit).map((m) => ({ id: m.id, internetMessageId: `photo:${m.id}`, receivedAt: m.at, from: 'photo-upload', fromName: 'Photo upload',
          subject: `Invoice photo, ${UPLOAD_STORES[store]}`, text: '', hasAttachments: true }));
      },
      async attachments(id) {
        if (!/^[0-9a-f]{32}$/.test(String(id))) return { files: [], skipped: [] };
        const m = JSON.parse(readFileSync(meta(id), 'utf8'));
        return { files: [{ name: `invoice-photo-${id.slice(0, 8)}.${m.type === 'application/pdf' ? 'pdf' : m.type.slice(6)}`, type: m.type, kind: UPLOAD_TYPES[m.type], data: readFileSync(blob(id)).toString('base64') }], skipped: [] };
      },
    })),
  };
}
