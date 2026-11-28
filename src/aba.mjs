// ABA ("Cemtex" / direct entry) bank file builder and reader.
// Every record is exactly 120 characters. Layout follows the AusPayNet direct entry
// file format: one descriptive record (0), detail records (1), one file total (7).
// This module only builds text. It never talks to a bank.

import { assertCents } from './money.mjs';

const CREDIT = '53'; // pay
const GENERAL_CREDIT = '50';
const DEBIT = '13';
const MAX_AMOUNT = 9_999_999_999; // 10 digits of cents

const BECS = /^[A-Za-z0-9 &'()*+,\-./:;?=^_\[\]@#$%!{}|~"]*$/;

function clean(text, label) {
  const value = String(text ?? '').trim();
  if (!BECS.test(value)) throw new Error(`${label} has a character banks reject: "${value}"`);
  return value;
}
function left(text, width, label) {
  const value = clean(text, label);
  if (value.length > width) throw new Error(`${label} is longer than ${width} characters: "${value}"`);
  return value.padEnd(width, ' ');
}
function leftCut(text, width, label) {
  return clean(text, label).slice(0, width).padEnd(width, ' ');
}
function digits(value, width, label) {
  const text = String(value);
  if (!/^\d+$/.test(text) || text.length > width) throw new Error(`${label} must be up to ${width} digits, got "${value}"`);
  return text.padStart(width, '0');
}
export function normaliseBsb(bsb) {
  const d = String(bsb ?? '').replace(/[\s-]/g, '');
  if (!/^\d{6}$/.test(d)) throw new Error(`BSB must be 6 digits, got "${bsb}"`);
  return `${d.slice(0, 3)}-${d.slice(3)}`;
}
function account(value, label) {
  const text = String(value ?? '').replace(/[\s-]/g, '');
  if (!/^\d{1,9}$/.test(text)) throw new Error(`${label} must be 1 to 9 digits, got "${value}"`);
  return text.padStart(9, ' ');
}
function ddmmyy(isoDate) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate));
  if (!m) throw new Error(`Date must be YYYY-MM-DD, got "${isoDate}"`);
  return `${m[3]}${m[2]}${m[1].slice(2)}`;
}

/**
 * Build an ABA file.
 * @param {object} file
 * @param {object} file.payer  { bankCode: 'CBA', userName, userId (6 digits from the bank), bsb, accountNumber, remitterName }
 * @param {string} file.description  up to 12 characters, shown by the bank (e.g. "SUPPLIERS")
 * @param {string} file.processDate  YYYY-MM-DD
 * @param {Array}  file.payments  [{ bsb, accountNumber, accountName, amountCents, reference }]
 * @param {boolean} [file.balanced]  add one debit line to the payer's account for the total (some banks require it)
 * @returns {{ text: string, count: number, creditCents: number, debitCents: number }}
 */
export function buildAba({ payer, description, processDate, payments, balanced = false }) {
  if (!payer) throw new Error('payer is required');
  if (!Array.isArray(payments) || payments.length === 0) throw new Error('An ABA file needs at least one payment');
  const traceBsb = normaliseBsb(payer.bsb);
  const traceAccount = account(payer.accountNumber, 'Payer account number');
  const remitter = left(payer.remitterName ?? payer.userName, 16, 'Remitter name');

  const lines = [];
  lines.push(
    '0' + ' '.repeat(17) + '01' + left(String(payer.bankCode ?? '').toUpperCase(), 3, 'Bank code') + ' '.repeat(7) +
    left(payer.userName, 26, 'User name') + digits(payer.userId, 6, 'Direct entry user ID') +
    left(description, 12, 'Description') + ddmmyy(processDate) + ' '.repeat(40),
  );
  if (!/^[A-Z]{3}$/.test(String(payer.bankCode ?? '').toUpperCase())) throw new Error('Bank code must be 3 letters, e.g. CBA');

  let creditCents = 0;
  const seen = new Set();
  for (const [i, p] of payments.entries()) {
    const label = `Payment ${i + 1}`;
    const amount = assertCents(p.amountCents, `${label} amount`);
    if (amount <= 0) throw new Error(`${label} amount must be more than zero`);
    if (amount > MAX_AMOUNT) throw new Error(`${label} amount is too large for one line`);
    const bsb = normaliseBsb(p.bsb);
    const acct = account(p.accountNumber, `${label} account number`);
    const key = `${bsb}|${acct.trim()}|${amount}|${String(p.reference ?? '').trim()}`;
    if (seen.has(key)) throw new Error(`${label} is an exact duplicate of an earlier line`);
    seen.add(key);
    creditCents += amount;
    lines.push(
      '1' + bsb + acct + ' ' + (p.code === GENERAL_CREDIT ? GENERAL_CREDIT : CREDIT) + digits(amount, 10, `${label} amount`) +
      leftCut(p.accountName, 32, `${label} account name`) + left(p.reference, 18, `${label} reference`) +
      traceBsb + traceAccount + remitter + '0'.repeat(8),
    );
  }
  if (creditCents > MAX_AMOUNT) throw new Error('File total is too large for one file');

  let debitCents = 0;
  if (balanced) {
    debitCents = creditCents;
    lines.push(
      '1' + traceBsb + traceAccount + ' ' + DEBIT + digits(debitCents, 10, 'Balancing amount') +
      leftCut(payer.userName, 32, 'User name') + left(description, 18, 'Description') +
      traceBsb + traceAccount + remitter + '0'.repeat(8),
    );
  }
  const count = lines.length - 1;
  lines.push(
    '7' + '999-999' + ' '.repeat(12) + digits(Math.abs(creditCents - debitCents), 10, 'Net total') +
    digits(creditCents, 10, 'Credit total') + digits(debitCents, 10, 'Debit total') +
    ' '.repeat(24) + digits(count, 6, 'Record count') + ' '.repeat(40),
  );
  for (const [i, line] of lines.entries()) {
    if (line.length !== 120) throw new Error(`Internal error: line ${i + 1} is ${line.length} characters, not 120`);
  }
  return { text: lines.join('\r\n') + '\r\n', count, creditCents, debitCents };
}

/** Read an ABA file back and check its own totals. Used to verify every file we build. */
export function readAba(text) {
  const lines = String(text).split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length < 3) throw new Error('ABA file is too short');
  for (const [i, line] of lines.entries()) {
    if (line.length !== 120) throw new Error(`Line ${i + 1} is ${line.length} characters, not 120`);
  }
  const head = lines[0];
  const tail = lines[lines.length - 1];
  if (head[0] !== '0' || tail[0] !== '7') throw new Error('ABA file must start with a 0 record and end with a 7 record');
  const details = lines.slice(1, -1).map((line, i) => {
    if (line[0] !== '1') throw new Error(`Line ${i + 2} is not a detail record`);
    return {
      bsb: line.slice(1, 8),
      accountNumber: line.slice(8, 17).trim(),
      code: line.slice(18, 20),
      amountCents: Number(line.slice(20, 30)),
      accountName: line.slice(30, 62).trim(),
      reference: line.slice(62, 80).trim(),
      traceBsb: line.slice(80, 87),
      traceAccount: line.slice(87, 96).trim(),
      remitter: line.slice(96, 112).trim(),
    };
  });
  const creditCents = details.filter((d) => d.code !== DEBIT).reduce((t, d) => t + d.amountCents, 0);
  const debitCents = details.filter((d) => d.code === DEBIT).reduce((t, d) => t + d.amountCents, 0);
  const totals = {
    netCents: Number(tail.slice(20, 30)),
    creditCents: Number(tail.slice(30, 40)),
    debitCents: Number(tail.slice(40, 50)),
    count: Number(tail.slice(74, 80)),
  };
  if (totals.creditCents !== creditCents || totals.debitCents !== debitCents ||
      totals.netCents !== Math.abs(creditCents - debitCents) || totals.count !== details.length) {
    throw new Error('ABA totals do not match its lines');
  }
  return {
    bankCode: head.slice(20, 23).trim(),
    userName: head.slice(30, 56).trim(),
    userId: head.slice(56, 62),
    description: head.slice(62, 74).trim(),
    processDate: head.slice(74, 80),
    details,
    ...totals,
  };
}
