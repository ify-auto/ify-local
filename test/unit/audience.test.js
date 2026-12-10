/**
 * Unit test: THE AUDIENCE SERVICE — add, remove, preserve, capacity, read-back verification, serialisation.
 *
 * The Google console boundary is a FAKE transport, so the service's OWN rules are what is under test: the
 * whole-list read-modify-write, the de-duplication, the 100-account cap, the "already present / already
 * absent" outcomes, and the refusal to trust a 200. The shipped default transport is also exercised: with
 * no console session, every operation must REFUSE rather than invent a result.
 *
 * Run with: node test/unit/audience.test.js
 */

import { createAudienceService, normalizeAddresses, AUDIENCE_LIMIT } from '../../src/gmail/audience.js';
import { createUnavailableTransport, CONSOLE_UNAVAILABLE } from '../../src/gmail/console.js';

let pass = 0;
let fail = 0;
const check = (condition, label, detail = '') => {
  if (condition) {
    pass += 1;
    console.log(`  PASS  ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
};
const section = (n, title) => console.log(`\n[${n}] ${title}`);

const quiet = { info() {}, warn() {}, problem() {} };

/** In-memory storage, so activity and the cache survive between calls exactly as the real store does. */
function memory() {
  const map = new Map();
  return { get: (key, fallback = null) => (map.has(key) ? map.get(key) : fallback), set: (key, value) => (map.set(key, value), value) };
}

/** A transport that keeps a real list and records every write, so the WHOLE-list rule can be asserted. */
function fakeTransport(initial = []) {
  let emails = [...initial];
  const calls = { get: 0, set: [] };
  return {
    available: true,
    reason: null,
    calls,
    state: () => [...emails],
    async getAudience() {
      calls.get += 1;
      return { ok: true, emails: [...emails] };
    },
    async setAudience({ emails: next }) {
      calls.set.push([...next]);
      emails = [...next];
      return { ok: true, emails: [...emails] };
    },
    async runSetupStage() {
      return { ok: false, error: 'not_used', message: 'not used here' };
    }
  };
}

/** A transport that answers `ok` and changes NOTHING — the silent-rejection case. */
function lyingTransport() {
  return {
    available: true,
    reason: null,
    async getAudience() {
      return { ok: true, emails: [] };
    },
    async setAudience() {
      return { ok: true, emails: [] };
    }
  };
}

// ------------------------------------------------------------------ [1] parsing addresses
section(1, 'what a person typed is parsed the same way every time');

const parsed = normalizeAddresses('One@Example.com\n two@example.com, three@example.com;four@example.com  one@example.com');
check(parsed.valid.length === 4, 'four unique addresses from mixed separators', JSON.stringify(parsed.valid));
check(parsed.valid.every((email) => email === email.toLowerCase()), 'normalised to lower case');
const bad = normalizeAddresses('not-an-email\nok@example.com\n@nope.com');
check(bad.valid.length === 1 && bad.invalid.length === 2, 'invalid entries are reported, valid ones kept', JSON.stringify(bad));

// ------------------------------------------------------------------ [2] no console session
section(2, 'with no Google console session, every operation REFUSES — nothing is invented');

const offline = createAudienceService({ transport: createUnavailableTransport(), storage: memory(), log: quiet });
const offlineStatus = offline.status();
check(offlineStatus.connected === false, 'the summary says it is not connected');
check(offlineStatus.count === null && offlineStatus.remaining === null, 'and states NO count (never a guess)');
check(Boolean(offlineStatus.reason), 'with a sentence a person can act on');

const offlineAdd = await offline.add({ addresses: 'a@example.com' });
check(offlineAdd.ok === false && offlineAdd.error === CONSOLE_UNAVAILABLE, 'adding is refused with console_unavailable', JSON.stringify(offlineAdd.error));
const offlineRemove = await offline.remove({ addresses: 'a@example.com' });
check(offlineRemove.ok === false && offlineRemove.error === CONSOLE_UNAVAILABLE, 'removing is refused too');
const offlineList = await offline.list();
check(offlineList.ok === true && offlineList.unavailable === true, 'listing reports unavailable without throwing');

// ------------------------------------------------------------------ [3] adding
section(3, 'adding merges with the CURRENT list, de-duplicates, and keeps everyone else');

const transport = fakeTransport(['existing@example.com']);
const service = createAudienceService({ transport, storage: memory(), log: quiet });

const first = await service.add({ addresses: 'new@example.com' });
check(first.ok === true && first.status === 'success', 'a new address is added', JSON.stringify(first.status));
check(first.outcomes.some((o) => o.address === 'new@example.com' && o.result === 'added'), 'and reported as added');
check(first.count === 2, 'the verified count reflects the merge', String(first.count));
check(
  transport.calls.set.at(-1).includes('existing@example.com') && transport.calls.set.at(-1).includes('new@example.com'),
  'the WHOLE list was written (never only the new address)',
  JSON.stringify(transport.calls.set.at(-1))
);

const dup = await service.add({ addresses: 'new@example.com' });
check(dup.outcomes.some((o) => o.result === 'already_present'), 'adding an existing address reads already_present');
check(transport.calls.set.length === 1, 'and performs no write at all', String(transport.calls.set.length));

const mixed = await service.add({ addresses: 'brand@example.com, broken@, existing@example.com' });
check(mixed.status === 'partial', 'a mixed batch is a partial success', JSON.stringify(mixed.status));
check(mixed.outcomes.find((o) => o.address === 'broken@')?.result === 'rejected', 'the invalid address is rejected');
check(mixed.outcomes.filter((o) => o.result === 'added').length === 1, 'the valid new one is added');
check(mixed.outcomes.filter((o) => o.result === 'already_present').length === 1, 'and the duplicate is reported as present');

// ------------------------------------------------------------------ [4] the 100-account cap
section(4, 'the cap is checked BEFORE writing, against the merged list');

const small = createAudienceService({ transport: fakeTransport(['a@x.com', 'b@x.com']), storage: memory(), limit: 3, log: quiet });
const overflow = await small.add({ addresses: 'c@x.com\nd@x.com\ne@x.com' });
check(overflow.count === 3, 'only the accounts that fit are added', String(overflow.count));
check(overflow.outcomes.filter((o) => o.result === 'rejected').length === 2, 'the overflow is rejected per address', JSON.stringify(overflow.outcomes));
check(overflow.status === 'partial', 'and the whole operation is a partial success');
check(AUDIENCE_LIMIT === 100, 'the shipped limit is 100');

// ------------------------------------------------------------------ [5] removing
section(5, 'removing takes only the selected accounts, and preserves every other one');

const remover = fakeTransport(['a@x.com', 'b@x.com', 'c@x.com']);
const removal = createAudienceService({ transport: remover, storage: memory(), log: quiet });
const removed = await removal.remove({ addresses: 'b@x.com' });
check(removed.ok === true && removed.status === 'success', 'the removal succeeds');
check(removed.outcomes.some((o) => o.address === 'b@x.com' && o.result === 'removed'), 'and is reported as removed');
check(remover.state().join(',') === 'a@x.com,c@x.com', 'the unselected accounts are preserved', remover.state().join(','));
const absent = await removal.remove({ addresses: 'ghost@x.com' });
check(absent.outcomes.some((o) => o.result === 'already_absent'), 'an absent account reads already_absent');
check(remover.state().length === 2, 'and nothing is written for it');

// ------------------------------------------------------------------ [6] never trust 200
section(6, 'a 200 that changed nothing is reported as the failure it is (read-back verification)');

const liar = createAudienceService({ transport: lyingTransport(), storage: memory(), log: quiet });
const lied = await liar.add({ addresses: 'a@x.com' });
check(lied.status === 'failed' || lied.status === 'partial', 'the operation is NOT reported as success', JSON.stringify(lied.status));
check(lied.outcomes.some((o) => o.result === 'rejected'), 'the address is rejected because it is not in the read-back list', JSON.stringify(lied.outcomes));

// ------------------------------------------------------------------ [7] serialised + no secret
section(7, 'operations are serialised, and the activity log holds no secret');

const concurrent = fakeTransport([]);
const both = createAudienceService({ transport: concurrent, storage: memory(), log: quiet });
await Promise.all([both.add({ addresses: 'one@x.com' }), both.add({ addresses: 'two@x.com' })]);
check(concurrent.state().length === 2, 'two concurrent adds do not lose each other', concurrent.state().join(','));

const entries = both.activity();
check(entries.length >= 1, 'the activity log records the operations');
check(entries.every((entry) => typeof entry.at === 'string' && typeof entry.operation === 'string'), 'each entry has a timestamp and an operation');
check(!/secret|token|cookie|authorization/i.test(JSON.stringify(entries)), 'and never a secret, a token or a cookie');

// ------------------------------------------------------------------ [8] emptying the audience
section(8, 'removeAll empties the audience — the disconnect reset');

const resetTransport = fakeTransport(['a@x.com', 'b@x.com']);
const resetService = createAudienceService({ transport: resetTransport, storage: memory(), log: quiet });
const cleared = await resetService.removeAll();
check(cleared.ok === true && cleared.status === 'success', 'the clear succeeds');
check(cleared.count === 0 && resetTransport.state().length === 0, 'and Google holds an EMPTY list', JSON.stringify(resetTransport.state()));
check(
  cleared.outcomes.length === 2 && cleared.outcomes.every((o) => o.result === 'removed'),
  'each removed address is reported',
  JSON.stringify(cleared.outcomes)
);

const alreadyEmpty = await resetService.removeAll();
check(alreadyEmpty.ok === true && alreadyEmpty.count === 0, 'an already-empty audience is a no-op');
check(resetTransport.calls.set.length === 1, 'and performs no second write', String(resetTransport.calls.set.length));

const offlineReset = await offline.removeAll();
check(offlineReset.ok === false && offlineReset.error === CONSOLE_UNAVAILABLE, 'and an unsigned session refuses it');

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail === 0 ? 0 : 1;

