#!/usr/bin/env node
// Makes the value for BOOKS_OWNER_PASSWORD_HASH. The password is typed, never passed on the command line.
//   node scripts/hash-password.mjs
import { createInterface } from 'node:readline/promises';
import { hashPassword } from '../src/owner-access.mjs';

const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
process.stderr.write('Password (12 or more characters): ');
const password = (await rl.question('')).trim();
rl.close();
try { console.log(hashPassword(password)); } catch (error) { console.error(error.message); process.exitCode = 1; }
