/**
 * Unit test: LOCAL PROFILES — identity, independence, OAuth secrecy and per-profile variables.
 *
 * Real SQLite, real sealing, the real controllers. The payload is a stub only because a signed payload
 * cannot be produced in a test; its manifest is a real `schema.variables` document, and every value goes
 * through the same validation the runtime uses.
 *
 * Run with: node test/unit/profiles.test.js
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

const scratch = mkdtempSync(join(tmpdir(), 'ify-profiles-'));
process.env.LOCAL_DATA_DIR = scratch;

const db = await import('../../src/sqlite/index.js');
db.open(join(scratch, 'profiles.db'));

const store = await import('../../src/profiles/store.js');
const { createProfilesController, flattenDeclarations } = await import('../../src/profiles/controller.js');
const { createDataController } = await import('../../src/data/index.js');

/** A manifest with one of every type this surface can edit, plus a group. */
const MANIFEST = {
  id: 'blsify',
  version: '1.0.0',
  engine: 'chromium',
  schema: {
    variables: {
      email: { type: 'string', required: true, label: 'Account email' },
      mode: { type: 'string', enum: ['fast', 'safe'], description: 'How runs are paced' },
      retries: { type: 'number' },
      enabled: { type: 'boolean' },
      account: { holder: { type: 'string' } }
    }
  },
  pages: []
};

/** A payloads stub: the gate accepted one payload, and its manifest is the document above. */
const payloads = {
  active: () => ({ ok: true, id: 'blsify', version: '1.0.0', keyId: 'KEY-1', record: { manifest: MANIFEST } })
};
const noPayloads = { active: () => ({ ok: false, error: 'payload_unavailable', message: 'no verified payload is stored' }) };

const controllers = new Map();
const profileData = (pipeline) => (profileId) => {
  const key = `${profileId}:${pipeline === noPayloads ? 'none' : 'one'}`;
  if (!controllers.has(key)) {
    controllers.set(key, createDataController({ payloads: pipeline, storage: store.dataStore(profileId) }));
  }
  return controllers.get(key);
};

const profiles = createProfilesController({ dataForProfile: profileData(payloads) });
const profilesWithoutPayload = createProfilesController({ dataForProfile: profileData(noPayloads) });

// ------------------------------------------------------------------ [1] identity
section(1, 'the server generates the identity');

const sample = store.generateProfileId();
check(store.PROFILE_ID_PATTERN.test(sample), 'a generated id matches PROFILE-XXX-XXX-XXX', sample);
const ids = new Set(Array.from({ length: 300 }, () => store.generateProfileId()));
check(ids.size === 300, '300 generated ids are all different', String(ids.size));
check(
  !/[01OI]/.test([...ids].map((id) => id.slice('PROFILE-'.length)).join('')),
  'no ambiguous characters are used'
);

// --------------------------------------------------- [2] one profile per operation
section(2, 'ONE profile per operation — and nothing is assigned to it');

const single = profiles.create({ gmail: 'one@gmail.com' });
check(single.ok === true && single.profile, 'one profile is created', JSON.stringify(single).slice(0, 140));
check(single.profile.gmail === 'one@gmail.com', 'with the Gmail address it was given');
check(single.profile.label === '', 'and an empty label when none was provided');
check(single.profile.extensions === undefined, 'a profile carries NO extension list any more');

const alpha = profiles.create({ gmail: '  Two@Gmail.com ', label: 'Second profile' }).profile;
const beta = profiles.create({ gmail: 'three@gmail.com' }).profile;
check(Boolean(alpha && beta), 'two more profiles, each from its OWN operation');
check(alpha.gmail === 'two@gmail.com', 'the address is normalised (trimmed, lower-case)', alpha.gmail);
check(alpha.label === 'Second profile', 'a label is kept when provided');
check(new Set([single.profile.id, alpha.id, beta.id]).size === 3, 'each has its own generated id');
check(store.list().every((profile) => profile.extensions === undefined), 'no listed profile carries an extension list');

// A caller that still sends a selection is TOLD the model is gone — never silently ignored.
const stale = profiles.create({ gmail: 'stale@gmail.com', extensions: ['EXT-AAAA-BBBB-CCCC'] });
check(stale.ok === false && stale.error === 'extensions_removed', 'an extension selection is refused by name', String(stale.error));

// --------------------------------------------------------------- [3] validation
section(3, 'validation refuses the whole operation and writes nothing');

const before = store.count();

check(profiles.create({}).ok === false, 'a missing Gmail address is refused');
check(profiles.create({ gmail: 'not-an-address' }).ok === false, 'a non-Gmail address is refused');
check(profiles.create({ gmail: 'x@example.com' }).ok === false, 'a non-Gmail domain is refused');
check(
  profiles.create({ gmail: 'atomic@gmail.com' }).ok === true,
  'a complete request is accepted'
);
check(store.count() === before + 1, 'and exactly one profile was written', String(store.count()));
check(store.get('PROFILE-NOPE-NOPE-NOPE') === null, 'and no half-written id exists');

// The old bulk payload is refused outright: one operation creates one profile.
check(profiles.create({ entries: [{ gmail: 'a@gmail.com' }] }).error === 'bulk_removed', 'the old bulk payload is refused');
check(store.count() === before + 1, 'after every refusal the count is unchanged', String(store.count()));

// ------------------------------------------- [4] OAuth ownership (corrected)
section(4, 'a profile has NO Google application credentials of its owown');

// The ownership is the point of this section: the client id and secret belong to the AGENCY
// (`src/gmail/agency.js`, Account -> Agency). A profile holds only its own AUTHORIZATION
// (`profile_gmail`), so there is exactly one place an application credential can be written and no way
// for two profiles to disagree about which OAuth client is live.
check(profiles.oauth === undefined, 'the profile surface offers no per-profile OAuth configuration');
check(store.setOauth === undefined && store.clearOauth === undefined, 'and the store cannot write one either');
check(store.oauthSecret === undefined, 'nor read a per-profile secret');
check(
  !Object.keys(store).some((name) => /oauth/i.test(name)),
  'no OAuth credential helper is exported from the profile store',
  Object.keys(store).join(',')
);

const agencyStore = await import('../../src/gmail/agency.js');
check(typeof agencyStore.saveAgencyOAuth === 'function', 'the agency module owns the credential write');
check(agencyStore.agencyOAuth().configured === false, 'and nothing is configured in this fresh database');

const savedAgency = agencyStore.saveAgencyOAuth({ clientId: 'agency.apps.googleusercontent.com' });
check(savedAgency.ok === true, 'the agency client id saves once for every profile');
check(!JSON.stringify(savedAgency).includes('clientSecret'), 'and the answer carries no secret value');
check(agencyStore.agencyOAuth().clientId === 'agency.apps.googleusercontent.com', 'the client id is readable to the panel');
check(agencyStore.agencyOAuth().type === 'desktop', 'and the application type is a Desktop client');
check(agencyStore.agencyOAuth().secretStored === false, 'with no secret until one is supplied');

// ------------------------------------------------------------- [5] independence
section(5, 'profiles stay independent');

// Two profiles, two AUTHORIZATIONS: different accounts, one shared application. The store is keyed by
// profile, so one profile's tokens are unreadable through the other's id.
const gmailStore = await import('../../src/gmail/store.js');
const alphaGmail = gmailStore.createGmailStore({ profileId: alpha.id });
const betaGmail = gmailStore.createGmailStore({ profileId: beta.id });
alphaGmail.save({ email: 'alpha@gmail.com', scope: 'gmail.readonly', tokens: { accessToken: 'a-access', refreshToken: 'a-refresh' }, expiresAt: null, fingerprint: 'fp-1' });
betaGmail.save({ email: 'beta@gmail.com', scope: 'gmail.readonly', tokens: { accessToken: 'b-access', refreshToken: 'b-refresh' }, expiresAt: null, fingerprint: 'fp-1' });

check(alphaGmail.read()?.tokens.refreshToken === 'a-refresh', 'profile A keeps its own refresh token');
check(betaGmail.read()?.tokens.refreshToken === 'b-refresh', 'profile B keeps its own refresh token');
check(!JSON.stringify(alphaGmail.status()).includes('a-access'), 'a status carries no token');
check(alphaGmail.status().email === 'alpha@gmail.com' && betaGmail.status().email === 'beta@gmail.com', 'and each status names its own account');

const renamed = profiles.update(beta.id, { label: 'Renamed', gmail: 'renamed@gmail.com' });
check(renamed.ok === true && renamed.profile.label === 'Renamed', 'a profile can be renamed');
check(renamed.profile.gmail === 'renamed@gmail.com', 'and re-addressed');
check(renamed.profile.id === beta.id, 'its id never changes');
check(profiles.update(beta.id, { gmail: 'bad' }).ok === false, 'an unusable address is refused on edit');
check(store.get(alpha.id).label === 'Second profile', 'the other profile is untouched');

// --------------------------------------------------- [6] variables from manifest
section(6, 'variables come from the manifest, values from the profile');

const declared = profiles.variables(alpha.id);
check(declared.ok === true, 'the declared variables are readable');
check(declared.variables.length === 5, 'every value declaration is listed (containers are walked)', String(declared.variables.length));
check(
  declared.variables.map((entry) => entry.path).join(',') === 'email,mode,retries,enabled,account.holder',
  'with their manifest paths',
  declared.variables.map((entry) => entry.path).join(',')
);
check(declared.variables[0].label === 'Account email', 'a schema label is carried through');
check(declared.variables[0].type === 'string' && declared.variables[0].required === true, 'with its type and required flag');
check(
  declared.variables[1].options.map((option) => option.label).join(',') === 'fast,safe',
  'an enum carries its options, each with its display label',
  JSON.stringify(declared.variables[1].options)
);
check(
  declared.variables[1].options.every((option) => option.value === option.label && option.eligible === true),
  'and each option carries the VALUE it selects, eligible because it declares no `under`'
);
check(declared.variables.every((entry) => entry.configured === false), 'nothing is configured yet — and nothing is invented');
check(declared.variables.every((entry) => entry.editable === true), 'all five declared types are editable');

const flat = flattenDeclarations({ list: { type: 'array' }, mode: { type: 'string', enum: ['a'] } });
check(flat.length === 2 && flat[0].path === 'list', 'flattening keeps nested paths');

const setEmail = await profiles.setVariable(alpha.id, { path: 'email', value: 'owner@gmail.com' });
check(setEmail.ok === true, 'a string value is stored', JSON.stringify(setEmail).slice(0, 120));
check(profiles.variables(alpha.id).variables[0].configured === true, 'and reads back as configured');
check(profiles.variables(alpha.id).variables[0].value === 'owner@gmail.com', 'with the stored value');

check((await profiles.setVariable(alpha.id, { path: 'retries', value: '3' })).ok === true, 'a number submitted as text is coerced once');
check(profiles.variables(alpha.id).variables[2].value === 3, 'and stored as a number');
check((await profiles.setVariable(alpha.id, { path: 'retries', value: 'three' })).ok === false, 'a non-number is refused');

check((await profiles.setVariable(alpha.id, { path: 'mode', value: 'turbo' })).error === 'value_not_allowed', 'an out-of-enum value is refused');
check((await profiles.setVariable(alpha.id, { path: 'mode', value: 'safe' })).ok === true, 'an in-enum value is accepted');
check((await profiles.setVariable(alpha.id, { path: 'enabled', value: 'true' })).ok === true, 'a boolean is accepted as "true"');
check(profiles.variables(alpha.id).variables[3].value === true, 'and stored as a boolean');
check((await profiles.setVariable(alpha.id, { path: 'nope', value: 'x' })).error === 'variable_unknown', 'an undeclared variable is refused');
check((await profiles.setVariable('PROFILE-NOPE-NOPE-NOPE', { path: 'email', value: 'x' })).ok === false, 'an unknown profile is refused');

// THE PROBLEM LINE MUST SAY WHAT WAS REFUSED. `{"step":"rejected"}` alone left an operator guessing which
// value the data layer turned down, so the path travels with the step.
const noted = [];
const watched = createDataController({
  payloads,
  storage: store.dataStore(alpha.id),
  log: { info() {}, warn() {}, error() {}, problem: (scope, fields) => noted.push({ scope, ...fields }) }
});
const refusedWrite = await watched.set({ path: 'schema.variables.retries', value: 'three' });
check(refusedWrite.ok === false, 'a value that breaks its declaration is refused');
check(
  noted.some((entry) => entry.step === 'rejected' && entry.detail === 'schema.variables.retries'),
  'and the refusal is LOGGED with the path it refused',
  JSON.stringify(noted)
);
check(
  !noted.some((entry) => JSON.stringify(entry).includes('three')),
  'without quoting the value itself',
  JSON.stringify(noted)
);

// ------------------------------------------------------- [7] no leaking between
section(7, "one profile's values never appear under another");

const betaVars = profiles.variables(beta.id).variables;
check(betaVars.every((entry) => entry.configured === false), "profile B has none of profile A's values");
check(betaVars[0].value === null, 'and no value is substituted for it');

await profiles.setVariable(beta.id, { path: 'email', value: 'beta@gmail.com' });
check(profiles.variables(alpha.id).variables[0].value === 'owner@gmail.com', 'profile A keeps its own address');
check(profiles.variables(beta.id).variables[0].value === 'beta@gmail.com', 'profile B has its own');

check((await profiles.removeVariable(alpha.id, 'email')).ok === true, 'a value can be cleared');
check(profiles.variables(alpha.id).variables[0].configured === false, 'and the declaration remains, unconfigured');


// --------------------------------------------------- [8] payload / deletion rules
section(8, 'no payload, and safe deletion');

const none = profilesWithoutPayload.variables(alpha.id);
check(none.ok === true && none.variables.length === 0, 'without a payload there are no variables at all');
check(none.unavailable === 'payload_unavailable', 'and the surface is told why', String(none.unavailable));

db.get()
  .prepare(
    `INSERT INTO automation_sessions (id, label, mode, state, profile_id, retention, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  )
  .run('SESSION-TEST0001', 'uses alpha', 'headless', 'idle', alpha.id, 'keep', new Date().toISOString(), new Date().toISOString());

const inUse = profiles.remove(alpha.id);
check(inUse.ok === false && inUse.error === 'profile_in_use', 'a profile a session uses is not deleted', inUse.error);
check(inUse.sessions.includes('SESSION-TEST0001'), 'and the session is named');

db.get().prepare('DELETE FROM automation_sessions WHERE id = ?').run('SESSION-TEST0001');
const removed = profiles.remove(alpha.id);
check(removed.ok === true, 'once unused, the profile is deleted');
check(store.get(alpha.id) === null, 'and is gone from the list');
check(
  db.get().prepare('SELECT 1 AS present FROM profile_gmail WHERE profile_id = ?').get(alpha.id) === undefined,
  'its Google authorization went with it'
);
check(store.hasValues(alpha.id) === false, 'and so did its values');
check(store.get(beta.id) !== null, 'the other profile survives');
check(profiles.remove(alpha.id).ok === false, 'deleting it twice is refused, not silently accepted');

// ------------------------------------------------- [9] the model that replaced it
section(9, 'a profile holds no browser: every SESSION owns its own Chrome profile');

check(
  store.create({ gmail: 'late@gmail.com', extensions: [] }).error === 'extensions_removed',
  'an EMPTY extension selection is refused by name too, not silently dropped'
);
check(
  profiles.update(beta.id, { extensions: [] }).error === 'extensions_removed',
  'the edit path refuses an assignment field for the same reason'
);
check(store.get(beta.id).label === 'Renamed', 'and a refused edit changed nothing');

// ------------------------------- [10] the address the profile was created with
section(10, "a profile's Gmail fills the email variables the payload declares");

// The declaration is decided by the LEAF of the path on a string: `email` here, and never `account.holder`.
const seeded = profiles.create({ gmail: 'seeded@gmail.com' }).profile;
const seededResult = await profiles.syncEmailVariables(seeded.id);
check(seededResult.ok === true, 'the sync answers', JSON.stringify(seededResult));
check(seededResult.written.includes('email'), 'the empty `email` variable is filled from the profile', JSON.stringify(seededResult));
check(
  profiles.variables(seeded.id).variables.find((entry) => entry.path === 'email').value === 'seeded@gmail.com',
  'and the stored value IS the address'
);
check(
  profiles.variables(seeded.id).variables.find((entry) => entry.path === 'account.holder').value === null,
  'a string variable that is not an email is never touched'
);
check(
  profiles.variables(seeded.id).variables.find((entry) => entry.path === 'retries').value === null,
  'and neither is any other type'
);

// A value an operator typed is NOT overwritten — not by a second sync, and not by an edit.
await profiles.setVariable(seeded.id, { path: 'email', value: 'typed-by-hand@gmail.com' });
const again = await profiles.syncEmailVariables(seeded.id);
check(again.written.length === 0, 'a value already in the variable is left alone', JSON.stringify(again.written));
check(
  profiles.variables(seeded.id).variables.find((entry) => entry.path === 'email').value === 'typed-by-hand@gmail.com',
  'and a hand-typed address survives the sync'
);

// An EDIT follows the address only where the variable still held the OLD one.
const edited = profiles.create({ gmail: 'old@gmail.com' }).profile;
await profiles.syncEmailVariables(edited.id);
profiles.update(edited.id, { gmail: 'new@gmail.com' });
const followed = await profiles.syncEmailVariables(edited.id, { previous: 'old@gmail.com' });
check(followed.written.includes('email'), 'an edited address follows into the variable that held the old one', JSON.stringify(followed));
check(
  profiles.variables(edited.id).variables.find((entry) => entry.path === 'email').value === 'new@gmail.com',
  'and the variable now holds the new address'
);

// A variable the operator typed before the edit stays theirs.
const kept = profiles.create({ gmail: 'first@gmail.com' }).profile;
await profiles.setVariable(kept.id, { path: 'email', value: 'mine@gmail.com' });
profiles.update(kept.id, { gmail: 'second@gmail.com' });
const untouched = await profiles.syncEmailVariables(kept.id, { previous: 'first@gmail.com' });
check(untouched.written.length === 0, 'an edit does not overwrite a value that was never the old address', JSON.stringify(untouched));
check(
  profiles.variables(kept.id).variables.find((entry) => entry.path === 'email').value === 'mine@gmail.com',
  'so the operator keeps what they typed'
);

// No payload means no declarations: the answer says so instead of inventing or failing.
const withoutPayload = profilesWithoutPayload.create({ gmail: 'nopayload@gmail.com' }).profile;
const noDeclarations = await profilesWithoutPayload.syncEmailVariables(withoutPayload.id);
check(noDeclarations.ok === true && noDeclarations.written.length === 0, 'without a payload nothing is written');
check(
  noDeclarations.unavailable === 'payload_unavailable',
  'and the reason is named, not emptied',
  String(noDeclarations.unavailable)
);
check(
  (await profiles.syncEmailVariables('PROFILE-NOPE-NOPE-NOPE')).ok === false,
  'an unknown profile is refused'
);

console.log(`\n${pass} passed, ${fail} failed`);
db.close();
rmSync(scratch, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);


