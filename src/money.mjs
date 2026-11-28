// Money is always whole cents (integers). Never floats.

export function toCents(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Not a money amount: ${value}`);
    return Math.round(value * 100);
  }
  const text = String(value ?? '').trim().replace(/[$,\s]/g, '');
  const m = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!m) throw new Error(`Not a money amount: ${value}`);
  const cents = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0') || 0);
  return m[1] ? -cents : cents;
}

export function assertCents(cents, label = 'amount') {
  if (!Number.isSafeInteger(cents)) throw new Error(`${label} must be whole cents, got ${cents}`);
  return cents;
}

export function formatCents(cents) {
  assertCents(cents);
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${sign}$${dollars}.${String(abs % 100).padStart(2, '0')}`;
}

export function sumCents(list) {
  return list.reduce((total, c) => total + assertCents(c), 0);
}
