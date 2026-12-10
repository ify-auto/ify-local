/**
 * Unit test: DATETIME VARIABLES â€” the manifest declares them, the panel writes them, the server validates
 * and normalizes them, the database keeps them, and a payload reads them back as a REAL ARRAY.
 *
 * THE POINT OF THE SUITE is that nothing here names a variable. The manifest below declares `datetime`
 * fields at three different depths â€” one at the top level of a namespace, one inside a namespace, one two
 * levels down â€” and every rule is applied to whichever declaration says `"type": "datetime"`. The payload is
 * a stub only because a signed payload cannot be made in a unit test; the manifest, the controllers, the
 * database and the files are the real ones.
 *
 * WHAT IS PINNED:
 *
 *   1. the announcement reaches the panel at ANY nesting depth, and only the manifest decided it;
 *   2. the canonical value is what is STORED and what is DELIVERED â€” sorted, de-duplicated, `HH:MM`;
 *   3. a bad day, a bad time or a non-list is REFUSED, and the value already stored is untouched;
 *   4. `required` means at least one day, and a day with no times satisfies it;
 *   5. it survives a save, a reload, a session override and the payload lane as an array of objects;
 *   6. the other declared types behave exactly as they did (the regression half of the brief).
 *
 * Run with: node test/unit/datetime-variables.test.js
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let pass = 0;
let fail = 0;
const check = (condition, label, detail = '') => {
  if (condition) {
    pass += 1;
    console.log(`  PASS  ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${label}${detail ? ` â€” ${detail}` : ''}`);
  }
};
const section = (n, title) => console.log(`\n[${n}] ${title}`);
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

const scratch = mkdtempSync(join(tmpdir(), 'ify-datetime-'));
process.env.LOCAL_DATA_DIR = scratch;

const db = await import('../../src/sqlite/index.js');
db.open(join(scratch, 'datetime.db'));

const store = await import('../../src/profiles/store.js');
const { createProfilesController, flattenDeclarations } = await import('../../src/profiles/controller.js');
const { createDataController, validateValues, isDeclaredType, canonicalValue } = await import('../../src/data/index.js');
const { normalizeValue } = await import('../../public/js/core/variables-schema.js');

const quiet = { info() {}, warn() {}, error() {}, problem() {} };

/**
 * ONE manifest, every shape. The `datetime` declarations are deliberately at three depths and in three
 * namespaces, and none of them is special: the type is the whole instruction.
 */
const MANIFEST = {
  id: 'blsify',
  version: '1.0.0',
  engine: '1.0.0',
  schema: {
    variables: {
      watcher: {
        slots: { type: 'datetime', required: false }
      },
      booking: {
        available: { type: 'datetime', required: true },
        note: { type: 'string' }
      },
      schedule: {
        preferences: {
          windows: { type: 'datetime' },
          retries: { type: 'number' }
        }
      },
      account: {
        email: { type: 'string', required: true },
        flags: { type: 'object' },
        codes: { type: 'array' },
        active: { type: 'boolean' }
      }
    }
  },
  pages: []
};

const payloads = {
  active: () => ({ ok: true, id: 'blsify', version: '1.0.0', keyId: 'KEY-1', record: { manifest: MANIFEST } })
};
const auth = { status: () => ({ state: 'signed_in', profileId: 'PROF-ACCOUNT' }) };
const OWNER = {
  id: 'SESSION-DT-AAAA',
  executionId: 'EXEC-DT-AAAA',
  localProfileId: null,
  url: 'https://example.test/app'
};
const sessions = { ownerFor: () => OWNER, localSessionFor: () => ({ id: OWNER.id }) };
const CONTEXT = { tabId: 1, frameId: 0, executionId: OWNER.executionId, url: OWNER.url };

/**
 * THE CLOCK THIS SUITE RUNS ON — 15 January 2026, 09:00 local.
 *
 * A `datetime` value may not hold a day before today, so a suite that used the REAL clock would start failing
 * the day the wall calendar moved past its fixtures. Every date below is in the future of this pinned moment,
 * and the window tests below move it deliberately.
 */
let now = () => new Date(2026, 0, 15, 9, 0, 0);
const setClock = (year, month, day, hour, minute) => {
  now = () => new Date(year, month - 1, day, hour, minute, 30);
};

const dataForProfile = (profileId) =>
  createDataController({ payloads, storage: store.dataStore(String(profileId)), auth, sessions, now: () => now(), log: quiet });
const profiles = createProfilesController({ dataForProfile, now: () => now() });

const profile = store.create({ label: 'DATES', gmail: 'dates@gmail.com' }).profile;
check(Boolean(profile), 'a local profile exists to hold the values');

const declared = (path) => (profiles.variables(profile.id).variables ?? []).find((entry) => entry.path === path) ?? null;
const write = (path, value) => profiles.setVariable(profile.id, { path, value });
const deliver = (path) => dataForProfile(profile.id).get({ path: `schema.variables.${path}`, context: CONTEXT });


// ------------------------------------------------------- [1] the manifest is the instruction
section(1, 'every `datetime` declaration becomes the picker, at whatever depth it sits');

const flat = flattenDeclarations(MANIFEST.schema.variables, null);
const paths = flat.map((entry) => entry.path);
check(paths.includes('watcher.slots'), 'a declaration one level down is listed', paths.join(','));
check(paths.includes('booking.available'), 'a second namespace is listed');
check(paths.includes('schedule.preferences.windows'), 'a declaration TWO levels down is listed too');
check(paths.length === 9, 'every declared value is listed, containers are not', String(paths.length));

for (const path of ['watcher.slots', 'booking.available', 'schedule.preferences.windows']) {
  const entry = declared(path);
  check(entry?.type === 'datetime', `${path}: the declared type is the manifestâ€™s own`, entry?.type);
  check(entry?.editable === true, `${path}: and the panel can edit it`);
}
check(declared('booking.available')?.required === true, 'a required datetime carries its `required`');
check(declared('watcher.slots')?.required === false, 'an optional one carries that instead');
check(declared('account.email')?.type === 'string', 'the other declarations keep their own types');
check(declared('schedule.preferences.retries')?.type === 'number', 'at every depth');
check(declared('account.flags')?.type === 'object' && declared('account.codes')?.type === 'array', 'object and array are unchanged');

// --------------------------------------------------- [2] writing normalizes, and the value lives
section(2, 'a written value is canonical, and the canonical value is what is stored');

const WRITTEN = [
  { date: '2026-12-25', times: ['18:45', '08:45', '08:45'] },
  { date: '2026-12-20', times: [] },
  { date: '2026-12-21', times: ['10:30', '9:00'] }
];
const saved = await write('watcher.slots', WRITTEN);
check(saved.ok === true, 'the value is accepted', JSON.stringify(saved).slice(0, 200));
check(
  same(saved.variable?.value, [
    { date: '2026-12-20', times: [] },
    { date: '2026-12-21', times: ['09:00', '10:30'] },
    { date: '2026-12-25', times: ['08:45', '18:45'] }
  ]),
  'the answer reports the canonical value',
  JSON.stringify(saved.variable?.value)
);

const storedEntry = declared('watcher.slots');
check(Array.isArray(storedEntry.value), 'what the panel reads back is an ARRAY');
check(typeof storedEntry.value !== 'string', 'never JSON-encoded text');
check(storedEntry.configured === true, 'and it is marked as set');
check(
  same(storedEntry.value, [
    { date: '2026-12-20', times: [] },
    { date: '2026-12-21', times: ['09:00', '10:30'] },
    { date: '2026-12-25', times: ['08:45', '18:45'] }
  ]),
  'sorted by day, and by time within each day'
);
check(same(storedEntry.value[0].times, []), 'the whole day kept its empty list');

// The DATABASE half: the row is a real array after the JSON round trip, not a string in disguise.
const rawRow = store.dataStore(profile.id).get('data');
const rawValue = rawRow?.schema?.variables?.watcher?.slots;
check(Array.isArray(rawValue), 'the stored row holds a real array');
check(typeof rawValue[0].date === 'string' && Array.isArray(rawValue[0].times), 'with date strings and time arrays');
check(!/^\[?"/.test(JSON.stringify(rawValue)), 'and is not a doubly-encoded string');

// A FRESH controller reads the same value: nothing lived only in memory.
const reopened = createDataController({
  payloads,
  storage: store.dataStore(profile.id),
  auth,
  sessions,
  now: () => now(),
  log: quiet
});
const afterReload = reopened.snapshot();
check(afterReload.ok === true, 'a new controller reads the profile');
check(same(afterReload.values?.watcher?.slots, storedEntry.value), 'and the value it reads is the same array');
check(
  validateValues({ slots: { type: 'datetime', required: false } }, { slots: afterReload.values?.watcher?.slots }).ok === true,
  'which still satisfies its own declaration'
);


// ------------------------------------------------------------- [3] required means one DAY
section(3, '`required` asks for at least one day — never for a time');

// `booking.available` is `required: true`. A SINGLE DAY WITH NO TIMES is the whole day, so it satisfies it.
const wholeDaySaved = await write('booking.available', [{ date: '2026-12-20', times: [] }]);
check(wholeDaySaved.ok === true, 'a required datetime accepts one day with no times', JSON.stringify(wholeDaySaved).slice(0, 160));

const emptyRequired = await write('booking.available', []);
check(emptyRequired.ok === false, 'the empty list is refused where the manifest says required');
check(
  (emptyRequired.problems ?? []).some((problem) => problem.includes('required')),
  'and the reason says so',
  JSON.stringify(emptyRequired.problems)
);
check(same(declared('booking.available').value, [{ date: '2026-12-20', times: [] }]), 'the stored day was not disturbed');

const emptyOptional = await write('watcher.slots', []);
check(emptyOptional.ok === true, 'an OPTIONAL datetime accepts the empty list — it is a real answer');
check(same(declared('watcher.slots').value, []), 'and stores it as the empty array');
check(Array.isArray(declared('watcher.slots').value), 'not as an absence and not as a string');

// The form's own rule, from the shared schema module, agrees with the server's.
const entryOptional = { path: 'x', name: 'x', type: 'datetime', required: false, editable: true, options: null };
const entryRequired = { ...entryOptional, required: true };
check(same(normalizeValue(entryOptional, []).value, []), 'the form writes `[]` for an optional empty selection');
check(normalizeValue(entryOptional, []).blank !== true, 'and does NOT treat it as an untouched field');
check(normalizeValue(entryRequired, []).error === 'A value is required.', 'the form refuses an empty required value');
check(
  same(normalizeValue(entryRequired, [{ date: '2026-12-20' }]).value, [{ date: '2026-12-20', times: [] }]),
  'and accepts a whole day for a required one'
);

// ---------------------------------------------------- [4] the refusals, and what survives them
section(4, 'a malformed value is refused, named, and never replaces what was stored');

await write('watcher.slots', [{ date: '2026-12-21', times: ['09:00'] }]);
const held = JSON.stringify(declared('watcher.slots').value);

for (const [label, value] of [
  ['a JSON string', '[{"date":"2026-12-20","times":[]}]'],
  ['a single object', { date: '2026-12-20', times: [] }],
  ['a day that does not exist', [{ date: '2026-02-30', times: [] }]],
  ['an impossible time', [{ date: '2026-12-20', times: ['24:00'] }]],
  ['times that are not a list', [{ date: '2026-12-20', times: '09:00' }]],
  ['an entry that is not an object', ['2026-12-20']]
]) {
  const refused = await write('watcher.slots', value);
  check(refused.ok === false, `${label} is refused`, JSON.stringify(refused).slice(0, 120));
  check((refused.problems ?? []).length > 0, `${label} says why`);
  check(JSON.stringify(declared('watcher.slots').value) === held, `${label} left the stored value alone`);
}

const quoted = JSON.stringify(await write('watcher.slots', [{ date: '2026-02-30', times: [] }]));
check(!quoted.includes('2026-02-30'), 'the refusal does not quote the date it refused', quoted);

// The type test the data layer publishes agrees, so a caller can ask without writing.
check(isDeclaredType([{ date: '2026-12-20', times: [] }], 'datetime') === true, 'the declared type test accepts a valid list');
check(isDeclaredType('2026-12-20', 'datetime') === false, 'and refuses text');
check(same(canonicalValue({ type: 'datetime' }, [{ date: '2026-12-20', times: ['9:15'] }]), [{ date: '2026-12-20', times: ['09:15'] }]), 'canonicalValue normalizes a datetime');
const freeObject = { anything: [1, 2, 3] };
check(canonicalValue({ type: 'object' }, freeObject) === freeObject, 'and leaves every other type exactly as it was');


// -------------------------------------------------- [5] persistence, the session, and the payload
section(5, 'the array survives a save, a session override and the payload lane');

const EXAMPLE = [
  { date: '2026-12-20', times: [] },
  { date: '2026-12-21', times: ['09:00', '10:30'] },
  { date: '2026-12-25', times: ['08:45'] }
];
await write('watcher.slots', EXAMPLE);
await write('account.email', 'dates@gmail.com');
await write('schedule.preferences.windows', [{ date: '2026-03-29', times: ['07:30'] }]);

const payloadLane = await deliver('watcher.slots');
check(payloadLane.ok === true, 'the payload lane serves it', JSON.stringify(payloadLane).slice(0, 160));
check(Array.isArray(payloadLane.value), 'as a REAL ARRAY');
check(same(payloadLane.value, EXAMPLE), 'holding exactly the days that were saved', JSON.stringify(payloadLane.value));
check(
  payloadLane.value.every((item) => same(Object.keys(item), ['date', 'times'])),
  'each item carries `date` and `times` and nothing else'
);
check(
  payloadLane.value.every((item) => /^\d{4}-\d{2}-\d{2}$/.test(item.date) && item.times.every((t) => /^\d{2}:\d{2}$/.test(t))),
  'in the exact shape BlsSlot.plan() reads'
);
check(same(JSON.parse(JSON.stringify(payloadLane.value)), EXAMPLE), 'and it survives a JSON round trip unchanged');
check(
  payloadLane.value.map((item) => item.date).join(',') === '2026-12-20,2026-12-21,2026-12-25',
  'no day moved — no timezone shift, in either direction'
);
const dst = await deliver('schedule.preferences.windows');
check(same(dst.value, [{ date: '2026-03-29', times: ['07:30'] }]), 'a day on a DST boundary is delivered as the same day', JSON.stringify(dst.value));

// A SESSION override: the same canonical rule, and the session reads its own days.
const SESSION = 'SESSION-DT-CUSTOM';
const override = await dataForProfile(profile.id).setSession({
  sessionId: SESSION,
  path: 'schema.variables.watcher.slots',
  value: [
    { date: '2027-01-05', times: ['16:00', '08:00'] },
    { date: '2027-01-05', times: ['08:00'] }
  ]
});
check(override.ok === true, 'a session override is accepted', JSON.stringify(override).slice(0, 160));
check(
  same(override.value, [{ date: '2027-01-05', times: ['08:00', '16:00'] }]),
  'and stored canonical, like the profile value',
  JSON.stringify(override.value)
);
const sessionView = dataForProfile(profile.id).sessionSnapshot(SESSION);
check(sessionView.ok === true, 'the session snapshot reads');
check(
  same(sessionView.effective?.watcher?.slots, [{ date: '2027-01-05', times: ['08:00', '16:00'] }]),
  'and the session reads its OWN days'
);
check(same(sessionView.values?.watcher?.slots, EXAMPLE), 'while the profile value is untouched');

const removed = await dataForProfile(profile.id).removeSession({ sessionId: SESSION, path: 'schema.variables.watcher.slots' });
check(removed.ok === true, 'the override can be cleared');
check(
  same(dataForProfile(profile.id).sessionSnapshot(SESSION).effective?.watcher?.slots, EXAMPLE),
  'and the session falls back to the profile days'
);

// The whole form's validation, once every required declaration has a value.
const complete = dataForProfile(profile.id).snapshot();
check(complete.validation.ok === true, 'the complete form satisfies the manifest', JSON.stringify(complete.validation.errors));
check(
  complete.declared?.watcher?.slots?.type === 'datetime',
  'and the declaration is still the manifest’s own'
);



// ------------------------------------------------------------------- [6] nothing else moved
section(6, 'the other declared types behave exactly as they did');

const objectValue = { nested: [1, 2], flag: true };
const savedObject = await write('account.flags', objectValue);
check(savedObject.ok === true && same(savedObject.variable?.value, objectValue), 'an object is stored verbatim');
const arrayValue = ['A', 'B', 3];
const savedArray = await write('account.codes', arrayValue);
check(savedArray.ok === true && same(savedArray.variable?.value, arrayValue), 'a free-form array is stored verbatim');
check((await write('account.active', 'true')).variable?.value === true, 'a boolean still takes "true"');
check((await write('schedule.preferences.retries', '7')).variable?.value === 7, 'a number still takes "7"');
check((await write('account.email', 'dates@gmail.com')).ok === true, 'a string is stored as text');

check((await write('account.flags', ['not', 'an', 'object'])).ok === false, 'an array is still not an object');
check((await write('account.codes', { a: 1 })).ok === false, 'an object is still not an array');
check((await write('schedule.preferences.retries', 'many')).ok === false, 'a non-number is still refused');
check((await write('account.active', 'yes')).ok === false, 'a non-boolean is still refused');

const unknownType = flattenDeclarations({ legacy: { type: 'date' } }, null)[0];
check(unknownType.editable === false, 'a type the manifest invents is still READ-ONLY — datetime widened nothing');
check(
  normalizeValue({ path: 'legacy', name: 'legacy', type: 'date', editable: true, required: false }, '2026-01-01').error !== undefined,
  'and the form still refuses it'
);

// The payload lane for the other types is untouched: a string is handed over as the stored string.
const emailOnPayloadLane = await deliver('account.email');
check(emailOnPayloadLane.ok === true && emailOnPayloadLane.value === 'dates@gmail.com', 'a string is delivered as text');
const objectOnPayloadLane = await deliver('account.flags');
check(same(objectOnPayloadLane.value, objectValue), 'an object is delivered exactly as stored');

// Required-field behaviour: removing a required value is reported, and putting it back clears it.
await dataForProfile(profile.id).remove({ path: 'schema.variables.account.email' });
const missing = dataForProfile(profile.id).snapshot();
check(missing.validation.ok === false, 'a missing required value is reported');
check(
  (missing.validation.errors ?? []).some((error) => error.includes('account.email')),
  'by its own path',
  JSON.stringify(missing.validation.errors)
);
await write('account.email', 'dates@gmail.com');
check(dataForProfile(profile.id).snapshot().validation.ok === true, 'and restoring it makes the form valid again');

// -------------------------------------------------- [7] the server's own window, on its own clock
section(7, 'the SERVER refuses a past day and a passed time — on its clock, not the browser’s');

setClock(2026, 1, 15, 9, 0);

const pastDay = await write('watcher.slots', [{ date: '2026-01-14', times: [] }]);
check(pastDay.ok === false, 'a day before today is refused', JSON.stringify(pastDay).slice(0, 160));
check(
  (pastDay.problems ?? []).some((problem) => problem.includes('before today')),
  'and the reason says it is before today',
  JSON.stringify(pastDay.problems)
);
const notStored = declared('watcher.slots');
check(
  JSON.stringify(notStored?.value) !== JSON.stringify([{ date: '2026-01-14', times: [] }]),
  'and nothing of it was stored'
);

const todayWholeDay = await write('watcher.slots', [{ date: '2026-01-15', times: [] }]);
check(todayWholeDay.ok === true, 'TODAY as a whole day is accepted', JSON.stringify(todayWholeDay).slice(0, 160));

const todayPast = await write('watcher.slots', [{ date: '2026-01-15', times: ['08:00'] }]);
check(todayPast.ok === false, 'a time already passed today is refused');
check(
  (todayPast.problems ?? []).some((problem) => problem.includes('before 09:00')),
  'naming the clock it was judged against',
  JSON.stringify(todayPast.problems)
);

const todayNow = await write('watcher.slots', [{ date: '2026-01-15', times: ['09:00', '17:30'] }]);
check(todayNow.ok === true, 'the current minute and a later one are accepted');
check(same(declared('watcher.slots').value, [{ date: '2026-01-15', times: ['09:00', '17:30'] }]), 'and stored as sent');

const tomorrowEarly = await write('watcher.slots', [{ date: '2026-01-16', times: ['00:00'] }]);
check(tomorrowEarly.ok === true, 'a future day allows ANY minute, including midnight');

// The DATA LAYER is the second, independent gate: it is called directly here, bypassing the profiles route.
const directPast = await dataForProfile(profile.id).set({
  path: 'schema.variables.watcher.slots',
  value: [{ date: '2026-01-10', times: [] }]
});
check(directPast.ok === false, 'the data controller refuses it even when the route is bypassed');
check(
  String(directPast.message ?? '').includes('passed'),
  'with a clear sentence that quotes no internals',
  String(directPast.message)
);

const overridePast = await dataForProfile(profile.id).setSession({
  sessionId: 'SESSION-DT-PAST',
  path: 'schema.variables.watcher.slots',
  value: [{ date: '2026-01-01', times: [] }]
});
check(overridePast.ok === false, 'a SESSION override cannot get round it either');

// The clock moves on: a value that was fine at 09:00 is refused at 18:00 the same day.
setClock(2026, 1, 15, 18, 0);
const laterToday = await write('watcher.slots', [{ date: '2026-01-15', times: ['09:00'] }]);
check(laterToday.ok === false, 'a time that has since passed is refused at the new clock');

// A STORED value that has gone stale is still DELIVERED: the payload's configuration is not broken by time.
setClock(2026, 1, 20, 9, 0);
const staleDelivery = await deliver('watcher.slots');
check(staleDelivery.ok === true, 'a stored day in the past is still readable by the payload', JSON.stringify(staleDelivery).slice(0, 160));
check(same(staleDelivery.value, [{ date: '2026-01-16', times: ['00:00'] }]), 'and delivered exactly as stored');

setClock(2026, 1, 15, 9, 0);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

