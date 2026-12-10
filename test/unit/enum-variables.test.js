/**
 * Unit test: ENUM VARIABLES, END TO END — manifest → store → restore → delivery.
 *
 * WHAT IS REAL HERE: SQLite (a temporary file), the profiles store, the per-profile data controller,
 * the profiles controller, the scope resolver and the local HTTP surface. The payload is a stub only
 * because a signed payload cannot be produced in a test — its manifest is a real `schema.variables`
 * document of the shape the brief documents.
 *
 * WHAT THIS PINS:
 *
 *   1. An enum option's `label` is display text and its `value` is the DATA — primitive or a whole
 *      object — delivered to the form untouched, with `under` beside it as MATCHING METADATA.
 *   2. `under` decides eligibility dynamically: a scalar criterion, a list of values, and several keys
 *      that must all hold, resolved through the names the manifest declared — nothing is hardcoded.
 *   3. A write stores the COMPLETE selected value, a reduced/partial/relabelled answer is refused, and
 *      the stored object never gains a `label` or `under` field.
 *   4. The value survives a restart (a fresh controller over the same database) and is delivered as
 *      the same object on both the payload lane and the panel routes.
 *
 * Run with: node test/unit/enum-variables.test.js
 */

import { createServer } from 'node:http';
import { once } from 'node:events';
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

const scratch = mkdtempSync(join(tmpdir(), 'ify-enum-variables-'));
process.env.LOCAL_DATA_DIR = scratch;

const DB_FILE = join(scratch, 'enum-variables.db');
const db = await import('../../src/sqlite/index.js');
db.open(DB_FILE);

const store = await import('../../src/profiles/store.js');
const { createProfilesController } = await import('../../src/profiles/controller.js');
const { createDataController } = await import('../../src/data/index.js');
const { createDataScope } = await import('../../src/data/scope.js');
const { createLocalServer } = await import('../../src/server.js');

const quiet = { info() {}, warn() {}, problem() {}, error() {} };


// ---------------------------------------------------------------- the manifest (the only source)
const MANIFEST = {
  id: 'blsify',
  version: '5.2.0',
  engine: '1.0.0',
  schema: {
    variables: {
      applicant: {
        country: { type: 'number', required: true },
        location: {
          type: 'object',
          required: true,
          enum: [
            { label: 'Agadir', value: { value: 2, type: 'hub' } },
            { label: 'Casablanca-Embassy', value: { value: 7, type: 'hub' } },
            { label: 'Casablanca-Vac', value: { value: 6, type: 'hub' } }
          ]
        },
        visaType: {
          type: 'object',
          required: true,
          enum: [
            { label: 'National Visa', value: { value: 1, code: 'NAT' }, under: { country: 1 } },
            { label: 'Schengen Visa', value: { value: 2, code: 'SCHE' }, under: { country: 1 } }
          ]
        },
        visaCategory: {
          type: 'string',
          required: true,
          readOnly: true,
          enum: [{ label: 'First time', value: 'First time', under: { visaType: [1, 2] } }]
        },
        visaSubType: {
          type: 'object',
          required: true,
          enum: [
            { label: 'Schengen Visa', value: { value: 2, code: 'SCH' }, under: { location: 2, visaType: 2 } },
            { label: 'National Visa', value: { value: 15, code: 'NAT' }, under: { location: 7, visaType: 1 } },
            { label: 'Casa 1', value: { value: 41, code: 'CASA1' }, under: { location: 6, visaType: 2 } }
          ]
        }
      }
    }
  },
  pages: [{ id: 'IFY-PAGE', target: 'https://example.test', match: ['example.test'], script: ['payload-script'] }]
};

const payloads = {
  active: () => ({ ok: true, id: 'blsify', version: '5.2.0', keyId: 'KEY-1', record: { manifest: MANIFEST } })
};

const auth = { status: () => ({ state: 'signed_in', profileId: 'PROF-ACCOUNT' }) };
const OWNER = {
  id: 'SESSION-AAAA-BBBB-CCCC-DDDD',
  executionId: 'EXEC-AAAA-BBBB-CCCC',
  profileId: 'PROF-ACCOUNT',
  url: 'https://example.test/app'
};
const sessions = { ownerFor: () => OWNER, localSessionFor: () => ({ id: OWNER.id }) };
const CONTEXT = { tabId: 1, frameId: 0, executionId: OWNER.executionId, url: OWNER.url };

/** Builds the controllers exactly as the composition root does — a fresh set is a "restart". */
function compose() {
  const controllers = new Map();
  const dataForProfile = (profileId) => {
    const key = String(profileId ?? '');
    if (!controllers.has(key)) {
      controllers.set(key, createDataController({ payloads, storage: store.dataStore(key), auth, sessions, log: quiet }));
    }
    return controllers.get(key);
  };
  const root = createDataController({ payloads, auth, sessions, log: quiet });
  const profiles = createProfilesController({ dataForProfile });
  const dataScope = createDataScope({
    root,
    dataForProfile,
    profileExists: (profileId) => Boolean(store.get(profileId)),
    sessionById: () => null,
    sessionByTab: () => null
  });
  return { dataForProfile, root, profiles, dataScope };
}

let runtime = compose();

const profile = store.create({
  label: 'CASE-A',
  gmail: 'case-a@gmail.com',
}).profile;
check(Boolean(profile), 'a local profile exists to hold the values');

const declared = (path, controller = runtime.profiles) =>
  (controller.variables(profile.id).variables ?? []).find((entry) => entry.path === path) ?? null;
const setRelative = (path, value) => runtime.profiles.setVariable(profile.id, { path, value });
const readFull = (path) => runtime.dataForProfile(profile.id).get({ path: `schema.variables.${path}`, context: CONTEXT });


// ------------------------------------------------ [1] the declaration the panel is given
section(1, 'options arrive as label + VALUE, with `under` beside them as metadata');

const location = declared('applicant.location');
check(location?.type === 'object', 'the declared type is the manifest’s own — an object selection');
check(location.options.length === 3, 'every option is delivered', String(location.options?.length));
check(location.options[0].label === 'Agadir', 'the label is the display text', location.options[0].label);
check(same(location.options[0].value, { value: 2, type: 'hub' }), 'the value is the WHOLE object', JSON.stringify(location.options[0].value));
check(
  location.options.every((option) => Object.keys(option.value).join(',') === 'value,type'),
  'and no option value carries a label or `under`',
  JSON.stringify(location.options.map((option) => option.value))
);
check(location.options.every((option) => option.eligible === true), 'an option with no `under` is always eligible');

const visaType = declared('applicant.visaType');
check(visaType.options.every((option) => option.eligible === true), 'an option gated on an UNSET variable is still offered');
check(
  visaType.options.every((option) => option.pending === true),
  'and is marked pending — its `under` cannot be answered yet'
);
check(same(visaType.options[0].under, { country: 1 }), 'while its `under` is delivered as metadata', JSON.stringify(visaType.options[0].under));

const visaCategory = declared('applicant.visaCategory');
check(visaCategory.type === 'string', 'a primitive-valued enum keeps its declared type');
check(visaCategory.options[0].value === 'First time', 'and its primitive value, unchanged');
check(same(visaCategory.options[0].under, { visaType: [1, 2] }), 'a LIST criterion is delivered as the manifest wrote it');
check(visaCategory.options[0].eligible === true, 'an unanswered list criterion does not hide the option either');

const visaSubType = declared('applicant.visaSubType');
check(visaSubType.options.length === 3, 'a third enum delivers all of its options');
check(
  visaSubType.options.every((option) => option.eligible === true && option.pending === true),
  'nothing is withheld before the variables its `under` names are selected'
);

// ------------------------------------------------ [2] the complete value is stored
section(2, 'a write stores the complete selected value, and eligibility follows it');

const choseAgadir = await setRelative('applicant.location', { value: 2, type: 'hub' });
check(choseAgadir.ok === true, 'an object value is accepted', JSON.stringify(choseAgadir).slice(0, 140));
check(same(declared('applicant.location').value, { value: 2, type: 'hub' }), 'and read back as the same object');
check(same(await readFull('applicant.location').then((answer) => answer.value), { value: 2, type: 'hub' }), 'delivered on the payload lane as the same object');

const storedRoot = store.dataStore(profile.id).get('data', null);
check(
  same(storedRoot?.schema?.variables?.applicant?.location, { value: 2, type: 'hub' }),
  'and STORED as the same object — no label, no `under`',
  JSON.stringify(storedRoot?.schema?.variables?.applicant?.location)
);
check(JSON.stringify(storedRoot?.schema?.variables?.applicant?.location).includes('under') === false, 'the stored value carries no matching metadata');

check((await setRelative('applicant.country', 1)).ok === true, 'the country the visa types depend on is set');
check(
  declared('applicant.visaType').options.every((option) => option.eligible === true && option.pending === false),
  'so both visa types become ELIGIBLE matches (not merely offered)'
);

const choseSchengen = await setRelative('applicant.visaType', { value: 2, code: 'SCHE' });
check(choseSchengen.ok === true, 'the object-valued visa type is accepted');
check(same(declared('applicant.visaType').value, { value: 2, code: 'SCHE' }), 'with both of its fields kept');
check(declared('applicant.visaCategory').options[0].eligible === true, 'the list criterion is satisfied now');

const eligibleSubTypes = declared('applicant.visaSubType').options.filter((option) => option.eligible === true);
check(
  eligibleSubTypes.length === 1 && eligibleSubTypes[0].label === 'Schengen Visa',
  'and BOTH keys of the multi-key criterion pick exactly one sub-type',
  eligibleSubTypes.map((option) => option.label).join(',')
);

check((await setRelative('applicant.visaSubType', { value: 2, code: 'SCH' })).ok === true, 'the sub-type itself is written');
check((await setRelative('applicant.visaCategory', 'First time')).ok === true, 'a primitive enum value is written as itself');
check(same(await readFull('applicant.visaCategory').then((answer) => answer.value), 'First time'), 'and delivered as a primitive');


// ------------------------------------------------ [3] refusals keep the contract
section(3, 'a reduced, partial or relabelled selection is refused — never coerced');

check((await setRelative('applicant.location', 2)).error === 'value_not_allowed', 'the inner value alone is refused');
check((await setRelative('applicant.location', { value: 2 })).error === 'value_not_allowed', 'a partial object is refused');
check(
  (await setRelative('applicant.location', { value: 2, type: 'office' })).error === 'value_not_allowed',
  'an object that is not a declared option is refused'
);
check((await setRelative('applicant.location', 'Agadir')).error === 'value_not_allowed', 'a LABEL is not a value');

const directWrite = runtime.dataForProfile(profile.id).set({
  path: 'schema.variables.applicant.location',
  value: { value: 3, type: 'hub' }
});
check((await directWrite).error === 'data_invalid', 'the data layer refuses an undeclared option value too');
check(
  same(declared('applicant.location').value, { value: 2, type: 'hub' }),
  'and nothing was replaced by the refused write'
);

// ------------------------------------------------ [4] restore: a fresh controller, the same values
section(4, 'the value survives a restart exactly as it was selected');

db.close();
db.open(DB_FILE);
runtime = compose();

const restored = runtime.profiles.variables(profile.id);
check(restored.ok === true, 'the declared variables are readable after the restart');
check(same(declared('applicant.location').value, { value: 2, type: 'hub' }), 'the object value is restored whole');
check(same(declared('applicant.visaType').value, { value: 2, code: 'SCHE' }), 'the second object value as well');
check(declared('applicant.visaCategory').value === 'First time', 'and the primitive value is still a primitive');
check(
  same((await readFull('applicant.location')).value, { value: 2, type: 'hub' }),
  'the payload lane delivers the restored object'
);
check(
  declared('applicant.visaSubType').options.filter((option) => option.eligible === true).length === 1,
  'and eligibility is recomputed from the restored selections'
);

// ------------------------------------------------ [5] delivery over the local HTTP surface
section(5, 'the panel routes deliver the same value, and accept it back');

async function freePort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  probe.close();
  return port;
}

const PORT = await freePort();
const server = createLocalServer({
  app: { profiles: runtime.profiles, dataScope: runtime.dataScope },
  port: PORT,
  log: quiet
});
const listener = server.listen(PORT, '127.0.0.1');
await new Promise((resolve, reject) => {
  listener.once('listening', resolve);
  listener.once('error', reject);
});

const base = `http://127.0.0.1:${PORT}`;
const call = async (method, path, body) => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
};

const listed = await call('GET', `/api/profiles/${profile.id}/variables`);
const sentLocation = (listed.body?.variables ?? []).find((entry) => entry.path === 'applicant.location');
check(listed.status === 200 && listed.body?.ok === true, 'the profile route answers', String(listed.status));
check(same(sentLocation?.value, { value: 2, type: 'hub' }), 'with the complete selected value', JSON.stringify(sentLocation?.value));
check(same(sentLocation?.options?.[0]?.value, { value: 2, type: 'hub' }), 'and the options carry their VALUES, not their labels');
check(sentLocation?.options?.[0]?.label === 'Agadir', 'and their labels for display');

const written = await call('PUT', `/api/profiles/${profile.id}/variables`, {
  path: 'applicant.location',
  value: { value: 7, type: 'hub' }
});
check(written.status === 200 && written.body?.ok === true, 'the panel can write an object value', JSON.stringify(written.body).slice(0, 160));
check(
  same(written.body?.variable?.value, { value: 7, type: 'hub' }),
  'and the answer is that same complete object',
  JSON.stringify(written.body?.variable?.value)
);
check(
  (await call('PUT', `/api/profiles/${profile.id}/variables`, { path: 'applicant.location', value: 7 })).body?.error ===
    'value_not_allowed',
  'the reduced value is refused over HTTP as well'
);

const full = await call('GET', '/api/variables');
check(full.status === 200 && full.body?.ok === true, 'the variables route answers', String(full.status));
check(
  JSON.stringify(full.body?.variables?.values ?? {}).includes('under') === false,
  'and no delivered VALUE contains matching metadata'
);
check(same(await readFull('applicant.location').then((answer) => answer.value), { value: 7, type: 'hub' }), 'the payload lane sees the new selection');

listener.closeAllConnections?.();
await new Promise((resolve) => listener.close(resolve));
await new Promise((resolve) => setTimeout(resolve, 50));

db.close();
rmSync(scratch, { recursive: true, force: true });

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

