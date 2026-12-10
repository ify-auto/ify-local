/**
 * Unit test: A VALUE'S SHAPE IS THE MANIFEST'S BUSINESS — string, object and array declarations all store,
 * deliver and restore exactly what the manifest declared.
 *
 * THE RULE THIS PINS, in the words of the brief: the value is FREE-FORM. Only its TOP-LEVEL type has to
 * match the declared `type`, nothing inside an object or an array is inspected, and an option's own `value`
 * is storable whatever the declared `type` says — because the manifest wrote it, and refusing the manifest's
 * own value would be arbitrating a payload's schema instead of serving it.
 *
 * The same variable is therefore declared four ways here: as a `string`, as an `object`, as an `array`, and
 * as a `string` whose only option is an OBJECT (a declaration that contradicts itself). Each must round-trip
 * through the panel's write path, the database, the panel's read path and the payload lane without a byte
 * changed — and a value of the WRONG top-level type must still be refused, so "free-form" never means
 * "unchecked".
 *
 * Run with: node test/unit/variable-shapes.test.js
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
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
};
const section = (n, title) => console.log(`\n[${n}] ${title}`);
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

const scratch = mkdtempSync(join(tmpdir(), 'ify-shapes-'));
process.env.LOCAL_DATA_DIR = scratch;

const db = await import('../../src/sqlite/index.js');
db.open(join(scratch, 'shapes.db'));

const store = await import('../../src/profiles/store.js');
const { createProfilesController, flattenDeclarations } = await import('../../src/profiles/controller.js');
const { createDataController, validateValues } = await import('../../src/data/index.js');
const { normalizeValue } = await import('../../public/js/core/variables-schema.js');
const { offersChoices } = await import('../../public/js/core/enums.js');

const quiet = { info() {}, warn() {}, error() {}, problem() {} };

/** The three option shapes of ONE variable, plus the free-form and legacy declarations beside them. */
const FIRST_TIME = { label: 'First time', under: { 'visa.type.id': [1, 2] } };
const MANIFEST = {
  id: 'blsify',
  version: '1.0.0',
  engine: '1.0.0',
  schema: {
    variables: {
      visa: {
        type: {
          type: 'object',
          required: true,
          enum: [
            { label: 'Schengen', value: { id: 2, code: 'SCHE' } },
            { label: 'Saudi', value: { id: 1, code: 'SAU' } }
          ]
        },
        categoryString: { type: 'string', required: true, enum: [{ ...FIRST_TIME, value: 'First time' }] },
        categoryObject: { type: 'object', required: true, enum: [{ ...FIRST_TIME, value: { id: 1, type: 'First time' } }] },
        categoryArray: { type: 'array', required: true, enum: [{ ...FIRST_TIME, value: [1, 'First time'] }] },
        contradiction: { type: 'string', enum: [{ label: 'First time', value: { id: 1, type: 'First time' } }] },
        items: { type: 'array', enum: ['PLAIN', 'OTHER'] },
        freeObject: { type: 'object' },
        freeArray: { type: 'array' },
        freeString: { type: 'string' }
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
  id: 'SESSION-SHAPES-AAAA',
  executionId: 'EXEC-SHAPES-AAAA',
  profileId: 'PROF-ACCOUNT',
  url: 'https://example.test/app'
};
const sessions = { ownerFor: () => OWNER, localSessionFor: () => ({ id: OWNER.id }) };
const CONTEXT = { tabId: 1, frameId: 0, executionId: OWNER.executionId, url: OWNER.url };

const dataForProfile = (profileId) =>
  createDataController({ payloads, storage: store.dataStore(String(profileId)), auth, sessions, log: quiet });
const profiles = createProfilesController({ dataForProfile });

const profile = store.create({
  label: 'SHAPES',
  gmail: 'shapes@gmail.com',
}).profile;
check(Boolean(profile), 'a local profile exists to hold the values');

const declared = (path) => (profiles.variables(profile.id).variables ?? []).find((entry) => entry.path === path) ?? null;
const write = (path, value) => profiles.setVariable(profile.id, { path, value });
const deliverOnPayloadLane = (path) =>
  dataForProfile(profile.id).get({ path: `schema.variables.${path}`, context: CONTEXT });

// ------------------------------------------------------- [1] every shape is DECLARED as the manifest says
section(1, 'the declaration reaches the panel exactly as the manifest wrote it');

for (const shape of ['string', 'object', 'array']) {
  const name = `category${shape[0].toUpperCase()}${shape.slice(1)}`;
  const entry = declared(`visa.${name}`);
  check(entry?.type === shape, `${name}: the declared type is the manifest’s own`, entry?.type);
  check(same(entry?.options?.[0]?.under, { 'visa.type.id': [1, 2] }), `${name}: its under arrives as metadata`);
  check(
    (entry?.options ?? []).length === 1 && entry.options[0].eligible === true,
    `${name}: an unanswered criterion OFFERS the option (pending, never withheld)`
  );
}

check(declared('visa.type').options.length === 2, 'the object-valued visa type keeps both of its options');
check(same(declared('visa.freeObject').options, null), 'a declaration with no enum delivers NO options — not an empty list');
check(offersChoices(declared('visa.categoryObject').options, 'object') === true, 'an object enum is a choice list');
check(offersChoices(declared('visa.categoryArray').options, 'array') === true, 'so is an ARRAY of declared option VALUES');
check(offersChoices(declared('visa.items').options, 'array') === false, 'a bare list of ITEMS is not a choice list');
check(offersChoices(declared('visa.freeArray').options, 'array') === false, 'and neither is no list at all');
check(offersChoices(MANIFEST.schema.variables.visa.categoryArray.enum, 'array') === true, 'a RAW option entry is a choice too');
check(offersChoices(MANIFEST.schema.variables.visa.items.enum, 'array') === false, 'while a raw bare entry is an ITEM');

// ------------------------------------------------------- [2] each shape STORES and DELIVERS itself
section(2, 'the panel writes each shape, and the same bytes come back on both lanes');

const shapes = [
  ['visa.categoryString', 'First time'],
  ['visa.categoryObject', { id: 1, type: 'First time' }],
  ['visa.categoryArray', [1, 'First time']],
  ['visa.contradiction', { id: 1, type: 'First time' }],
  ['visa.freeObject', { a: 1, b: [1, { c: 'd' }], e: null, f: 'x' }],
  ['visa.freeArray', [1, { x: [2] }, 'y', true, null]],
  ['visa.freeString', 'plain text, unchanged']
];

check((await write('visa.type', { id: 2, code: 'SCHE' })).ok === true, 'the object-valued selector is written first');

for (const [path, value] of shapes) {
  const entry = declared(path);
  // The PANEL's own answer: the option's whole value goes through `normalizeValue`, exactly as the dialog does.
  const page = normalizeValue(entry, value);
  check(page.error === undefined && same(page.value, value), `${path}: the panel accepts the value as itself`, JSON.stringify(page));

  const written = await write(path, page.value);
  check(written.ok === true, `${path}: it is stored`, JSON.stringify(written).slice(0, 160));
  check(same(declared(path)?.value, value), `${path}: the panel reads back the same value`, JSON.stringify(declared(path)?.value));

  const delivered = await deliverOnPayloadLane(path);
  check(delivered.ok === true, `${path}: the payload lane delivers it`, JSON.stringify(delivered).slice(0, 160));
  check(same(delivered.value, value), `${path}: unchanged, byte for byte`, JSON.stringify(delivered.value));

  const stored = store.dataStore(profile.id).get('data', null);
  check(
    same(path.split('.').reduce((node, name) => node?.[name], stored.schema.variables), value),
    `${path}: the database holds the value and nothing else`,
    JSON.stringify(path.split('.').reduce((node, name) => node?.[name], stored.schema.variables))
  );
}

// ------------------------------------------------------- [3] the manifest's own option survives its `type`
section(3, 'an option value is storable whatever the declared type says — the manifest wrote it');

const contradiction = validateValues(
  { contradiction: MANIFEST.schema.variables.visa.contradiction },
  { contradiction: { id: 1, type: 'First time' } }
);
check(contradiction.ok === true, 'a string declaration accepts its own OBJECT option', JSON.stringify(contradiction));
check(
  (await deliverOnPayloadLane('visa.contradiction')).ok === true,
  'and that value is delivered as the object, not as a string'
);

// ------------------------------------------------------- [4] only the TOP-LEVEL type is enforced
section(4, 'a value nobody declared is refused by its top-level type — and by nothing else');

// The DATA LAYER is where the rule lives, so it is asked directly: wrong top-level type ⇒ `data_invalid`.
const data = dataForProfile(profile.id);
check(
  (await data.set({ path: 'schema.variables.visa.freeObject', value: [1, 2] })).error === 'data_invalid',
  'an array for an object declaration is refused'
);
check(
  (await data.set({ path: 'schema.variables.visa.freeArray', value: { a: 1 } })).error === 'data_invalid',
  'an object for an array declaration is refused'
);
check(
  (await data.set({ path: 'schema.variables.visa.freeString', value: 42 })).error === 'data_invalid',
  'a number for a string declaration is refused'
);

// The PANEL refuses the same question earlier, in its own words — the fast answer, not a second contract.
check((await write('visa.freeObject', [1, 2])).ok === false, 'the panel refuses the shape before it travels');
check((await write('visa.freeArray', { a: 1 })).ok === false, 'and refuses an object for a list');
check((await write('visa.freeString', 'PLAIN')).ok === true, 'a string for a string declaration is accepted');

const freeForm = await write('visa.freeObject', { anything: { nested: [true, null, 'x'] } });
check(freeForm.ok === true, 'an object’s CONTENTS are never inspected', JSON.stringify(freeForm).slice(0, 160));
check(
  same((await deliverOnPayloadLane('visa.freeObject')).value, { anything: { nested: [true, null, 'x'] } }),
  'and free-form contents are delivered exactly'
);

check(
  (await data.set({ path: 'schema.variables.visa.categoryObject', value: { id: 9, type: 'unknown' } })).error ===
    'data_invalid',
  'a value that is not one of a CHOICE list is still refused — the list is the manifest’s own'
);
check(
  (await write('visa.categoryObject', { id: 9, type: 'unknown' })).error === 'value_not_allowed',
  'and the panel says which list it means'
);

// ------------------------------------------------------- [5] a session override carries the same shapes
section(5, 'a per-session override stores and returns the same structured value');

const override = await dataForProfile(profile.id).setSession({
  sessionId: OWNER.id,
  path: 'schema.variables.visa.freeArray',
  value: [{ shape: 'session' }, 7]
});
check(override.ok === true, 'the session override is written', JSON.stringify(override).slice(0, 160));
const listed = dataForProfile(profile.id).sessionValues(OWNER.id);
check(
  listed.ok === true &&
    same(listed.values.find((entry) => entry.path === 'schema.variables.visa.freeArray')?.value, [{ shape: 'session' }, 7]),
  'and read back as the same array',
  JSON.stringify(listed.values)
);

// ------------------------------------------------------- [6] the declaration tree is not a value
section(6, 'the declaration tree itself is never mistaken for a value');

const group = flattenDeclarations(MANIFEST.schema.variables, null);
check(group.length === 9, 'every value declaration is flattened and no container is', String(group.length));
check(
  (await dataForProfile(profile.id).set({ path: 'schema.variables.visa', value: {} })).ok === false,
  'writing the GROUP is refused'
);

db.close();
rmSync(scratch, { recursive: true, force: true });

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

