/**
 * Unit test: THE ENUM CONTRACT — `public/js/core/enums.js`, the one implementation the local server and
 * its pages both read.
 *
 * WHAT IS CHECKED, and why each one matters:
 *
 *   1. An option is `{ label, value }`: the label is display text, the value is the data — a primitive or
 *      a whole object, preserved exactly and never reduced to an inner field.
 *   2. `under` is matching metadata: a scalar criterion, a list of allowed values, and several keys that
 *      must ALL hold. It is never part of the selected value.
 *   3. Eligibility is decided from the current selections, through the names the manifest declared — no
 *      variable name is written in the module, so a payload that renames or adds variables still works.
 *   4. An answer from a form resolves to the option's VALUE (never its label), and a legacy text-only
 *      form still resolves a primitive option without any coercion of objects.
 *
 * Run with: node test/unit/enums.test.js
 */

import { readFileSync } from 'node:fs';

import {
  createSelectionLookup,
  describeEnumOptions,
  displayLabel,
  enumAllows,
  enumChoices,
  enumOptionFor,
  enumOptions,
  fieldValues,
  formOptions,
  matchEnumValue,
  matchesCriterion,
  matchesUnder,
  parseCriterionKey,
  selectionValue,
  underVerdict,
  valueLabel
} from '../../public/js/core/enums.js';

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

// ------------------------------------------------------------------ the declarations under test
// A manifest fragment of the SHAPE the brief documents — object-valued options, primitive options, and
// `under` criteria on other variable names. The module must never know these names; this file does.
const DECLARED = {
  applicant: {
    location: {
      type: 'object',
      required: true,
      enum: [
        { label: 'Agadir', value: { value: 2, type: 'hub' } },
        { label: 'Casablanca-Embassy', value: { value: 7, type: 'hub' } },
        { label: 'Rabat', value: { value: 1, type: 'hub' } }
      ]
    },
    visaType: {
      type: 'object',
      required: true,
      enum: [
        { label: 'National Visa', value: { value: 1, code: 'NAT' } },
        { label: 'Schengen Visa', value: { value: 2, code: 'SCHE' } }
      ]
    },
    visaCategory: {
      type: 'string',
      readOnly: true,
      enum: [{ label: 'First time', value: 'First time', under: { visaType: [1, 2] } }]
    },
    visaSubType: {
      type: 'object',
      enum: [
        { label: 'Schengen Visa', value: { value: 2, code: 'SCH' }, under: { location: 2, visaType: 2 } },
        { label: 'National Visa', value: { value: 15, code: 'NAT' }, under: { location: 7, visaType: 1 } },
        { label: 'Student Visa', value: { value: 3, code: 'STUV' }, under: { location: 7, visaType: 1 } }
      ]
    }
  },
  account: { email: { type: 'string', required: true } }
};

// --------------------------------------------------- [1] label is display, value is the data
section(1, 'an option is a label and a value — the value is the selected DATA');

const location = enumOptions(DECLARED.applicant.location);
check(location.length === 3, 'every declared option is an option', String(location.length));
check(location[0].label === 'Agadir', 'the label is the display text the manifest wrote', location[0].label);
check(
  JSON.stringify(location[0].value) === '{"value":2,"type":"hub"}',
  'the value is the WHOLE object, not its inner field',
  JSON.stringify(location[0].value)
);
check(
  location[0].value.value === 2 && location[0].value.type === 'hub',
  'and every field of it survives',
  JSON.stringify(location[0].value)
);
check(enumAllows(DECLARED.applicant.location, { value: 2, type: 'hub' }), 'a complete object value is one of the options');
check(
  enumAllows(DECLARED.applicant.location, { type: 'hub', value: 2 }),
  'and the comparison is structural, not textual (key order does not matter)'
);
check(!enumAllows(DECLARED.applicant.location, 2), 'the inner field alone is NOT the value');
check(!enumAllows(DECLARED.applicant.location, { value: 2 }), 'a partial object is not the value');
check(!enumAllows(DECLARED.applicant.location, { value: '2', type: 'hub' }), 'and nothing is coerced');
check(
  enumOptionFor(DECLARED.applicant.location, { value: 1, type: 'hub' })?.label === 'Rabat',
  'the option for a value is found by that value'
);

const visaType = enumOptions(DECLARED.applicant.visaType);
check(visaType[1].value.code === 'SCHE', 'a different object value keeps its own shape', JSON.stringify(visaType[1].value));

const category = enumOptions(DECLARED.applicant.visaCategory);
check(category.length === 1 && category[0].value === 'First time', 'a PRIMITIVE value stays a primitive');
check(enumAllows(DECLARED.applicant.visaCategory, 'First time'), 'and is matched exactly');
check(!enumAllows(DECLARED.applicant.visaCategory, 'first time'), 'never case-folded');
check(!enumAllows(DECLARED.applicant.visaCategory, { value: 'First time' }), 'never wrapped in an object');

// ------------------------------------------------------------- [2] labels, legacy and absence
section(2, 'labels are read, never invented, and a bare entry keeps its meaning');

check(enumOptions({ type: 'number', enum: [{ label: '', value: 3 }] })[0].label === '3', 'an empty label falls back to the value text');
check(enumOptions({ enum: [true] })[0].label === 'true', 'a boolean reads back as text');
check(valueLabel({ value: 2 }) === '', 'an object has no own text');
check(displayLabel({ value: 2 }) === '{"value":2}', 'but it can be DISPLAYED as JSON');
check(displayLabel('text') === 'text', 'a string is displayed as itself');

const legacy = enumOptions({ type: 'string', enum: ['TETOUAN', 'TANGIER'] });
check(legacy.length === 2 && legacy[0].label === 'TETOUAN' && legacy[0].value === 'TETOUAN', 'a bare entry is its own label and value');
check(legacy.every((option) => option.bare === true), 'and is marked as the legacy shape');
check(enumAllows({ enum: ['TETOUAN'] }, 'TETOUAN'), 'a legacy list still accepts its values');
check(enumOptions({ type: 'string' }).length === 0, 'a declaration with no enum has no options');
check(describeEnumOptions({ type: 'string' }) === null, 'and describes NO options rather than an empty list');

const delivered = formOptions([
  { label: 'Agadir', value: { value: 2, type: 'hub' }, under: null, eligible: true },
  { label: 'Nador', value: { value: 3, type: 'hub' }, under: { location: 1 }, eligible: false }
]);
check(delivered.length === 2 && delivered[1].eligible === false, 'a delivered option keeps the eligibility it arrived with');
check(delivered[1].under.location === 1, 'and its `under`, as metadata');
check(formOptions({ enum: ['a'] })[0].eligible === true, 'a raw manifest option is eligible until `under` says otherwise');


const lookupFor = (values) => createSelectionLookup(DECLARED, values);

// ------------------------------------------------------- [3] under: scalar, list, every key
section(3, '`under` is matching metadata: one value, a list, and every key must hold');

const chosen = lookupFor({ applicant: { location: { value: 2, type: 'hub' }, visaType: { value: 2, code: 'SCHE' } } });
check(matchesCriterion({ value: 2, type: 'hub' }, 2) === true, 'an object-valued selection matches on its inner value');
check(selectionValue({ value: 2, type: 'hub' }) === 2, 'the selection itself is untouched by that read');
check(matchesCriterion('First time', 'First time') === true, 'a primitive selection matches itself');
check(matchesCriterion(2, '2') === false, 'a string criterion never matches a number');
check(matchesCriterion(undefined, 2) === false, 'no selection matches nothing');
check(matchesCriterion(null, 2) === false, 'and neither does null');

check(matchesUnder({ location: 2 }, chosen) === true, 'a scalar criterion holds when the selection matches');
check(matchesUnder({ location: 1 }, chosen) === false, 'and fails when it does not');
check(matchesUnder({ visaType: [1, 2] }, chosen) === true, 'a LIST criterion holds when any allowed value matches');
check(matchesUnder({ visaType: [3, 4] }, chosen) === false, 'and fails when none does');
check(matchesUnder({ location: 2, visaType: 2 }, chosen) === true, 'several keys hold when ALL of them do');
check(matchesUnder({ location: 2, visaType: 1 }, chosen) === false, 'and fail when ONE of them does not');
check(matchesUnder({ country: 1 }, chosen) === false, 'a name the manifest does not declare has no selection');
check(matchesUnder({}, chosen) === true, 'an empty `under` is no restriction');
check(matchesUnder(null, chosen) === true, 'and neither is an absent one');
check(matchesUnder({ visaType: [1, 2] }, lookupFor({ applicant: { visaType: 1 } })) === true, 'a primitive selection satisfies a list criterion');
check(matchesUnder({ 'applicant.location': 2 }, chosen) === true, 'a criterion may name the full dotted path');

// THE VERDICT the RENDER path uses: a rule that cannot be answered yet must never hide an option.
check(underVerdict({ location: 2 }, chosen) === 'match', 'a satisfied rule is a MATCH');
check(underVerdict({ location: 1 }, chosen) === 'mismatch', 'a contradicted rule is a MISMATCH');
check(underVerdict({ country: 1 }, chosen) === 'unknown', 'a rule naming an undeclared variable is UNKNOWN, not a mismatch');
check(underVerdict({ location: 2, country: 1 }, chosen) === 'unknown', 'one unanswered key makes the verdict unknown');
check(underVerdict({ location: 1, country: 1 }, chosen) === 'mismatch', 'but a contradiction wins over an unanswered key');
check(underVerdict({ visaType: [1, 2] }, lookupFor({ applicant: { visaType: { value: 3 } } })) === 'mismatch', 'a list rule that excludes the selection is a mismatch');
check(underVerdict({}, chosen) === 'match', 'an empty rule matches');
check(underVerdict(null, chosen) === 'match', 'and so does an absent one');

// ------------------------------------------------- [4] eligibility: what a form may offer
section(4, 'eligibility is decided from the current selections — a contradiction, never an absence');

const nothingChosen = lookupFor({});
const freshSubTypes = describeEnumOptions(DECLARED.applicant.visaSubType, nothingChosen);
check(
  freshSubTypes.every((option) => option.eligible === true),
  'with nothing selected, options whose `under` cannot be answered are still OFFERED'
);
check(
  freshSubTypes.every((option) => option.pending === true),
  'and are marked PENDING — the rule is unanswered, not satisfied'
);
check(
  describeEnumOptions(DECLARED.applicant.location, nothingChosen).every((option) => option.eligible === true),
  'while an option that declares no `under` is always eligible'
);
check(
  describeEnumOptions(DECLARED.applicant.location, nothingChosen).every((option) => option.pending === false),
  'and never pending — it declared nothing to await'
);

const forAgadirSchengen = describeEnumOptions(DECLARED.applicant.visaSubType, chosen);
check(
  forAgadirSchengen.map((option) => `${option.label}:${option.eligible}`).join('|') ===
    'Schengen Visa:true|National Visa:false|Student Visa:false',
  'with location 2 and visaType 2, the CONTRADICTED options are the only ones withheld',
  forAgadirSchengen.map((option) => `${option.label}:${option.eligible}`).join('|')
);
check(
  forAgadirSchengen.filter((option) => option.eligible).every((option) => option.pending === false),
  'and the offered one is a MATCH, not a pending rule'
);
check(
  forAgadirSchengen.filter((option) => option.eligible === false).every((option) => option.pending === false),
  'a withheld option is withheld by a contradiction, never by an unanswered rule'
);
check(
  describeEnumOptions(DECLARED.applicant.visaCategory, chosen)[0].eligible === true,
  'a list criterion makes the option eligible for either listed value'
);
check(
  describeEnumOptions(DECLARED.applicant.visaCategory, chosen)[0].pending === false,
  'and it is a match'
);
check(
  describeEnumOptions(DECLARED.applicant.visaCategory, lookupFor({ applicant: { visaType: 2 } }))[0].eligible === true,
  'including a primitive selection'
);
check(
  describeEnumOptions(DECLARED.applicant.visaCategory, lookupFor({ applicant: { visaType: { value: 3, code: 'X' } } }))[0]
    .eligible === false,
  'and not for a value outside the list'
);
check(
  describeEnumOptions(DECLARED.applicant.visaCategory, lookupFor({ applicant: { visaType: { value: 3, code: 'X' } } }))[0]
    .pending === false,
  'because that is a CONTRADICTION, not an unanswered rule'
);

const described = describeEnumOptions(DECLARED.applicant.location, chosen);
check(
  described.every((option) => Object.keys(option.value).join(',') === 'value,type'),
  '`under` is never added to an option VALUE',
  JSON.stringify(described.map((option) => option.value))
);
check(
  described.every((option) => !Object.prototype.hasOwnProperty.call(option.value, 'under')),
  'so a stored value can never carry matching metadata'
);

// ------------------------------------------- [4b] the selected value is FREE-FORM
section(4.5, 'the field a rule reads is named in the `under` KEY, never assumed');

// The same payload with `{ id, type }` selections. The DECLARATION knows nothing about `id`; only the
// rule's key says which field it reads, and a rule written the old way keeps the old meaning.
const ID_DECLARED = {
  applicant: {
    location: {
      type: 'object',
      enum: [
        { label: 'Agadir', value: { id: 2, type: 'hub' } },
        { label: 'Rabat', value: { id: 1, type: 'hub' } }
      ]
    },
    visaType: {
      type: 'object',
      enum: [{ label: 'Schengen Visa', value: { id: 2, code: 'SCHE' } }]
    },
    visaSubType: {
      type: 'object',
      enum: [
        { label: 'Schengen Visa', value: { id: 2, code: 'SCH' }, under: { 'location.id': 2, 'visaType.id': 2 } },
        { label: 'National Visa', value: { id: 15, code: 'NAT' }, under: { 'location.id': 7, 'visaType.id': 1 } },
        { label: 'Any Hub', value: { id: 8, code: 'HUB' }, under: { 'location.*': 'hub' } }
      ]
    },
    visaCategory: {
      type: 'string',
      enum: [{ label: 'First time', value: 'First time', under: { 'visaType.id': [1, 2] } }]
    },
    olderRule: { type: 'string', enum: [{ label: 'Legacy', value: 'legacy', under: { location: 2 } }] }
  }
};

const idLookup = (values) => createSelectionLookup(ID_DECLARED, values);
const idChosen = idLookup({ applicant: { location: { id: 2, type: 'hub' }, visaType: { id: 2, code: 'SCHE' } } });
const keyOf = (key, declares) => JSON.stringify(parseCriterionKey(key, declares));

check(keyOf('location', (name) => name === 'location') === '{"name":"location","fields":[]}', 'a bare key names the variable and NO field — the earlier contract');
check(keyOf('location.id', (name) => name === 'location') === '{"name":"location","fields":["id"]}', 'a key may name ONE field inside the selection');
check(
  keyOf('applicant.location.id', (name) => name === 'applicant.location') === '{"name":"applicant.location","fields":["id"]}',
  'and the variable part may be the full dotted name'
);
check(
  keyOf('location.id', (name) => name === 'location.id') === '{"name":"location.id","fields":[]}',
  'a DECLARED variable always beats a field of the same spelling'
);
check(keyOf('location.*', (name) => name === 'location') === '{"name":"location","fields":["*"]}', '`*` is a field path that reads ANY field');
check(
  keyOf('undeclared.id', () => false) === '{"name":"undeclared.id","fields":[]}',
  'a key naming no declared variable is not split on a guess'
);

check(JSON.stringify(fieldValues({ id: 2, type: 'hub' }, ['id'])) === '[2]', 'a field path reads that field');
check(fieldValues({ id: 2, type: 'hub' }, ['*']).includes(2) && fieldValues({ id: 2, type: 'hub' }, ['*']).includes('hub'), '`*` reads every field');
check(fieldValues({ id: 2 }, ['nope']).length === 0, 'a field the selection does not have is not a value');
check(fieldValues({ nested: { id: 9 } }, ['nested', 'id'])[0] === 9, 'and a path may go deeper');

check(selectionValue({ value: 2, type: 'hub' }) === 2, 'the earlier contract still reads the inner `value`');
check(selectionValue({ id: 2, type: 'hub' }) !== 2, 'and reads nothing from a selection that has no such field');

check(matchesCriterion({ id: 2, type: 'hub' }, 2, ['id']) === true, 'so `"location.id": 2` holds');
check(matchesCriterion({ id: 2, type: 'hub' }, 2) === false, 'while `"location": 2` returns NOTHING — the old contract');
check(matchesCriterion({ id: 2, type: 'hub' }, 'hub', ['*']) === true, '`"location.*": "hub"` holds on any field');
check(matchesCriterion({ id: 2, type: 'hub' }, 2, ['nope']) === false, 'a field that is absent matches nothing');

const idSubTypes = describeEnumOptions(ID_DECLARED.applicant.visaSubType, idChosen);
check(
  idSubTypes.filter((option) => option.eligible).map((option) => option.label).join(',') === 'Schengen Visa,Any Hub',
  'a free-form value narrows exactly as the keys say',
  idSubTypes.map((option) => `${option.label}:${option.eligible}`).join('|')
);
check(
  describeEnumOptions(ID_DECLARED.applicant.olderRule, idChosen)[0].eligible === false,
  'and a rule written the OLD way finds nothing in `{ id }` — exactly as documented'
);
check(
  describeEnumOptions(ID_DECLARED.applicant.visaSubType, idLookup({})).every((option) => option.eligible === true),
  'an unanswered rule still offers, never withholds'
);
check(describeEnumOptions(ID_DECLARED.applicant.visaCategory, idChosen)[0].eligible === true, 'a list criterion on a field works too');
check(enumAllows(ID_DECLARED.applicant.location, { id: 2, type: 'hub' }), 'membership is the WHOLE object, whatever fields it chose');

// A SELECTION THAT DOES NOT CARRY THE FIELD the key names states NOTHING about it: UNANSWERED, never
// contradicted. This is what a profile stored under an EARLIER payload looks like — `{ value: 6 }` read by
// a rule that now asks for `location.id` — and it used to exclude every option and dead-end the form.
const legacyHeld = idLookup({ applicant: { location: { value: 6, type: 'hub' }, visaType: { value: 2, code: 'SCHE' } } });
check(
  underVerdict({ 'location.id': 6 }, legacyHeld) === 'unknown',
  'a selection with no `id` leaves `"location.id"` UNANSWERED, not contradicted'
);
check(underVerdict({ 'location.id': 6 }, idChosen) === 'mismatch', 'while a real `id` that differs is still a CONTRADICTION');
check(
  underVerdict({ 'location.id': 2 }, idLookup({ applicant: { location: 2 } })) === 'unknown',
  'a primitive selection has no fields either — nothing is contradicted'
);
check(
  describeEnumOptions(ID_DECLARED.applicant.visaSubType, legacyHeld).every((option) => option.eligible === true),
  'so its options are still OFFERED instead of a dead end'
);
check(
  describeEnumOptions(ID_DECLARED.applicant.visaSubType, legacyHeld)
    .filter((option) => option.under && ('location.id' in option.under || 'visaType.id' in option.under))
    .every((option) => option.pending === true),
  'the ones gated on a renamed field are PENDING — unanswered, not satisfied'
);
const renamedOnly = describeEnumOptions(
  ID_DECLARED.applicant.visaSubType,
  idLookup({ applicant: { location: { value: 7 }, visaType: { value: 1 } } })
);
check(
  renamedOnly.filter((option) => option.under && ('location.id' in option.under || 'visaType.id' in option.under)).every((option) => option.eligible === true),
  'a payload that only renamed its fields keeps every option it gates on them reachable'
);
check(
  renamedOnly.find((option) => option.label === 'Any Hub')?.eligible === false,
  'while a rule the selection DOES answer (`location.*`) still withholds'
);


// ------------------------------------------- [5] what a form's answer means
section(5, 'an answer resolves to the option VALUE — never to its label');

check(
  JSON.stringify(matchEnumValue(location, { value: 2, type: 'hub' })) === '{"value":2,"type":"hub"}',
  'the submitted object is the option value'
);
check(matchEnumValue(location, 2) === undefined, 'the inner field alone is not an answer');
check(matchEnumValue(location, 'Agadir') === undefined, 'a LABEL is not a value');
check(matchEnumValue(location, '{"value":2,"type":"hub"}') === undefined, 'and a JSON string is not parsed into one');
check(matchEnumValue([{ label: 'Two', value: 2 }], '2') === 2, 'a legacy text form still resolves a primitive option');
check(matchEnumValue([{ label: 'On', value: true }], 'true') === true, 'as it does for a boolean');
check(matchEnumValue([{ label: 'On', value: 'on' }], 'on') === 'on', 'and for a string');
check(matchEnumValue([{ label: 'Two', value: 2 }], 'two') === undefined, 'while its label still means nothing');

// --------------------------------------------- [6] the selection lookup `under` resolves through
section(6, 'the lookup resolves the names the manifest declared, and nothing else');

const nested = lookupFor({ account: { email: 'owner@example.test' }, applicant: { location: { value: 2, type: 'hub' } } });
check(nested('location').value === 2, 'a leaf name resolves to its selection');
check(nested('applicant.location').value === 2, 'and so does the dotted path');
check(nested('email') === 'owner@example.test', 'a declaration directly under the schema root resolves too');
check(nested('unknown') === undefined, 'a name the manifest does not declare has no selection');
check(
  createSelectionLookup({ a: { x: { type: 'string' } }, b: { x: { type: 'string' } } }, { a: { x: 'first' }, b: { x: 'second' } })('x') ===
    'first',
  'a duplicate leaf resolves to the FIRST declaration in schema order'
);

// ------------------------------------- [6.5] the choices a field offers, the held value included
section(6.5, 'the choices a field offers ALWAYS include the value the scope already holds');

const schedulable = [
  { label: 'Agadir', value: { id: 2, type: 'hub' }, under: null, eligible: true, pending: false },
  { label: 'Rabat', value: { id: 1, type: 'hub' }, under: null, eligible: true, pending: false },
  { label: 'Nador', value: { id: 3, type: 'hub' }, under: null, eligible: false, pending: false }
];

const freshChoices = enumChoices(schedulable, { value: null, configured: false });
check(freshChoices.visible.length === 2, 'nothing stored: only the eligible options are offered', String(freshChoices.visible.length));
check(freshChoices.current === null, 'and nothing is selected');

const heldChoices = enumChoices(schedulable, { value: { id: 3, type: 'hub' }, configured: true });
check(heldChoices.stored?.label === 'Nador', 'a stored value that IS an option is that option');
check(
  heldChoices.visible[0] === heldChoices.stored && heldChoices.visible.length === 3,
  'shown first even when `under` denies it, and never listed twice',
  heldChoices.visible.map((choice) => choice.label).join(',')
);
check(heldChoices.current === heldChoices.stored, 'and it is the current selection');

const staleChoices = enumChoices(schedulable, { value: { value: 6, type: 'hub' }, configured: true });
check(staleChoices.stored === null && staleChoices.stale !== null, 'a value this payload no longer offers becomes a `stale` entry');
check(
  staleChoices.visible[0] === staleChoices.stale && staleChoices.visible.length === 3,
  'listed FIRST, so the held value stays visible',
  staleChoices.visible.map((choice) => choice.label).join(',')
);
check(
  staleChoices.stale.label.includes('(stored)') && staleChoices.stale.label.includes('"value":6'),
  'labelled with the value itself, marked as stored',
  staleChoices.stale.label
);
check(
  staleChoices.stale.stale === true && staleChoices.stale.value.value === 6,
  'carrying the value untouched — a caller must never write it back'
);
check(staleChoices.current === staleChoices.stale, 'it is what the control selects');
check(
  enumChoices([], { value: { value: 6 }, configured: true }).visible.length === 1,
  'even a declaration with NO options shows what is held'
);
check(
  enumChoices(schedulable, { value: { value: 6 }, configured: true }).visible.filter((choice) => choice.stale === true).length === 1,
  'and the held value appears exactly once'
);

// --------------------------------------------------- [7] one implementation, no hardcoded names
section(7, 'the module names no variable and no manifest value');

const source = readFileSync(new URL('../../public/js/core/enums.js', import.meta.url), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\/\/[^\n]*/g, '');
for (const name of ['applicant', 'location', 'visaType', 'visaCategory', 'visaSubType', 'SCHE']) {
  check(!source.includes(name), `the CODE never mentions "${name}"`);
}
check(/export function describeEnumOptions/.test(source), 'the contract is exported for the server and the pages');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
