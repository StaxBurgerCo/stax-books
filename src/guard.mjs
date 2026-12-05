// The single gate every write to the outside world must pass (Xero, email, bank file release).
// Modes: 'test' (fixtures only), 'shadow' (real reads, says what it would do, writes nothing),
// 'live' (writes allowed). The default is never live.

export const MODES = ['test', 'shadow', 'live'];

export function loadSettings(env = process.env) {
  const mode = (env.BOOKS_MODE ?? 'test').toLowerCase();
  if (!MODES.includes(mode)) throw new Error(`BOOKS_MODE must be one of ${MODES.join(', ')}`);
  return {
    mode,
    paused: (env.BOOKS_PAUSED ?? 'false').toLowerCase() === 'true', // the off switch
    pausedStores: (env.BOOKS_PAUSED_STORES ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    payDay: Number(env.BOOKS_PAY_DAY ?? 2), // 0 Sunday .. 2 Tuesday
    // Emails the owner has switched on by name while everything else stays as it is (5 Dec 2026). Only these two can be named.
    liveEmails: (env.BOOKS_LIVE_EMAILS ?? '').split(',').map((s) => s.trim()).filter((s) => ['forward-to-dext', 'ask-resend'].includes(s)),
  };
}

/**
 * Decide whether a write may happen right now.
 * @returns {{ allowed: boolean, reason: string }}
 */
export function mayWrite({ settings, store, kind, tenant, action }) {
  const named = kind === 'email' && (settings.liveEmails ?? []).includes(action);
  if (settings.mode !== 'live' && !named) return { allowed: false, reason: `mode is ${settings.mode}, nothing is written` };
  if (settings.paused) return { allowed: false, reason: 'the off switch is on' };
  if (store && settings.pausedStores.includes(store)) return { allowed: false, reason: `${store} is paused` };
  if (kind === 'xero') {
    if (!tenant?.expected || !tenant?.actual) return { allowed: false, reason: 'the Xero organisation was not verified' };
    // A blank never matches a blank: an organisation with no id, legal name or ABN on record is not verified.
    const text = (v) => String(v ?? '').trim().toLowerCase();
    const abn = (v) => String(v ?? '').replace(/\D/g, '');
    const known = [tenant.expected, tenant.actual].every((t) => text(t.tenantId) && text(t.legalName) && abn(t.abn).length === 11);
    if (!known) return { allowed: false, reason: 'the Xero organisation has no ABN or legal name on record, so it was not verified' };
    const same = tenant.expected.tenantId === tenant.actual.tenantId &&
      text(tenant.expected.legalName) === text(tenant.actual.legalName) &&
      abn(tenant.expected.abn) === abn(tenant.actual.abn);
    if (!same) return { allowed: false, reason: `this Xero organisation is not ${store}'s` };
  }
  return { allowed: true, reason: 'ok' };
}

/**
 * Run a write through the gate and the audit log. In shadow and test modes the action is
 * logged as "would do" and `run` is never called.
 */
export async function guardedWrite({ settings, audit, store, kind, action, detail, tenant, run }) {
  const gate = mayWrite({ settings, store, kind, tenant, action });
  if (!gate.allowed) {
    audit.record({ store, action: `would:${action}`, mode: settings.mode, detail: { ...detail, notDone: gate.reason } });
    return { done: false, reason: gate.reason };
  }
  const started = audit.record({ store, action: `start:${action}`, mode: settings.mode, detail });
  try {
    const result = await run();
    audit.record({ store, action: `done:${action}`, mode: settings.mode, detail: { ref: started.seq, result } });
    return { done: true, result };
  } catch (error) {
    audit.record({ store, action: `failed:${action}`, mode: settings.mode, detail: { ref: started.seq, error: String(error?.message ?? error) } });
    return { done: false, reason: 'failed', error };
  }
}
