/**
 * Unit test: THE SHIPPED 5.3.0 MANIFEST — enums stay renderable, and eligibility follows the selections.
 *
 * WHY THIS SUITE EXISTS. The panel once rendered "No option of this variable is eligible…" for three of
 * the four enums in this real payload: `visaType` is gated on `country` (a name the payload never
 * declares), and `visaCategory`/`visaSubType` are gated on variables an operator has not chosen yet. The
 * render path treated "no selection" as "does not match", so a rule that could not be answered hid every
 * option and the group could never be filled.
 *
 * THE RULE THIS PINS: only a CONTRADICTION withholds an option. A criterion with no selection is
 * UNAVAILABLE, and an option awaiting one is offered (`pending`), because the absence of an answer is not
 * a refusal. Every enum of the shipped manifest is therefore usable on a fresh profile, and the panel's
 * dead-end notice appears only when the stored selections genuinely exclude every option.
 *
 * The manifest is a FIXTURE copied verbatim from the delivered payload
 * (`data/payloads/blsify/5.3.0/manifest.json`), so the suite tests the payload that ships.
 *
 * Run with: node test/unit/enum-manifest.test.js
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createSelectionLookup, describeEnumOptions, enumOptions, underVerdict } from '../../public/js/core/enums.js';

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
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

const MANIFEST = JSON.parse(readFileSync(new URL('../fixtures/manifest-5.3.0.json', import.meta.url), 'utf8'));
const DECLARED = MANIFEST.schema.variables;

check(MANIFEST.version === '5.3.0', 'the fixture IS the 5.3.0 payload', MANIFEST.version);

/** Every VALUE declaration of the manifest, with its dotted path — walked, never listed by hand. */
function valueDeclarations(node, prefix = '', out = []) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return out;
  for (const [name, spec] of Object.entries(node)) {
    const path = prefix ? `${prefix}.${name}` : name;
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) continue;
    if (typeof spec.type === 'string') {
      out.push({ path, name, spec });
      continue;
    }
    valueDeclarations(spec, path, out);
  }
  return out;
}

const declarations = valueDeclarations(DECLARED);
const enums = declarations.filter((entry) => enumOptions(entry.spec).length > 0);
const lookupFor = (values) => createSelectionLookup(DECLARED, values);
const path = (name) => declarations.find((entry) => entry.path === name)?.spec ?? null;

// ------------------------------------------- [1] a fresh profile can fill EVERY enum
section(1, 'with nothing stored, every enum of the shipped manifest OFFERS its options');

check(enums.length === 4, 'the manifest declares four enums', enums.map((entry) => entry.path).join(','));
const fresh = lookupFor({});
for (const entry of enums) {
  const options = describeEnumOptions(entry.spec, fresh);
  const offered = options.filter((option) => option.eligible === true);
  check(offered.length === options.length, `${entry.path}: all ${options.length} options are offered`, `${offered.length}/${options.length}`);
  check(
    options.every((option) => (option.under === null ? option.pending === false : option.pending === true)),
    `${entry.path}: an offered option is PENDING exactly when it declared a rule nobody answered yet`
  );
}

// ------------------------------------------- [2] the name the payload never declares
section(2, 'a criterion on an undeclared name is UNAVAILABLE — never a refusal');

check(path('applicant.visaType') !== null, 'visaType is declared');
check(
  declarations.every((entry) => entry.name !== 'country'),
  'and `country` is NOT a declared variable of this payload — the panel cannot answer it'
);
check(
  enumOptions(path('applicant.visaType')).every((option) => same(option.under, { country: 1 })),
  'both visa types are gated on it'
);
check(underVerdict({ country: 1 }, fresh) === 'unknown', 'so their verdict is UNKNOWN, not a mismatch');
check(
  describeEnumOptions(path('applicant.visaType'), fresh).every((option) => option.eligible === true && option.pending === true),
  'and they are offered, pending an answer only this payload could give'
);

// ------------------------------------------- [3] answered criteria narrow the list
section(3, 'a real selection narrows the list to what it does not contradict');

const agadirSchengen = lookupFor({
  applicant: {
    location: { value: 2, type: 'hub' },
    visaType: { value: 2, code: 'SCHE' }
  }
});

const subTypes = describeEnumOptions(path('applicant.visaSubType'), agadirSchengen);
const offeredSubTypes = subTypes.filter((option) => option.eligible === true);
check(offeredSubTypes.length === 1, 'Agadir + Schengen leaves exactly ONE sub-type', offeredSubTypes.map((option) => option.label).join(','));
check(offeredSubTypes[0].label === 'Schengen Visa', 'and it is the declared Schengen one', offeredSubTypes[0].label);
check(offeredSubTypes[0].pending === false, 'a match is not pending');
check(
  subTypes.filter((option) => option.eligible === false).every((option) => option.pending === false),
  'every withheld option is withheld by a CONTRADICTION'
);
check(
  describeEnumOptions(path('applicant.visaCategory'), agadirSchengen)[0].eligible === true &&
    describeEnumOptions(path('applicant.visaCategory'), agadirSchengen)[0].pending === false,
  'visaCategory matches the [1, 2] list'
);
check(
  describeEnumOptions(path('applicant.location'), agadirSchengen).every((option) => option.eligible === true && option.pending === false),
  'location has no `under`, so every option is always a match'
);

// ------------------------------------------- [4] the one legitimate dead end
section(4, 'only a genuine contradiction leaves nothing to choose');

const nadorNational = lookupFor({
  applicant: {
    location: { value: 3, type: 'hub' },
    visaType: { value: 1, code: 'NAT' }
  }
});
const contradicted = describeEnumOptions(path('applicant.visaSubType'), nadorNational);
check(
  contradicted.every((option) => option.eligible === false && option.pending === false),
  'Nador + National contradicts every sub-type the manifest declares — the notice is TRUE here'
);
check(
  describeEnumOptions(path('applicant.visaCategory'), nadorNational)[0].eligible === true,
  'while a variable whose own rule still matches stays usable'
);


// ------------------------------------------- [5] the shipped manifest through the real server stack
section(5, 'a profile fills the payload’s enums, and every value survives store → restore → delivery');

const scratch = mkdtempSync(join(tmpdir(), 'ify-enum-manifest-'));
process.env.LOCAL_DATA_DIR = scratch;

const DB_FILE = join(scratch, 'enum-manifest.db');
const db = await import('../../src/sqlite/index.js');
db.open(DB_FILE);

const store = await import('../../src/profiles/store.js');
const { createProfilesController } = await import('../../src/profiles/controller.js');
const { createDataController } = await import('../../src/data/index.js');

const quiet = { info() {}, warn() {}, problem() {}, error() {} };
const payloads = {
  active: () => ({ ok: true, id: MANIFEST.id, version: MANIFEST.version, keyId: 'KEY-5.3.0', record: { manifest: MANIFEST } })
};
const auth = { status: () => ({ state: 'signed_in', profileId: 'PROF-ACCOUNT' }) };
const OWNER = { id: 'SESSION-5A5A-5B5B-5C5C-5D5D', executionId: 'EXEC-5A5A-5B5B-5C5C', profileId: 'PROF-ACCOUNT', url: 'https://example.test/app' };
const sessions = { ownerFor: () => OWNER, localSessionFor: () => ({ id: OWNER.id }) };
const CONTEXT = { tabId: 1, frameId: 0, executionId: OWNER.executionId, url: OWNER.url };

let controllers = new Map();
const dataForProfile = (profileId) => {
  const key = String(profileId ?? '');
  if (!controllers.has(key)) {
    controllers.set(key, createDataController({ payloads, storage: store.dataStore(key), auth, sessions, log: quiet }));
  }
  return controllers.get(key);
};
let profiles = createProfilesController({ dataForProfile });

const profile = store.create({
  label: 'SHIPPED',
  gmail: 'shipped@gmail.com',
}).profile;
check(Boolean(profile), 'a profile is created for the shipped payload');

const declared = (name) => (profiles.variables(profile.id).variables ?? []).find((entry) => entry.path === name) ?? null;
const write = (name, value) => profiles.setVariable(profile.id, { path: name, value });

const chosen = [
  ['account.email', 'shipped@gmail.com'],
  ['account.password', 'a-password'],
  ['watcher.minute', 5],
  ['watcher.second', 30],
  ['applicant.location', { value: 2, type: 'hub' }],
  ['applicant.visaType', { value: 2, code: 'SCHE' }],
  ['applicant.visaSubType', { value: 2, code: 'SCH' }],
  ['applicant.visaCategory', 'First time']
];

for (const [name, value] of chosen) {
  const written = await write(name, value);
  check(written.ok === true, `${name} accepts its declared option value`, JSON.stringify(written).slice(0, 160));
  check(same(declared(name)?.value, value), `${name} reads back as the SAME value`);
}

const offered = (name) => (declared(name)?.options ?? []).filter((option) => option.eligible === true);
check(offered('applicant.visaSubType').length === 1, 'the sub-type list narrows to the selected combination');
check(offered('applicant.visaType').length === 2, 'the visa types stay offered (their rule is still unanswered)');
check(offered('applicant.visaCategory')[0]?.value === 'First time', 'the primitive category is offered by its value');

const snapshot = dataForProfile(profile.id).snapshot();
check(snapshot.ok === true && snapshot.validation.ok === true, 'the stored values satisfy the shipped manifest', JSON.stringify(snapshot.validation?.errors));
check(same(snapshot.values?.applicant?.visaSubType, { value: 2, code: 'SCH' }), 'and the stored object is complete');
check(JSON.stringify(snapshot.values ?? {}).includes('under') === false, 'no stored VALUE carries matching metadata');

const delivered = await dataForProfile(profile.id).get({ path: 'schema.variables.applicant.visaSubType', context: CONTEXT });
check(same(delivered.value, { value: 2, code: 'SCH' }), 'the payload lane delivers the complete object', JSON.stringify(delivered.value));

// A restart: a fresh controller set over the same database.
db.close();
db.open(DB_FILE);
controllers = new Map();
profiles = createProfilesController({ dataForProfile });

check(same(declared('applicant.location')?.value, { value: 2, type: 'hub' }), 'after a restart the location is restored whole');
check(same(declared('applicant.visaType')?.value, { value: 2, code: 'SCHE' }), 'the visa type too');
check(declared('applicant.visaCategory')?.value === 'First time', 'and so is the primitive value');
check(offered('applicant.visaSubType').length === 1, 'eligibility is recomputed from the restored values');


// ------------------------------------------- [6] the SAME payload with `{ id }` selections (field keys)
section(6, 'a free-form value works when each rule names the FIELD it reads');

/** The shipped manifest with `{ value: X, … }` option values rewritten to `{ id: X, … }`. */
const freeValue = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.prototype.hasOwnProperty.call(value, 'value')) return value;
  const { value: inner, ...rest } = value;
  return { id: inner, ...rest };
};
/** Every `under` KEY gains the field it reads: `location` → `location.id`. */
const fieldKeyed = (under) =>
  Object.fromEntries(Object.entries(under).map(([name, criterion]) => [`${name}.id`, criterion]));

const FREE_MANIFEST = JSON.parse(JSON.stringify(MANIFEST));
// Every enum of `applicant`: its option VALUES become `{ id, … }` where they were objects, and every rule
// in `under` names the field it reads (`location.id`, `visaType.id`).
for (const name of ['location', 'visaType', 'visaSubType', 'visaCategory']) {
  const spec = FREE_MANIFEST.schema.variables.applicant[name];
  spec.enum = spec.enum.map((option) => ({
    ...option,
    value: freeValue(option.value),
    ...(option.under ? { under: fieldKeyed(option.under) } : {})
  }));
}

const freeDeclared = FREE_MANIFEST.schema.variables;
const freeSelections = { applicant: { location: { id: 2, type: 'hub' }, visaType: { id: 2, code: 'SCHE' } } };

// The SAME free-form values with the OLD, field-less keys answer nothing — the documented consequence.
const legacyKeys = JSON.parse(JSON.stringify(FREE_MANIFEST));
for (const option of legacyKeys.schema.variables.applicant.visaSubType.enum) {
  option.under = Object.fromEntries(Object.entries(option.under).map(([name, criterion]) => [name.split('.')[0], criterion]));
}
check(
  describeEnumOptions(legacyKeys.schema.variables.applicant.visaSubType, createSelectionLookup(legacyKeys.schema.variables, freeSelections))
    .every((option) => option.eligible === false),
  'a plain `location: 2` reads the old inner `value` and finds nothing in `{ id }` — no match, no invented field'
);

const freeLookup = createSelectionLookup(freeDeclared, freeSelections);
check(freeLookup.declares('location') === true && freeLookup.declares('location.id') === false, 'the manifest declares `location`, not `location.id`');
const freeSubTypes = describeEnumOptions(freeDeclared.applicant.visaSubType, freeLookup);
check(
  freeSubTypes.filter((option) => option.eligible).map((option) => option.label).join(',') === 'Schengen Visa',
  'with `location.id` / `visaType.id` the shipped rules narrow exactly as they did with `value`',
  freeSubTypes.map((option) => `${option.label}:${option.eligible}`).join('|')
);
check(
  describeEnumOptions(freeDeclared.applicant.visaCategory, freeLookup)[0].eligible === true,
  'and a list rule on the `id` of another variable still matches'
);

// END TO END: the same server paths, with the free-form selection.
const freePayloads = {
  active: () => ({ ok: true, id: FREE_MANIFEST.id, version: FREE_MANIFEST.version, keyId: 'KEY-FREE', record: { manifest: FREE_MANIFEST } })
};
const freeControllers = new Map();
const freeDataForProfile = (profileId) => {
  const key = String(profileId ?? '');
  if (!freeControllers.has(key)) {
    freeControllers.set(key, createDataController({ payloads: freePayloads, storage: store.dataStore(key), auth, sessions, log: quiet }));
  }
  return freeControllers.get(key);
};
const freeProfiles = createProfilesController({ dataForProfile: freeDataForProfile });
const freeProfile = store.create({
  label: 'FREE-VALUE',
  gmail: 'free@gmail.com',
}).profile;

const freeWrite = (name, value) => freeProfiles.setVariable(freeProfile.id, { path: name, value });
const freeDeck = (name) => (freeProfiles.variables(freeProfile.id).variables ?? []).find((entry) => entry.path === name) ?? null;

const freeChosen = [
  ['account.email', 'free@gmail.com'],
  ['account.password', 'a-password'],
  ['watcher.minute', 5],
  ['watcher.second', 30],
  ['applicant.location', { id: 2, type: 'hub' }],
  ['applicant.visaType', { id: 2, code: 'SCHE' }],
  ['applicant.visaSubType', { id: 2, code: 'SCH' }],
  ['applicant.visaCategory', 'First time']
];
for (const [name, value] of freeChosen) {
  const written = await freeWrite(name, value);
  check(written.ok === true, `${name} accepts a FREE-FORM option value`, JSON.stringify(written).slice(0, 160));
  check(same(freeDeck(name)?.value, value), `${name} round-trips the value byte for byte`);
}

check(
  (freeDeck('applicant.visaSubType')?.options ?? []).filter((option) => option.eligible).length === 1,
  'eligibility narrows through the DECLARED field'
);
const freeSnapshot = freeDataForProfile(freeProfile.id).snapshot();
check(freeSnapshot.ok === true && freeSnapshot.validation.ok === true, 'the free-form values satisfy the declaration', JSON.stringify(freeSnapshot.validation?.errors));
check(same(freeSnapshot.values?.applicant?.location, { id: 2, type: 'hub' }), 'the stored object is the declared shape, untouched');
const freeDelivered = await freeDataForProfile(freeProfile.id).get({ path: 'schema.variables.applicant.location', context: CONTEXT });
check(same(freeDelivered.value, { id: 2, type: 'hub' }), 'and it is delivered to the payload exactly', JSON.stringify(freeDelivered.value));


db.close();
rmSync(scratch, { recursive: true, force: true });

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

