// An invoice sent as a link in place of an attachment (owner, 5 Dec 2026: "Yes, open Tradify and MYOB links"). Books opens the link and
// reads the PDF behind it like any attached invoice. This is the only place Books follows an address found in an email, so it is narrow:
//   - only for an email Books already classed as "an invoice sent as a link" from its subject (noAttachment in mailbox-invoices.mjs);
//   - only https addresses on the two invoicing services below, and every hop of a redirect must stay on them;
//   - GET only, no cookies, no sign-in, nothing sent but the address itself;
//   - only a real PDF is kept (by its first bytes), up to the same size as an attachment. A web page is looked at once for a PDF link on
//     the same services and is otherwise dropped. Whatever comes back is data: it goes to the same reader and checks as an attachment.

const ALLOWED = ['tradifyhq.com', 'tradify.com', 'myob.com'];
// Added by the owner's second yes (5 Dec 2026): where Tradify's invoice emails really point. Invoice pages only: nothing on this host is
// opened unless its path starts with /invoice/.
const INVOICE_PAGES_ONLY = ['tradehq.com.au'];
// Added by the owner's third yes (5 Dec 2026): Tradify keeps the invoice PDF itself in one Amazon file store. Only that store, only a
// PDF, and only when the address was found on a tradehq.com.au invoice page Books had already opened (never from an email).
const FILE_STORE = { host: 's3.us-west-1.amazonaws.com', folder: '/attachments.tradehq.com/' };
const MAX_BYTES = 8 * 1024 * 1024, MAX_HOPS = 4, MAX_LINKS = 5, TIMEOUT_MS = 20000;

/** True for an https address on one of the invoicing services (the host itself or a sub-domain of it), with no sign-in details in it. */
export function allowedLink(address) {
  let url;
  try { url = new URL(String(address)); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return false;
  const host = url.hostname.toLowerCase(), on = (d) => host === d || host.endsWith(`.${d}`);
  return ALLOWED.some(on) || (INVOICE_PAGES_ONLY.some(on) && url.pathname.startsWith('/invoice/'));
}

/** True for a PDF in Tradify's own file store and nothing else on Amazon. The signed query is left as it is. */
export function storedPdf(address) {
  let url;
  try { url = new URL(String(address)); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  return url.hostname.toLowerCase() === FILE_STORE.host && url.pathname.startsWith(FILE_STORE.folder) && /\.pdf$/i.test(url.pathname);
}
const onInvoicePage = (address) => { try { const u = new URL(address), h = u.hostname.toLowerCase(); return INVOICE_PAGES_ONLY.some((d) => h === d || h.endsWith(`.${d}`)) && u.pathname.startsWith('/invoice/'); } catch { return false; } };

/** The allowed addresses in an email body or a web page, the likeliest invoice first. Text and HTML both work. */
export function invoiceLinks(text) {
  const found = [];
  for (const m of String(text ?? '').matchAll(/https:\/\/[^\s"'<>)\]\\]+/gi)) {
    const address = m[0].replace(/&amp;/g, '&').replace(/[.,;]+$/, '');
    if (allowedLink(address) && !found.includes(address)) found.push(address);
  }
  const score = (a) => (/\.pdf(\?|$)/i.test(a) ? 3 : 0) + (/pdf|download/i.test(a) ? 2 : 0) + (/invoice|view|document|share/i.test(a) ? 1 : 0) - (/unsubscribe|privacy|terms|help|support|facebook|twitter|linkedin|\.(png|jpe?g|gif|css|js)(\?|$)/i.test(a) ? 5 : 0);
  // A service's own front page or an advertising link (the "powered by" footer) is never the invoice.
  const advert = (a) => { const u = new URL(a); return u.pathname === '/' || u.pathname === ''; };
  // A button that does something when opened ("mark as paid", accept, approve, decline) is never followed: opening it would tell the
  // supplier something Books has no business saying. Looked for in the path and in the names of the query keys.
  const ACTS = /(^|[^a-z])(already[_-]?paid|mark[_-]?(as[_-]?)?paid|paid|pay|payment|accept|approve|decline|reject|confirm|dispute|cancel)([^a-z]|$)/i;
  const acts = (a) => { const u = new URL(a); return ACTS.test(u.pathname) || [...u.searchParams.keys()].some((k) => ACTS.test(k)); };
  return found.filter((a) => score(a) > -5 && !advert(a) && !acts(a)).sort((a, b) => score(b) - score(a)).slice(0, MAX_LINKS);
}

/** An address with everything that could identify the invoice taken out: the host, the path with long or mixed pieces as {id}, and the names of its query keys. */
export function linkShape(address, base) {
  let url; try { url = new URL(String(address), base); } catch { return null; }
  const piece = (p) => (p.length > 14 || (/\d/.test(p) && /[a-z]/i.test(p) && p.length > 6) || /^\d{4,}$/.test(p) ? '{id}' : p.slice(0, 30));
  const keys = [...url.searchParams.keys()].slice(0, 6).map((k) => k.slice(0, 20));
  return `${url.hostname}${url.pathname.split('/').map(piece).join('/')}${keys.length ? `?${keys.join('&')}` : ''}`.slice(0, 160);
}
/** What a page that held no PDF looks like, so the next step can be worked out: shapes and hosts only, never a token, a name or an amount. */
function pageShape(html, at) {
  const hosts = new Set(), paths = new Set();
  for (const m of html.matchAll(/https:\/\/([a-z0-9.-]+)/gi)) { if (hosts.size < 15) hosts.add(m[1].toLowerCase()); }
  for (const m of html.matchAll(/["'`]((?:https:\/\/[a-z0-9.-]+)?\/[^"'`\s<>]{0,200}?(?:pdf|download|document|invoice)[^"'`\s<>]{0,100})["'`]/gi)) { const s = linkShape(m[1], at); if (s && paths.size < 12) paths.add(s); }
  // Every full address in the page by shape, so a file kept on a storage host shows up. On Amazon storage the first piece of the path is
  // the bucket's name (not a token), so it is kept as written; whether the address is signed shows in its query key names.
  const all = new Set();
  for (const m of html.matchAll(/https:\/\/[^\s"'`<>)\\]+/gi)) {
    const address = m[0].replace(/&amp;/g, '&'); let shape = linkShape(address); if (!shape) continue;
    try { const u = new URL(address); if (/(^|\.)amazonaws\.com$/i.test(u.hostname)) { const [, bucket, ...rest] = u.pathname.split('/'); shape = `${u.hostname}/${String(bucket ?? '').slice(0, 40)}/${rest.map((p) => (/\.[a-z0-9]{2,4}$/i.test(p) ? `{id}${p.slice(p.lastIndexOf('.'))}` : '{id}')).join('/')}${[...u.searchParams.keys()].length ? `?${[...u.searchParams.keys()].slice(0, 8).join('&')}` : ''}`.slice(0, 200); } } catch { /* shape as it is */ }
    if (all.size < 25 && !/fonts\.|fontawesome|googletagmanager|google\.com|stripe\.com|cdnjs\./i.test(shape)) all.add(shape);
  }
  return { page: linkShape(at), bytes: html.length, all: [...all], title: (/<title[^>]*>([^<]{0,60})/i.exec(html)?.[1] ?? '').replace(/[^a-z |-]/gi, '').trim().slice(0, 40), hosts: [...hosts], paths: [...paths] };
}

const isPdf = (bytes) => bytes.length > 1000 && bytes.subarray(0, 5).toString('latin1') === '%PDF-';

/** One address, following redirects by hand so every hop is checked. Returns { bytes, type } or { why }. */
async function get(address, fetcher, allowed = allowedLink) {
  let at = address;
  for (let hop = 0; hop <= MAX_HOPS; hop += 1) {
    if (!allowed(at)) return { why: 'the link led outside the invoicing service' };
    const response = await fetcher(at, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: 'application/pdf,text/html;q=0.8', 'user-agent': 'invoice-reader/1.0' } });
    if (response.status >= 300 && response.status < 400) {
      const next = response.headers.get('location');
      if (!next) return { why: 'the link redirected nowhere' };
      try { at = new URL(next, at).href; } catch { return { why: 'the link redirected to a bad address' }; }
      continue;
    }
    if (!response.ok) return { why: `the invoicing service answered ${response.status}` };
    if (Number(response.headers.get('content-length') ?? 0) > MAX_BYTES) return { why: 'the file is too large' };
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > MAX_BYTES) return { why: 'the file is too large' };
    return { bytes, type: String(response.headers.get('content-type') ?? '').toLowerCase(), at };
  }
  return { why: 'the link redirected too many times' };
}

/**
 * The invoice PDF behind the links in one email.
 * @param {object} o  { text: the email body, fetcher }
 * @returns {Promise<{ file: { name, type, kind, data, viaLink } } | { file: null, why: string }>}  data is base64; viaLink is the host it came from
 */
export async function fetchLinkedInvoice({ text, fetcher = fetch }) {
  const links = invoiceLinks(text);
  // Every link in the email by shape alone (host, path with tokens taken out, query key names). None of these is opened: it shows where the
  // invoice button really points when it is not on an allowed host, so the owner can be asked before anything is added.
  const emailLinks = [...new Set([...String(text ?? '').matchAll(/https:\/\/[^\s"'<>)\]\\]+/gi)].map((m) => linkShape(m[0].replace(/&amp;/g, '&'))).filter(Boolean))].slice(0, 12);
  if (!links.length) return { file: null, why: 'the email has no invoice link on Tradify or MYOB', seen: { emailLinks } };
  const asFile = (got) => ({ file: { name: `linked-invoice-${new URL(got.at).hostname}.pdf`, type: 'application/pdf', kind: 'pdf', data: got.bytes.toString('base64'), viaLink: new URL(got.at).hostname } });
  let why = 'no PDF was found behind the link', passing = false, seen = null;
  for (const link of links) {
    let got;
    try { got = await get(link, fetcher); } catch (error) { why = error?.name === 'TimeoutError' ? 'the invoicing service did not answer in time' : 'the link could not be opened'; passing = true; continue; }
    if (got.why) { why = got.why; if (/answered 5\d\d|answered 429/.test(got.why)) passing = true; continue; }
    if (isPdf(got.bytes)) return asFile(got);
    // A page about the invoice: one look inside it for a PDF on the same services, and no further.
    if (got.type.includes('html') || got.bytes.subarray(0, 200).toString('latin1').includes('<')) {
      // Addresses written in full, and ones written from the site's root ("/invoice/abc/pdf"), which belong to the page's own host.
      const html = got.bytes.subarray(0, 400000).toString('utf8');
      const own = [...html.matchAll(/["'`](\/[^"'`\s<>]{1,300})["'`]/g)].map((m) => { try { return new URL(m[1].replace(/&amp;/g, '&'), got.at).href; } catch { return ''; } });
      const inside = invoiceLinks(`${html} ${own.join(' ')}`).filter((a) => a !== link && a !== got.at && /pdf|download/i.test(a)).slice(0, 3);
      for (const next of inside) {
        try { const pdf = await get(next, fetcher); if (!pdf.why && isPdf(pdf.bytes)) return asFile(pdf); } catch { /* the next one is tried */ }
      }
      // A Tradify invoice page shows the PDF from Tradify's file store: that one file is fetched, and every hop must stay in the store.
      if (onInvoicePage(got.at)) {
        const plain = html.replace(/\\u0026/gi, '&').replace(/\\\//g, '/').replace(/&amp;/g, '&');
        const stored = [...new Set([...plain.matchAll(/https:\/\/[^\s"'`<>)\\]+/gi)].map((m) => m[0]).filter(storedPdf))].slice(0, 2);
        for (const next of stored) {
          try { const pdf = await get(next, fetcher, storedPdf); if (!pdf.why && isPdf(pdf.bytes)) return { file: { ...asFile(pdf).file, name: 'linked-invoice-tradify.pdf', viaLink: new URL(got.at).hostname } }; } catch { /* the next one is tried */ }
        }
      }
      why = 'the link opens a web page with no PDF to read (it may need a sign-in)';
      seen ??= pageShape(got.bytes.subarray(0, 400000).toString('utf8'), got.at);
    }
  }
  // passing: the service was down or slow, so the email is worth another try on a later run.
  return { file: null, why, ...(passing ? { passing: true } : {}), seen: { emailLinks, ...(seen ?? {}) } };
}
