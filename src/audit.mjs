// Append-only log. Each entry carries the hash of the one before it, so an edited or
// deleted entry breaks the chain and verify() says where. Uses node:sqlite.

import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

const SECRET_KEYS = /(tfn|taxfile|accountnumber|bsb|token|secret|password|authorization|apikey|cookie|verifier|devicecode)/i;

/** Remove values that must never be written to a log. */
export function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET_KEYS.test(k.replace(/[_-]/g, '')) ? '[hidden]' : redact(v)]));
  }
  return value;
}

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function openAudit(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      store TEXT,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      mode TEXT NOT NULL,
      detail TEXT NOT NULL,
      prev_hash TEXT NOT NULL,
      hash TEXT NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit log cannot be edited'); END;
    CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit log cannot be deleted'); END;
  `);
  const last = db.prepare('SELECT hash FROM audit ORDER BY seq DESC LIMIT 1');
  const insert = db.prepare('INSERT INTO audit (at, store, actor, action, mode, detail, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const all = db.prepare('SELECT * FROM audit ORDER BY seq');

  const digest = (prev, e) => createHash('sha256').update(`${prev}|${e.at}|${e.store ?? ''}|${e.actor}|${e.action}|${e.mode}|${e.detail}`).digest('hex');

  return {
    db,
    /** @param {{ store?: string, actor?: string, action: string, mode: string, detail?: object, at?: string }} entry */
    record(entry) {
      if (!entry.action || !entry.mode) throw new Error('audit entry needs an action and a mode');
      const row = {
        at: entry.at ?? new Date().toISOString(),
        store: entry.store ?? null,
        actor: entry.actor ?? 'agent',
        action: entry.action,
        mode: entry.mode,
        detail: stable(redact(entry.detail ?? {})),
      };
      const prev = last.get()?.hash ?? 'start';
      const hash = digest(prev, row);
      const res = insert.run(row.at, row.store, row.actor, row.action, row.mode, row.detail, prev, hash);
      return { seq: Number(res.lastInsertRowid), hash };
    },
    list() {
      return all.all().map((r) => ({ ...r, detail: JSON.parse(r.detail) }));
    },
    verify() {
      let prev = 'start';
      for (const r of all.all()) {
        if (r.prev_hash !== prev || r.hash !== digest(prev, r)) return { ok: false, brokenAt: r.seq };
        prev = r.hash;
      }
      return { ok: true };
    },
  };
}
