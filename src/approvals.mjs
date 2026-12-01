// What the owner decided about a held invoice: approve it or set it aside. One small JSON file under the
// private data folder (never committed). An approval only says "treat this one as checked by me": it never
// adds a payee, never changes bank details, and nothing is entered or paid except through the write guard.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const approvalKey = ({ store, who, number }) => [store, who, number].map((v) => String(v ?? '').trim().toLowerCase()).join('|');

export function openApprovals({ file }) {
  if (!file) throw new Error('The approvals store needs a file.');
  let data = null;
  const load = () => {
    if (data) return data;
    try { data = JSON.parse(readFileSync(file, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; data = { version: 1, decisions: {} }; }
    if (data.version !== 1 || typeof data.decisions !== 'object') throw new Error('The approvals store is not a version this code understands.');
    return data;
  };
  return {
    all: () => ({ ...load().decisions }),
    /** @param {'approved'|'set-aside'|null} decision  null takes the decision back */
    set(key, decision, at = new Date().toISOString()) {
      if (typeof key !== 'string' || key.length < 5 || key.length > 300 || key.split('|').length !== 3) throw new Error('That invoice is not known.');
      if (![null, 'approved', 'set-aside'].includes(decision)) throw new Error('Choose approve or set aside.');
      const d = load();
      if (decision === null) delete d.decisions[key]; else d.decisions[key] = { decision, at };
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify(d));
      renameSync(`${file}.tmp`, file);
      return d.decisions[key] ?? null;
    },
  };
}
