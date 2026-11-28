#!/usr/bin/env node
// Xero from the command line. Look-only.
//   node scripts/xero.mjs status
//   node scripts/xero.mjs connect prospect|grove [minutes]   prints the address to open (good for 10 minutes unless given)
//   node scripts/xero.mjs finish "<the address Xero sent the browser back to>"
//   node scripts/xero.mjs audit [report.md]           reads the connected stores and writes the audit
// Settings: XERO_CLIENT_ID, XERO_CLIENT_SECRET, BOOKS_KEY (32 random bytes), BOOKS_XERO_REDIRECT_URI,
// BOOKS_XERO_DB (default private/xero.sqlite). Only Xero's demo company can be connected unless
// BOOKS_XERO_ALLOW_REAL=yes.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createXero } from '../src/xero.mjs';
import { createXeroLink, openTokenStore, xeroSettings, STORES } from '../src/xero-link.mjs';
import { runSetupAudit, auditReport } from '../src/xero-setup-audit.mjs';
import { loadSettings } from '../src/guard.mjs';
import { openAudit } from '../src/audit.mjs';

const [command, ...rest] = process.argv.slice(2);
const env = process.env;
const path = env.BOOKS_XERO_DB ?? 'private/xero.sqlite';
mkdirSync(dirname(path), { recursive: true });
const tokens = openTokenStore({ path, key: env.BOOKS_KEY });
const settings = xeroSettings(env);
const link = createXeroLink({ settings, tokens, demoOnly: env.BOOKS_XERO_ALLOW_REAL !== 'yes' });
const adelaideToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Adelaide' }).format(new Date());

try {
  if (command === 'status') console.log(JSON.stringify(link.status(), null, 2));
  else if (command === 'connect') console.log(link.start(rest[0], rest[1] ? { minutes: Number(rest[1]) } : {}).url);
  else if (command === 'finish') { const done = await link.finish({ returned: rest[0], tenantId: rest[1] ?? null }); console.log(`Connected ${done.store} to "${done.organisation.name}"${done.organisation.isDemo ? ' (demo company)' : ''}.`); }
  else if (command === 'audit') {
    const books = loadSettings(env);
    const audit = openAudit(env.BOOKS_AUDIT_DB ?? ':memory:');
    const links = Object.fromEntries(STORES.filter((s) => tokens.get(s)).map((s) => [s, createXero({ ...link.linkFor(s), settings: books, audit, readOnly: true })]));
    if (!Object.keys(links).length) throw new Error('No store is connected to Xero yet.');
    const result = await runSetupAudit({ links, today: adelaideToday() });
    const out = rest[0] ?? 'private/xero-setup-audit.md';
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, auditReport(result));
    writeFileSync(out.replace(/\.md$/, '') + '.json', JSON.stringify(result, null, 2));
    console.log(`Audit written to ${out}`);
  } else { console.log('Use: status | connect <prospect|grove> | finish "<address>" | audit [report.md]'); process.exitCode = 2; }
} catch (error) {
  console.error(error.message);
  if (error.choices) console.error(JSON.stringify(error.choices, null, 2));
  process.exitCode = 1;
}
