/**
 * Unit test: `schema.variables` → the interface, without a browser.
 *
 * WHAT IS CHECKED, and why each one would break a real payload if it were wrong:
 *
 *   1. ONE MODAL PER DIRECT KEY. `account` is one subject with however many fields; `visa` is another. A
 *      per-variable modal (the thing this replaced) would pass a naive test and fail the product.
 *   2. NOTHING IS HARDCODED. A group nobody wrote about (`bank`, `card_holder`) renders from the schema
 *      alone, and a container that is two levels deep still belongs to its DIRECT key.
 *   3. DECLARATIONS AT THE SCHEMA ROOT share ONE group, titled with the schema key itself — never one
 *      modal per root variable.
 *   4. THE VALUE RULES match the backend's: required, enum membership, number, boolean, JSON shape, and
 *      a blank optional field that must be SKIPPED rather than written as an empty value.
 *   5. THE PAGE CONTAINS NO GROUP NAMES. The manifest is the only source of structure.
 *
 * Run with: node test/unit/variables-schema.test.js
 */

import { readFileSync } from 'node:fs';

import {
  ROOT_KEY,
  fieldLabel,
  fileReferenceName,
  groupDeclarations,
  groupTitle,
  humanizeKey,
  isFileReference,
  normalizeValue
} from '../../public/js/core/variables-schema.js';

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

/** One declaration, as `GET /api/profiles/:id/variables` reports it. */
const entry = (path, extra = {}) => ({
  path,
  name: path.split('.').pop(),
  group: path.includes('.') ? path.slice(0, path.lastIndexOf('.')) : null,
  type: 'string',
  required: false,
  options: null,
  label: null,
  description: null,
  editable: true,
  configured: false,
  value: null,
  ...extra
});

const paths = (group) => group.entries.map((declared) => declared.path).join(',');

// ------------------------------------------------------------ [1] one modal per key
section(1, 'ONE group per DIRECT key — the example from the brief');

const brief = [
  entry('account.email'),
  entry('account.password'),
  entry('visa.location', { required: true, options: ['rabat', 'casa'] }),
  entry('visa.type', { required: true, options: ['tourist', 'work'] }),
  entry('visa.category', { required: true, options: ['a', 'b'] })
];

const groups = groupDeclarations(brief);
check(groups.length === 2, 'two direct keys make exactly TWO groups', String(groups.length));
check(groups.map((group) => group.key).join(',') === 'account,visa', 'in schema order', groups.map((g) => g.key).join(','));
check(groups.map((group) => group.title).join(',') === 'Account,Visa', 'titled from the key', groups.map((g) => g.title).join(','));
check(paths(groups[0]) === 'account.email,account.password', 'Account holds BOTH of its fields', paths(groups[0]));
check(
  paths(groups[1]) === 'visa.location,visa.type,visa.category',
  'Visa holds all THREE of its fields',
  paths(groups[1])
);
check(groups.length !== brief.length, 'and it is NOT one modal per variable', `${groups.length} vs ${brief.length}`);

// ------------------------------------------------------- [2] nothing is hardcoded
section(2, 'a group nobody wrote about renders from the schema alone');

const future = groupDeclarations([...brief, entry('bank.iban'), entry('bank.swift'), entry('card_holder.name')]);
check(future.length === 4, 'a new direct key is simply another group', String(future.length));
check(
  future.map((group) => group.title).join(',') === 'Account,Visa,Bank,Card holder',
  'with a readable title',
  future.map((g) => g.title).join(',')
);
check(
  future.at(-2).entries.length === 2 && future.at(-2).key === 'bank',
  'and its own fields, discovered rather than listed',
  paths(future.at(-2))
);

section(3, 'a container two levels deep belongs to its DIRECT key');
const deep = groupDeclarations([
  entry('account.billing.card'),
  entry('account.billing.expiry', { type: 'number' }),
  entry('account.email')
]);
check(deep.length === 1, 'a nested container does not become its own modal', String(deep.length));
check(
  paths(deep[0]) === 'account.billing.card,account.billing.expiry,account.email',
  'its fields join the direct key',
  paths(deep[0])
);

section(4, 'declarations at the schema ROOT share ONE group');
const root = groupDeclarations([entry('email'), entry('mode'), entry('retries', { type: 'number' })]);
check(root.length === 1, 'three root declarations make ONE modal, not three', String(root.length));
check(root[0].key === ROOT_KEY, 'keyed by the schema root', JSON.stringify(root[0].key));
check(root[0].title === 'Variables', 'titled with the schema key itself', root[0].title);
check(root[0].entries.length === 3, 'holding every root field', String(root[0].entries.length));

section(5, 'the shape is forgiving and never invents a group');
check(groupDeclarations([]).length === 0, 'no declarations, no groups');
check(groupDeclarations(null).length === 0, 'a null document is empty, not a crash');
check(groupDeclarations([null, {}, { path: '' }, entry('ok.path')]).length === 1, 'malformed entries are skipped');
check(
  groupDeclarations([entry('a.b'), entry('a.c'), entry('x.y')])[0].entries.length === 2,
  'a group keeps every field of its key'
);

// ---------------------------------------------------------------- [6] the words
section(6, 'keys and labels read like words, without changing their identity');
check(groupTitle('account') === 'Account', 'a key is capitalised', groupTitle('account'));
check(groupTitle('bank_account') === 'Bank account', 'separators become spaces', groupTitle('bank_account'));
check(groupTitle('') === 'Variables', 'the root group is the schema key', groupTitle(''));
check(humanizeKey('visa-type') === 'Visa type', 'a dash reads as a space', humanizeKey('visa-type'));
check(fieldLabel({ name: 'email' }) === 'Email', 'a field label comes from its name', fieldLabel({ name: 'email' }));
check(
  fieldLabel({ name: 'email', label: 'Account email' }) === 'Account email',
  'the manifest label wins',
  fieldLabel({ name: 'email', label: 'Account email' })
);
check(fieldLabel({ path: 'account.holder' }) === 'Holder', 'a path falls back to its leaf', fieldLabel({ path: 'account.holder' }));

// --------------------------------------------------------------- [7] value rules
section(7, 'the value rules mirror the declaration, never a guess');

const text = entry('account.email');
check(normalizeValue(text, 'a@b.test').value === 'a@b.test', 'a string stays a string');
check(
  normalizeValue(text, '   ').blank === true,
  'a blank optional field is SKIPPED, not written',
  JSON.stringify(normalizeValue(text, '   '))
);
check(normalizeValue(entry('visa.type', { required: true }), '').error === 'A value is required.', 'a blank required field is refused');
check(normalizeValue(entry('n', { type: 'number' }), '12').value === 12, 'a number arrives as a number');
check(Boolean(normalizeValue(entry('n', { type: 'number' }), 'twelve').error), 'a non-number is refused');
check(normalizeValue(entry('on', { type: 'boolean' }), 'true').value === true, 'a boolean true is true');
check(normalizeValue(entry('on', { type: 'boolean' }), 'false').value === false, 'a boolean false is false');
check(Boolean(normalizeValue(entry('on', { type: 'boolean' }), 'yes').error), 'a non-boolean is refused');
check(normalizeValue(entry('list', { type: 'array' }), '[1,2]').value.length === 2, 'a JSON list is parsed');
check(Boolean(normalizeValue(entry('list', { type: 'array' }), '{"a":1}').error), 'an object is not a list');
check(Boolean(normalizeValue(entry('obj', { type: 'object' }), '[1]').error), 'a list is not an object');
check(Boolean(normalizeValue(entry('obj', { type: 'object' }), '{bad json').error), 'invalid JSON is refused');
check(normalizeValue(entry('num', { type: 'string' }), 7).value === '7', 'a string declaration takes text');
check(normalizeValue(entry('ro', { editable: false }), 'x').error !== undefined, 'a read-only type is refused');
check(normalizeValue(entry('odd', { type: 'date' }), '2026-01-01').error !== undefined, 'an unknown type is refused');

const enumEntry = entry('visa.location', { options: ['rabat', 'casa'] });
check(normalizeValue(enumEntry, 'rabat').value === 'rabat', 'an enum accepts one of its options');
check(Boolean(normalizeValue(enumEntry, 'paris').error), 'and refuses anything else');
check(normalizeValue({ ...enumEntry, required: false }, '').blank === true, 'an unset optional enum stays unset');

// --------------------------------------------------------------- [8] file values
section(8, 'a file declaration takes the stored reference, never text or a raw File');

const fileEntry = entry('documents.photo', { type: 'file', fileType: 'image', accept: '*/*' });
const reference = {
  kind: 'file',
  name: 'photo.jpg',
  mime: 'image/jpeg',
  fileType: 'image',
  size: 42,
  stored: 'abc123.jpg'
};
check(isFileReference(reference) === true, 'a stored reference is recognised');
check(fileReferenceName(reference) === 'photo.jpg', 'and shows its original name');
check(normalizeValue(fileEntry, reference).value === reference, 'normalizeValue accepts the reference');
check(Boolean(normalizeValue(fileEntry, 'photo.jpg').error), 'a filename string is refused');
check(normalizeValue(fileEntry, null).blank === true, 'an optional file can stay unset');
check(normalizeValue({ ...fileEntry, required: true }, null).error === 'A value is required.', 'a required file needs one');
check(
  normalizeValue({ ...fileEntry, editable: false }, reference).error !== undefined,
  'a read-only declaration is still refused'
);

// ------------------------------------------------------- [9] the page stays dynamic
section(9, 'the Profiles page hardcodes no group and no field name');

const page = readFileSync(new URL('../../public/js/pages/profiles.js', import.meta.url), 'utf8');
check(/from ['"]\.\.\/core\/variables-schema\.js['"]/.test(page), 'the page composes the schema module');
check(/groupDeclarations\(answer\.variables\)/.test(page), 'groups come from the declarations the API returned');
check(!/['"]account['"]/.test(page) && !/['"]visa['"]/.test(page), 'no group name is written in the page');
check(!/renderAuthTab/.test(page), 'the Auth tab is gone');
check(!page.includes("panels.get('auth')"), 'and so is its panel');
check(!/createMailbox/.test(page), 'no mailbox reader was introduced');
check(/entry\.type === "file"/.test(page) && /selectedFile/.test(page), 'a file declaration renders the custom file picker');
check(/api\.upload\(/.test(page), 'and the group uploads the chosen bytes through the upload route');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
