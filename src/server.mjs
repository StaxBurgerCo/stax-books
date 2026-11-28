// The Books service. For now it serves the dashboard and works its numbers out from the
// made-up sample books. When the real links exist, only `loadBooks` changes.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { buildSnapshot } from './snapshot.mjs';
import { loadSettings } from './guard.mjs';
import { openAudit } from './audit.mjs';
import { sampleBooks } from '../fixtures/sample.mjs';

const webDir = fileURLToPath(new URL('../web/', import.meta.url));

export function createBooksServer({ env = process.env, loadBooks = () => sampleBooks(env.BOOKS_TODAY), audit = openAudit() } = {}) {
  const settings = loadSettings(env);
  const send = (res, status, body, type = 'application/json; charset=utf-8') => {
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
  };
  return createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://books.local').pathname.replace(/\/+$/, '') || '/';
      if (req.method === 'GET' && (path === '/' || path.endsWith('/dashboard'))) {
        if (path.endsWith('/api/dashboard')) return send(res, 200, buildSnapshot(await loadBooks(), settings));
        return send(res, 200, await readFile(`${webDir}dashboard.html`, 'utf8'), 'text/html; charset=utf-8');
      }
      if (req.method === 'POST' && path.endsWith('/api/pause')) {
        // The off switch. Until sign-in through Workforce exists this only works in test mode.
        if (settings.mode !== 'test') return send(res, 403, { error: 'Sign-in is not built yet, so the off switch is set on the server.' });
        settings.paused = !settings.paused;
        audit.record({ action: settings.paused ? 'paused' : 'resumed', mode: settings.mode, actor: 'owner' });
        return send(res, 200, { paused: settings.paused });
      }
      if (req.method === 'GET' && path.endsWith('/api/health')) return send(res, 200, { ok: true, mode: settings.mode });
      return send(res, 404, { error: 'Not found' });
    } catch (error) {
      return send(res, 500, { error: 'Books could not work this out', detail: String(error?.message ?? error) });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 8787);
  createBooksServer().listen(port, () => console.log(`Stax Books on http://localhost:${port} (mode ${loadSettings().mode})`));
}
