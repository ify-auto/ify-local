/**
 * THE CONSENT SCREEN'S AUDIENCE (Google OAuth "Test users"), managed as a repeatable operation.
 *
 * WHAT AN AUDIENCE IS: while an OAuth consent screen is in Testing status, Google only lets the accounts
 * listed as TEST USERS sign in. "Audience Management" is the list of those addresses. It is NOT the same
 * thing as a Gmail connection: being on the audience means an account MAY be authorized, never that it
 * IS — the operator still connects each account on the Status tab.
 *
 * THE RULES THAT MAKE THIS SAFE, and each one is a rule the console is bad at:
 *
 *   1. THE WHOLE LIST IS THE UNIT, AND IT IS READ FIRST. Google replaces the audience with whatever is
 *      submitted, so an add MUST fetch the current list first and submit current + new, and a remove MUST
 *      fetch it first and submit current − removed. Submitting only the typed addresses would silently
 *      delete everyone else.
 *   2. NEVER TRUST 200. After writing, the list is READ BACK and each address is checked against it. A
 *      request that answers `ok` and changed nothing is reported as the truth it is.
 *   3. THE CAP IS 100. The limit is checked BEFORE writing, against the merged list, and an overflow is
 *      reported per-address instead of truncating silently.
 *   4. ONE WRITE AT A TIME. Operations are SERIALISED, so two clicks cannot interleave their
 *      read-modify-write and lose each other's change.
 *   5. A REFUSAL IS A REFUSAL. When the console is not available (the default — see `./console.js`), the
 *      operation is refused with one actionable sentence, never faked.
 *
 * NOTHING HERE STORES A SECRET. The activity log holds addresses and counts only: no cookie, no header,
 * no token, no client secret.
 */

import { AUDIENCE_LIMIT, CONSOLE_UNAVAILABLE } from './console.js';

export { AUDIENCE_LIMIT };

/** How many activity entries are kept (newest first). Enough to see a session's work, bounded. */
export const ACTIVITY_LIMIT = 50;

/** A conservative address test. It refuses the obviously wrong shape; the console is the real judge. */
const ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/** A tiny in-memory key/value store, so the service works with no persistence injected (tests). */
function memoryStorage() {
  const map = new Map();
  return {
    get: (key, fallback = null) => (map.has(key) ? map.get(key) : fallback),
    set: (key, value) => {
      map.set(key, value);
      return value;
    }
  };
}

/**
 * Splits whatever a person typed into addresses.
 *
 * One address, many lines, or a run of them separated by commas, semicolons or spaces — all of it is the
 * same intent. The answer says exactly what will happen to each entry, so the operator is never left
 * guessing which of six pasted addresses was the one that was wrong.
 *
 * @returns {{ valid: string[], invalid: Array<{ value: string, reason: string }> }}
 */
export function normalizeAddresses(input) {
  const raw = Array.isArray(input) ? input.flat(4) : String(input ?? '').split(/[\s,;]+/);
  const invalid = [];
  const seen = new Set();
  const valid = [];

  for (const piece of raw) {
    const value = String(piece ?? '').trim();
    if (!value) continue;
    const address = value.toLowerCase();
    if (!ADDRESS.test(address)) {
      invalid.push({ value, reason: 'That is not a valid email address.' });
      continue;
    }
    if (seen.has(address)) continue; // a duplicate the operator typed twice is one address
    seen.add(address);
    valid.push(address);
  }

  return { valid, invalid };
}

/**
 * Builds the audience service.
 *
 * @param {object} options
 * @param {object} options.transport - the Google console boundary (`./console.js`).
 * @param {{ get: Function, set: Function }} [options.storage] - where the cache and activity live.
 * @param {number} [options.limit]
 * @param {() => Date} [options.now]
 * @param {object} [options.log]
 */
export function createAudienceService({
  transport,
  storage = memoryStorage(),
  limit = AUDIENCE_LIMIT,
  now = () => new Date(),
  log = { info() {}, warn() {}, problem() {} }
} = {}) {
  if (!transport) throw new Error('the audience service needs a console transport');

  const CACHE_KEY = 'audience';
  const ACTIVITY_KEY = 'audienceActivity';

  /** The serialised tail of read-modify-write operations. One writer at a time, always. */
  let queue = Promise.resolve();
  const serialise = (work) => {
    const run = queue.then(work, work);
    // The chain must never reject, or every later operation inherits the failure.
    queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  const cache = () => {
    const value = storage.get(CACHE_KEY, null);
    return value && typeof value === 'object' ? value : { members: [], updatedAt: null };
  };
  const remember = (members) => storage.set(CACHE_KEY, { members: [...members].sort(), updatedAt: now().toISOString() });

  const activity = () => {
    const list = storage.get(ACTIVITY_KEY, []);
    return Array.isArray(list) ? list : [];
  };
  const record = (entry) => {
    storage.set(ACTIVITY_KEY, [entry, ...activity()].slice(0, ACTIVITY_LIMIT));
    return entry;
  };

  const configured = () => transport.available === true;

  /** The count/limit/remaining summary plus the cached members. Never invents a count. */
  function status() {
    const stored = cache();
    const members = Array.isArray(stored.members) ? stored.members : [];
    return {
      configured: configured(),
      connected: configured(),
      reason: configured() ? null : transport.reason ?? null,
      limit,
      // A count is only stated when the console is usable: an unavailable transport has no real number.
      count: configured() ? members.length : null,
      remaining: configured() ? Math.max(0, limit - members.length) : null,
      members,
      updatedAt: stored.updatedAt ?? null
    };
  }

  /** Reads the audience from Google and caches it. */
  async function list() {
    if (!configured()) return { ok: true, audience: status(), unavailable: true };
    const read = await transport.getAudience();
    if (read.ok !== true) {
      return { ok: false, error: read.error ?? 'audience_read_failed', message: read.message, audience: status() };
    }
    const members = Array.isArray(read.emails) ? read.emails.map((email) => String(email).toLowerCase()) : [];
    remember(members);
    return { ok: true, audience: status() };
  }

  /** The classification of per-address outcomes into the three statuses the panel shows. */
  function classify(outcomes, goodResults) {
    const good = outcomes.filter((outcome) => goodResults.includes(outcome.result)).length;
    if (outcomes.length > 0 && good === 0) return 'failed';
    return outcomes.length - good > 0 ? 'partial' : 'success';
  }

  /** Shared tail: read back, verify, and answer with per-address outcomes. */
  async function commit({ operation, outcomes, goodResults, logFields }) {
    const readBack = await transport.getAudience();
    if (readBack.ok !== true) {
      // The write may have landed. The honest answer is that it could not be VERIFIED.
      const entry = record({
        at: now().toISOString(),
        operation,
        requested: outcomes.length,
        succeeded: 0,
        failed: outcomes.length,
        status: 'failed'
      });
      log.warn('gmail', { step: 'audience-verify-failed', operation, code: readBack.error ?? null });
      return refusal(readBack.error ?? 'audience_verify_failed', readBack.message ?? 'The audience could not be read back.', {
        operation,
        outcomes,
        count: null,
        remaining: null,
        verified: false,
        status: 'failed',
        activity: entry
      });
    }

    const members = Array.isArray(readBack.emails) ? readBack.emails.map((email) => String(email).toLowerCase()) : [];
    remember(members);

    // VERIFY against the read-back list: an "added" address that is not there is not added.
    const verified = outcomes.map((outcome) => {
      if (outcome.result === 'added' && !members.includes(outcome.address)) {
        return { ...outcome, result: 'rejected', reason: 'Google did not confirm this address.' };
      }
      if (outcome.result === 'removed' && members.includes(outcome.address)) {
        return { ...outcome, result: 'failed', reason: 'Google did not remove this address.' };
      }
      return outcome;
    });

    const status = classify(verified, goodResults);
    const succeeded = verified.filter((outcome) => goodResults.includes(outcome.result)).length;
    const entry = record({
      at: now().toISOString(),
      operation,
      requested: verified.length,
      succeeded,
      failed: verified.length - succeeded,
      status
    });

    log.info('gmail', { step: 'audience-committed', operation, ...logFields, count: members.length, status });
    return {
      ok: true,
      operation,
      outcomes: verified,
      count: members.length,
      limit,
      remaining: Math.max(0, limit - members.length),
      verified: true,
      status,
      activity: entry
    };
  }

  /**
   * Adds addresses. The current list is fetched first, merged with the requested ones, de-duplicated and
   * capacity-checked, written as a WHOLE, then read back and verified.
   */
  function add({ addresses } = {}) {
    return serialise(async () => {
      if (!configured()) return refusal(CONSOLE_UNAVAILABLE, transport.reason ?? 'Google Cloud Console is not connected.');
      const { valid, invalid } = normalizeAddresses(addresses);
      if (!valid.length && !invalid.length) return refusal('no_addresses', 'Enter at least one email address.');

      const read = await transport.getAudience();
      if (read.ok !== true) return refusal(read.error ?? 'audience_read_failed', read.message ?? 'The audience could not be read.');
      const current = Array.isArray(read.emails) ? read.emails.map((email) => String(email).toLowerCase()) : [];

      const present = new Set(current);
      const outcomes = invalid.map((entry) => ({ address: entry.value, result: 'rejected', reason: entry.reason }));

      const toAdd = [];
      for (const address of valid) {
        if (present.has(address)) {
          outcomes.push({ address, result: 'already_present' });
          continue;
        }
        // Capacity is checked against the MERGED list, so a partial write can never slip past the cap.
        if (current.length + toAdd.length >= limit) {
          outcomes.push({ address, result: 'rejected', reason: `The audience is limited to ${limit} accounts.` });
          continue;
        }
        toAdd.push(address);
      }

      if (!toAdd.length) {
        return {
          ok: true,
          operation: 'add',
          outcomes,
          count: current.length,
          limit,
          remaining: Math.max(0, limit - current.length),
          verified: true,
          status: classify(outcomes, ['added', 'already_present']),
          activity: null
        };
      }

      const merged = [...current, ...toAdd];
      const written = await transport.setAudience({ emails: merged });
      if (written.ok !== true) {
        const entry = record({ at: now().toISOString(), operation: 'add', requested: toAdd.length, succeeded: 0, failed: toAdd.length, status: 'failed' });
        log.warn('gmail', { step: 'audience-write-failed', operation: 'add', code: written.error ?? null });
        return {
          ...refusal(written.error ?? 'audience_write_failed', written.message ?? 'The audience could not be updated.'),
          operation: 'add',
          outcomes,
          count: null,
          remaining: null,
          verified: false,
          status: 'failed',
          activity: entry
        };
      }

      for (const address of toAdd) outcomes.push({ address, result: 'added' });
      return commit({ operation: 'add', outcomes, goodResults: ['added', 'already_present'], logFields: { added: toAdd.length } });
    });
  }

  /**
   * Removes addresses. The current list is fetched IMMEDIATELY BEFORE the write, only the selected
   * addresses that are still present are removed, everything else is preserved, and the result is read
   * back and verified. OAuth resources (project, branding, client) are never touched.
   */
  function remove({ addresses } = {}) {
    return serialise(async () => {
      if (!configured()) return refusal(CONSOLE_UNAVAILABLE, transport.reason ?? 'Google Cloud Console is not connected.');
      const { valid } = normalizeAddresses(addresses);
      if (!valid.length) return refusal('no_addresses', 'Select at least one account to remove.');

      const read = await transport.getAudience();
      if (read.ok !== true) return refusal(read.error ?? 'audience_read_failed', read.message ?? 'The audience could not be read.');
      const current = Array.isArray(read.emails) ? read.emails.map((email) => String(email).toLowerCase()) : [];

      const present = new Set(current);
      const outcomes = [];
      const toRemove = [];
      for (const address of valid) {
        if (present.has(address)) {
          toRemove.push(address);
          outcomes.push({ address, result: 'removed' });
        } else {
          outcomes.push({ address, result: 'already_absent' });
        }
      }

      if (!toRemove.length) {
        return {
          ok: true,
          operation: 'remove',
          outcomes,
          count: current.length,
          limit,
          remaining: Math.max(0, limit - current.length),
          verified: true,
          status: classify(outcomes, ['removed', 'already_absent']),
          activity: null
        };
      }

      const removing = new Set(toRemove);
      const remaining = current.filter((address) => !removing.has(address));
      const written = await transport.setAudience({ emails: remaining });
      if (written.ok !== true) {
        const entry = record({ at: now().toISOString(), operation: 'remove', requested: toRemove.length, succeeded: 0, failed: toRemove.length, status: 'failed' });
        log.warn('gmail', { step: 'audience-write-failed', operation: 'remove', code: written.error ?? null });
        return {
          ...refusal(written.error ?? 'audience_write_failed', written.message ?? 'The audience could not be updated.'),
          operation: 'remove',
          outcomes,
          count: null,
          remaining: null,
          verified: false,
          status: 'failed',
          activity: entry
        };
      }

      return commit({ operation: 'remove', outcomes, goodResults: ['removed', 'already_absent'], logFields: { removed: toRemove.length } });
    });
  }

  /**
   * EMPTIES the audience. Used when the operator DISCONNECTS the Google account: the test users must not
   * survive a disconnect, so reconnecting starts from a clean slate. Read → write [] → read back.
   */
  function removeAll() {
    return serialise(async () => {
      if (!configured()) return refusal(CONSOLE_UNAVAILABLE, transport.reason ?? 'Google Cloud Console is not connected.');
      const read = await transport.getAudience();
      if (read.ok !== true) return refusal(read.error ?? 'audience_read_failed', read.message ?? 'The audience could not be read.');
      const current = Array.isArray(read.emails) ? read.emails.map((email) => String(email).toLowerCase()) : [];
      if (!current.length) {
        return { ok: true, operation: 'clear', outcomes: [], count: 0, limit, remaining: limit, verified: true, status: 'success', activity: null };
      }

      const written = await transport.setAudience({ emails: [] });
      if (written.ok !== true) {
        const entry = record({ at: now().toISOString(), operation: 'clear', requested: current.length, succeeded: 0, failed: current.length, status: 'failed' });
        log.warn('gmail', { step: 'audience-write-failed', operation: 'clear', code: written.error ?? null });
        return {
          ...refusal(written.error ?? 'audience_write_failed', written.message ?? 'The audience could not be cleared.'),
          operation: 'clear',
          outcomes: [],
          count: null,
          remaining: null,
          verified: false,
          status: 'failed',
          activity: entry
        };
      }

      return commit({
        operation: 'clear',
        outcomes: current.map((address) => ({ address, result: 'removed' })),
        goodResults: ['removed', 'already_absent'],
        logFields: { removed: current.length }
      });
    });
  }

  return { status, list, add, remove, removeAll, activity, normalizeAddresses };
}

