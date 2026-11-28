// One small value kept encrypted on disk with BOOKS_KEY (AES-256-GCM): used for each mailbox sign-in.
// The file lives in the private data folder and is never committed. Losing the key only means connecting again.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

function keyBytes(key) {
  const text = String(key ?? '').trim();
  const bytes = /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, 'hex') : Buffer.from(text, 'base64');
  if (bytes.length !== 32) throw new Error('BOOKS_KEY must be 32 random bytes, written as 64 hex characters or as base64.');
  return bytes;
}

/** Returns { load, save } in the shape createMailbox expects for `tokens`. save(null) removes the file. */
export function sealedFile({ file, key }) {
  const secret = keyBytes(key);
  return {
    load() {
      let text;
      try { text = readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      const [iv, tag, body] = text.trim().split('.').map((s) => Buffer.from(s, 'base64'));
      const decipher = createDecipheriv('aes-256-gcm', secret, iv);
      decipher.setAuthTag(tag);
      try { return JSON.parse(Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')); }
      catch { throw new Error('A saved sign-in cannot be opened with this BOOKS_KEY. Connect it again.'); }
    },
    save(value) {
      if (value === null || value === undefined) { rmSync(file, { force: true }); return; }
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', secret, iv);
      const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(`${file}.tmp`, [iv, cipher.getAuthTag(), body].map((b) => b.toString('base64')).join('.'), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    },
  };
}
