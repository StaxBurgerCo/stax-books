// Read one invoice file from disk and print what Books makes of it. For trying real invoices by hand.
//   ANTHROPIC_API_KEY=... node scripts/read-invoice.mjs path/to/invoice.pdf [sender@supplier.com]
// With no books to match against it prints the reading only. Sends the file to Anthropic and nowhere else.
import { readFileSync } from 'node:fs';
import { createInvoiceReader } from '../src/invoice-reader.mjs';

const [path, from = ''] = process.argv.slice(2);
if (!path) { console.error('Usage: node scripts/read-invoice.mjs <file.pdf|.jpg|.png> [sender address]'); process.exit(2); }
const ext = path.toLowerCase().split('.').at(-1);
const type = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[ext];
if (!type) { console.error('Only PDF, JPG, PNG or WebP.'); process.exit(2); }
const reader = createInvoiceReader();
if (!reader.enabled) { console.error('Set ANTHROPIC_API_KEY first.'); process.exit(2); }
const reading = await reader.read({ files: [{ name: path, type, data: readFileSync(path).toString('base64') }], email: { from, subject: '', text: '' } });
// Bank details are shown as present or absent only.
console.log(JSON.stringify({ ...reading, bank: reading.bank ? '[printed on the invoice]' : null }, null, 2));
