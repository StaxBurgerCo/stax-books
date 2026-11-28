#!/usr/bin/env node
// Payroll from the command line: one check of every connected store, then a plain summary.
//   node scripts/payroll.mjs check
// It reads pay runs, payslips, leave balances and super payments, and checks any draft pay run against the
// Workforce week. It posts nothing unless BOOKS_PAYRUN_POST is demo or on (see docs/payroll.md).
// Settings: the Xero ones in docs/xero-link.md, plus BOOKS_WORKFORCE_URL and BOOKS_WORKFORCE_PAYROLL_TOKEN.

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createXeroLink, openTokenStore, xeroSettings } from '../src/xero-link.mjs';
import { payrollJobFromEnv } from '../src/payroll-run.mjs';
import { loadSettings } from '../src/guard.mjs';
import { openAudit } from '../src/audit.mjs';
import { formatCents } from '../src/money.mjs';

const env = process.env;
const money = (c) => (c == null ? 'not known' : formatCents(c));
try {
  if (process.argv[2] !== 'check') { console.log('Use: check'); process.exit(2); }
  const path = env.BOOKS_XERO_DB ?? 'private/xero.sqlite';
  mkdirSync(dirname(path), { recursive: true });
  const xeroLink = createXeroLink({ settings: xeroSettings(env), tokens: openTokenStore({ path, key: env.BOOKS_KEY }), demoOnly: env.BOOKS_XERO_ALLOW_REAL !== 'yes' });
  const job = payrollJobFromEnv({ env, xeroLink, audit: openAudit(env.BOOKS_AUDIT_DB ?? ':memory:'), settings: loadSettings(env) });
  const out = await job.runOnce();
  for (const f of out.failed) console.log(`${f.site}: could not be checked. ${f.message}`);
  const snap = await job.snapshot();
  for (const [site, s] of Object.entries(snap.stores)) {
    console.log(`\n${site}`);
    if (s.next) {
      console.log(`  Next pay run, pay day ${s.next.payDay}: ${s.next.state}${s.next.waiting ? ` (${s.next.waiting})` : ''}${s.next.notPosted ? ` (${s.next.notPosted})` : ''}. ${s.next.staff ?? '?'} staff, net ${money(s.next.netCents)}.`);
      for (const h of s.next.holds) console.log(`    held: ${h.message}`);
      for (const n of s.next.notes) console.log(`    note: ${n.message}`);
    } else console.log('  No draft pay run.');
    if (s.last) console.log(`  Last posted pay run, pay day ${s.last.payDay}: net ${money(s.last.netCents)}, super ${money(s.last.superCents)}.`);
    if (s.super) console.log(`  Super not yet seen leaving the bank: ${money(s.super.owingCents)}${s.super.nextDue ? `, next due in the funds by ${s.super.nextDue.dueOn} (${s.super.nextDue.status})` : ''}.${s.super.accountFound ? '' : ' Xero did not say which account holds super owed, so payments could not be looked for.'}`);
    if (s.leave) console.log(`  Annual leave owed: ${s.leave.annualHours.toFixed(1)} hours, ${money(s.leave.annualCents)} at ordinary rates before loading${s.leave.complete ? '' : ' (someone has no rate, so this is not the whole figure)'}.`);
    for (const f of s.flags) console.log(`    flag: ${f.message}`);
  }
  if (!Object.keys(snap.stores).length) console.log('No store is connected to Xero yet.');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
