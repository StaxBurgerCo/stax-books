// Reads a store's accounts mailbox through Microsoft Graph. There is one mailbox per store (Prospect and Golden
// Grove), so the mailbox an invoice arrived in says which store it is for. Read-only by construction:
// - the only Graph request this file can make is a GET (there is no code path for another method);
// - it asks Microsoft for Mail.Read only, and refuses a sign-in that came back able to send or change mail.
//   When Zaynn turns supplier emails on (allowSend), the sign-in also asks for Mail.Send, which is used only by
//   mailbox-send.mjs, behind the write guard. A sign-in that can change or delete mail is always refused;
// - it never marks a message read, moves it or deletes it. What has been handled is remembered on our side.
// The one POST in this file goes to Microsoft's sign-in service, to get or renew the read token.
// Two ways to connect: the web sign-in (signInUrl / completeSignIn, the same pattern as Workforce's Outlook link)
// and a short code typed at microsoft.com/devicelogin (startSignIn / finishSignIn) for when Books has no web address.

import { createHash, randomBytes } from 'node:crypto';

export const MAILBOX_SCOPES = ['offline_access', 'https://graph.microsoft.com/User.Read', 'https://graph.microsoft.com/Mail.Read'];
/** When accounts@ is a shared mailbox opened by another sign-in (for example admin@). */
export const SHARED_MAILBOX_SCOPES = [...MAILBOX_SCOPES, 'https://graph.microsoft.com/Mail.Read.Shared'];

const GRAPH = 'https://graph.microsoft.com/v1.0';
const LOGIN = 'https://login.microsoftonline.com';
const WRITE_SCOPE = /^(Mail\.(Send|ReadWrite)|MailboxSettings\.ReadWrite|Files\.ReadWrite|Directory\.ReadWrite)/i;
const SEND_SCOPE = /^Mail\.Send(\.Shared)?$/i;
export const SEND_SCOPES = ['https://graph.microsoft.com/Mail.Send'];
export const SHARED_SEND_SCOPES = ['https://graph.microsoft.com/Mail.Send.Shared'];
const READABLE = { 'application/pdf': 'pdf', 'image/jpeg': 'image', 'image/png': 'image', 'image/webp': 'image' };
const BY_EXTENSION = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
export const MAX_ATTACHMENT_BYTES = 20_000_000;

export class MailboxError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const shortScopes = (scope) => String(scope ?? '').split(/\s+/).filter(Boolean).map((s) => s.split('/').at(-1));

/** A token is only accepted when it can read mail and cannot send or change anything. */
export function checkScopes(scope, { allowSend = false } = {}) {
  const scopes = shortScopes(scope);
  const write = scopes.filter((s) => WRITE_SCOPE.test(s) && !(allowSend && SEND_SCOPE.test(s)));
  if (write.length) throw new MailboxError('too-much-access', `Microsoft granted more than read access (${write.join(', ')}). Books only accepts a sign-in that reads${allowSend ? ' and sends' : ', a read-only sign-in'}.`);
  if (!scopes.some((s) => /^Mail\.Read(\.Shared)?$/i.test(s))) throw new MailboxError('no-read-access', 'Microsoft did not grant permission to read mail.');
  return scopes;
}

/** The kind of file an attachment is ('pdf', 'image') or null when Books does not read it. */
export function attachmentKind(attachment) {
  const type = String(attachment.contentType ?? '').toLowerCase().split(';')[0].trim();
  if (READABLE[type]) return { kind: READABLE[type], type };
  const ext = String(attachment.name ?? '').toLowerCase().split('.').at(-1);
  if ((type === 'application/octet-stream' || !type) && BY_EXTENSION[ext]) return { kind: READABLE[BY_EXTENSION[ext]], type: BY_EXTENSION[ext] };
  return null;
}

/**
 * @param {object} options
 *   config   { tenantId, clientId, clientSecret?, redirectUri? }   the Microsoft app registration "Stax Books"
 *   tokens   { load(): object|null, save(o) }  where the sign-in is kept (encrypted at rest by the caller)
 *   fetcher  fetch-compatible, injected in tests
 *   mailbox  the address to read
 *   store    the store this mailbox belongs to: 'prospect' or 'grove'
 *   shared   true when the mailbox is a shared one opened through another sign-in
 *   allowSend  true once supplier emails are wanted: the sign-in then also asks for Mail.Send (see mailbox-send.mjs)
 */
export function createMailbox({ config, tokens, fetcher = fetch, mailbox, store = null, shared = false, allowSend = false, now = () => Date.now() }) {
  if (!config?.tenantId || !config?.clientId || !mailbox) throw new MailboxError('not-set-up', 'The accounts mailbox is not connected yet.');
  const scopes = [...(shared ? SHARED_MAILBOX_SCOPES : MAILBOX_SCOPES), ...(allowSend ? (shared ? SHARED_SEND_SCOPES : SEND_SCOPES) : [])].join(' ');
  const root = shared ? `${GRAPH}/users/${encodeURIComponent(mailbox)}` : `${GRAPH}/me`;

  async function signInService(path, params, { secret = true } = {}) {
    const url = `${LOGIN}/${encodeURIComponent(config.tenantId)}/oauth2/v2.0/${path}`;
    let response;
    try {
      response = await fetcher(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: config.clientId, ...(secret && config.clientSecret ? { client_secret: config.clientSecret } : {}), ...params }).toString() });
    } catch { throw new MailboxError('unavailable', 'Microsoft sign-in did not answer.'); }
    let data = null;
    try { data = await response.json(); } catch { /* handled below */ }
    return { ok: response.ok, data: data ?? {} };
  }

  function keep(data, previous) {
    checkScopes(data.scope ?? previous?.scope, { allowSend });
    const saved = { accessToken: data.access_token, refreshToken: data.refresh_token ?? previous?.refreshToken, scope: data.scope ?? previous?.scope,
      expires: now() + Number(data.expires_in ?? 0) * 1000, connectedAt: previous?.connectedAt ?? new Date(now()).toISOString(), account: previous?.account ?? null };
    if (!saved.accessToken || !saved.refreshToken) throw new MailboxError('sign-in-failed', 'Microsoft did not return a usable sign-in.');
    return saved;
  }

  async function access() {
    const saved = tokens.load();
    if (!saved?.refreshToken) throw new MailboxError('not-connected', 'The accounts mailbox is not connected yet.');
    if (saved.accessToken && saved.expires - now() > 120000) return saved.accessToken;
    const { ok, data } = await signInService('token', { grant_type: 'refresh_token', refresh_token: saved.refreshToken, scope: scopes });
    if (!ok) throw new MailboxError(data.error === 'invalid_grant' ? 'sign-in-expired' : 'unavailable', data.error === 'invalid_grant' ? 'The mailbox sign-in has expired. Connect it again.' : 'Microsoft sign-in did not answer.');
    const next = keep(data, saved);
    tokens.save(next);
    return next.accessToken;
  }

  /** The only way this file talks to the mailbox. GET, Microsoft Graph v1.0, nothing else. */
  async function graphGet(url, { text = false } = {}) {
    const target = new URL(url);
    if (target.protocol !== 'https:' || target.host !== 'graph.microsoft.com' || !target.pathname.startsWith('/v1.0/')) throw new MailboxError('refused', 'Refused a request outside the mailbox.');
    const token = await access();
    let response;
    try {
      response = await fetcher(target.href, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(30000),
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(text ? { Prefer: 'outlook.body-content-type="text"' } : {}) } });
    } catch { throw new MailboxError('unavailable', 'The mailbox did not answer.'); }
    if (response.status === 401 || response.status === 403) throw new MailboxError('no-access', 'Microsoft refused access to the mailbox. Connect it again.');
    if (response.status === 429 || response.status >= 500) throw new MailboxError('unavailable', 'The mailbox is busy. Try again shortly.');
    if (!response.ok) throw new MailboxError('failed', `The mailbox answered ${response.status}.`);
    return response.json();
  }

  async function connected(data) {
    const saved = keep(data, null);
    tokens.save(saved);
    const me = await graphGet(`${GRAPH}/me?$select=id,mail,userPrincipalName`);
    const account = String(me.mail ?? me.userPrincipalName ?? '').toLowerCase();
    if (!shared && account !== mailbox.toLowerCase()) {
      tokens.save(null);
      throw new MailboxError('wrong-account', `Signed in as ${account || 'another account'}. Sign in as ${mailbox}.`);
    }
    tokens.save({ ...saved, account });
    return { connected: true, account };
  }

  return {
    mailbox,
    store,
    /** For mailbox-send.mjs only: where to post a message and the token to do it with. Throws unless sending was allowed and granted. */
    async sendAccess() {
      if (!allowSend) throw new MailboxError('send-off', 'Sending is not switched on for this mailbox.');
      const token = await access();
      if (!shortScopes(tokens.load()?.scope).some((s) => SEND_SCOPE.test(s))) throw new MailboxError('no-send-access', 'Microsoft has not granted permission to send from this mailbox. Connect it again.');
      return { url: `${root}/sendMail`, token };
    },
    status() {
      const saved = tokens.load();
      return { connected: Boolean(saved?.refreshToken), account: saved?.account ?? null, connectedAt: saved?.connectedAt ?? null, readOnly: !allowSend };
    },

    /** Step 1 of connecting: returns the short code Zaynn types at microsoft.com/devicelogin. */
    async startSignIn() {
      const { ok, data } = await signInService('devicecode', { scope: scopes }, { secret: false });
      if (!ok || !data.device_code) throw new MailboxError('sign-in-failed', 'Microsoft would not start the sign-in. Check the app settings.');
      return { deviceCode: data.device_code, userCode: data.user_code, verificationUri: data.verification_uri, expiresIn: data.expires_in, interval: data.interval ?? 5 };
    },

    /** Step 2: call until it returns connected. Returns { pending: true } while waiting for the code to be typed. */
    async finishSignIn(deviceCode) {
      const { ok, data } = await signInService('token', { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode }, { secret: false });
      if (!ok) {
        if (data.error === 'authorization_pending' || data.error === 'slow_down') return { pending: true };
        throw new MailboxError('sign-in-failed', data.error === 'expired_token' ? 'The sign-in code expired. Start again.' : 'Microsoft did not complete the sign-in.');
      }
      return connected(data);
    },

    /** Web sign-in, step 1: the Microsoft address to open, with the state and verifier to keep until the callback. */
    signInUrl({ redirectUri = config.redirectUri } = {}) {
      if (!redirectUri) throw new MailboxError('not-set-up', 'The web sign-in needs a callback address.');
      const state = randomBytes(24).toString('base64url'), verifier = randomBytes(48).toString('base64url');
      const url = new URL(`${LOGIN}/${encodeURIComponent(config.tenantId)}/oauth2/v2.0/authorize`);
      url.search = new URLSearchParams({ client_id: config.clientId, response_type: 'code', response_mode: 'query', redirect_uri: redirectUri, scope: scopes, state,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', login_hint: mailbox, prompt: 'select_account' }).toString();
      return { url: url.href, state, verifier };
    },

    /** Web sign-in, step 2: called from the callback once the state has been checked by the caller. */
    async completeSignIn({ code, verifier, redirectUri = config.redirectUri }) {
      if (!code || !verifier || !redirectUri) throw new MailboxError('sign-in-failed', 'The sign-in did not come back complete.');
      const { ok, data } = await signInService('token', { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier, scope: scopes });
      if (!ok) throw new MailboxError('sign-in-failed', 'Microsoft did not complete the sign-in.');
      return connected(data);
    },

    /**
     * Inbox messages received at or after `since` (ISO time), oldest first.
     * @returns {Promise<Array<{ id, internetMessageId, receivedAt, from, fromName, subject, text, hasAttachments }>>}
     */
    async listMessages({ since, limit = 200 } = {}) {
      const query = new URLSearchParams({ $select: 'id,internetMessageId,receivedDateTime,from,subject,body,hasAttachments', $orderby: 'receivedDateTime asc', $top: '50' });
      if (since) {
        if (!/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(since)) throw new MailboxError('refused', 'since must be an ISO time ending in Z.');
        query.set('$filter', `receivedDateTime ge ${since}`);
      }
      const out = [];
      let url = `${root}/mailFolders/inbox/messages?${query}`;
      while (url && out.length < limit) {
        const page = await graphGet(url, { text: true });
        for (const m of page.value ?? []) {
          out.push({ id: m.id, internetMessageId: m.internetMessageId ?? m.id, receivedAt: m.receivedDateTime,
            from: String(m.from?.emailAddress?.address ?? '').toLowerCase(), fromName: String(m.from?.emailAddress?.name ?? ''),
            subject: String(m.subject ?? ''), text: String(m.body?.content ?? '').slice(0, 20000), hasAttachments: Boolean(m.hasAttachments) });
        }
        url = page['@odata.nextLink'] ?? null;
      }
      return out.slice(0, limit);
    },

    /** Addresses at one domain that this mailbox has written to or been copied with (a search of its own mail). Read only. */
    async addressesAt(domain) {
      if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(String(domain))) throw new MailboxError('refused', 'Not a domain.');
      const page = await graphGet(`${root}/messages?${new URLSearchParams({ $search: `"${domain}"`, $select: 'toRecipients,ccRecipients', $top: '50' })}`);
      const found = new Set();
      for (const m of page.value ?? []) for (const r of [...(m.toRecipients ?? []), ...(m.ccRecipients ?? [])]) { const a = String(r?.emailAddress?.address ?? '').toLowerCase(); if (a.endsWith(`@${domain}`)) found.add(a); }
      return [...found];
    },

    /** The PDF and image attachments of one message, as base64. Other files are listed in `skipped`. */
    async attachments(messageId) {
      const page = await graphGet(`${root}/messages/${encodeURIComponent(messageId)}/attachments`);
      const files = [], skipped = [];
      for (const a of page.value ?? []) {
        const kind = attachmentKind(a);
        if (a['@odata.type'] !== '#microsoft.graph.fileAttachment' || a.isInline || !kind || !a.contentBytes) { if (!a.isInline) skipped.push({ name: a.name ?? '', reason: 'not a PDF or picture' }); continue; }
        if (Number(a.size ?? 0) > MAX_ATTACHMENT_BYTES) { skipped.push({ name: a.name ?? '', reason: 'too large' }); continue; }
        files.push({ name: String(a.name ?? 'attachment'), type: kind.type, kind: kind.kind, data: String(a.contentBytes).replace(/\s/g, '') });
      }
      return { files, skipped };
    },
  };
}

/** Keeps the sign-in in memory. The service swaps in an encrypted store. */
export function memoryTokens(initial = null) {
  let value = initial;
  return { load: () => value, save: (next) => { value = next; } };
}

/**
 * The two store mailboxes from the settings: BOOKS_MAIL_PROSPECT and BOOKS_MAIL_GROVE hold the addresses.
 * @returns {Array<{ store: string, mailbox: string }>}
 */
export function storeMailboxes(env = process.env) {
  return [['prospect', env.BOOKS_MAIL_PROSPECT], ['grove', env.BOOKS_MAIL_GROVE]]
    .filter(([, address]) => address).map(([store, address]) => ({ store, mailbox: String(address).trim().toLowerCase() }));
}
