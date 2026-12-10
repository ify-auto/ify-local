/**
 * Unit test: WHOSE declared-variable values a payload reads.
 *
 * A session names two different profiles — the contract profile the main server returns, and the LOCAL
 * profile that owns this machine's values. This suite pins the resolution rule that keeps them apart:
 * the profile when one is bound, the installation root when none is, and a REFUSAL when the bound
 * profile is gone (never another profile's values, never the root's, never a success that is really a
 * miss).
 *
 * Run with: node test/unit/session-profile-data.test.js
 */

let pass = 0;
let fail = 0;
const check = (condition, label, detail = '') => {
  if (condition) {
    pass += 1;
    console.log(`  PASS  ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${label}${detail ? ` - ${detail}` : ''}`);
  }
};
const section = (n, title) => console.log(`\n[${n}] ${title}`);

const db = await import('../../src/sqlite/index.js');
db.open(':memory:');

const { createDataController } = await import('../../src/data/index.js');
const { createDataScope, SCOPE_ERRORS } = await import('../../src/data/scope.js');
const profilesStore = await import('../../src/profiles/store.js');
const sessionStore = await import('../../src/session/store.js');

const EMAIL = 'schema.variables.account.email';

const MANIFEST = {
  id: 'blsify',
  version: '1.3.0',
  schema: {
    variables: {
      account: { email: { type: 'string', required: true } },
      visa: { location: { type: 'string', required: true, enum: ['CASABLANCA', 'RABAT'] } }
    },
    events: [{ name: 'EVNT-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}', type: 'event-health', data: {} }]
  },
  pages: [{ id: 'BLS-MOROCCO', match: ['blsinternational.test'], script: ['bls-mr'] }]
};

const payloads = {
  active: () => ({ ok: true, id: 'blsify', version: '1.3.0', keyId: 'ify', record: { manifest: MANIFEST } })
};

/** The frame this suite reads through: an owned tab, and whichever local session it belongs to. */
const OWNER = {
  sessionId: 'SESS-AAAA-BBBB-CCCC-DDDD',
  executionId: 'EXEC-AAAA-BBBB-CCCC',
  profileId: 'PROF-ACCOUNT',
  url: 'https://blsinternational.test/app',
  tabId: 1,
  frameId: 0
};
const CONTEXT = { tabId: 1, frameId: 0, executionId: OWNER.executionId, url: OWNER.url };

const frame = { sessionId: null };
const sessionsStub = {
  ownerFor: () => OWNER,
  localSessionFor: () => (frame.sessionId ? { id: frame.sessionId } : null)
};
const authStub = { status: () => ({ state: 'signed_in', profileId: 'PROF-ACCOUNT' }) };

const rootData = createDataController({ payloads, auth: authStub, sessions: sessionsStub });

const profileControllers = new Map();
const dataForProfile = (profileId) => {
  if (!profileControllers.has(profileId)) {
    profileControllers.set(
      profileId,
      createDataController({ payloads, storage: profilesStore.dataStore(profileId), auth: authStub, sessions: sessionsStub })
    );
  }
  return profileControllers.get(profileId);
};

void ({
  chromeProfile: 'session-data-test'
});
const created = profilesStore.create({
  label: 'CAS-01',
  gmail: 'cas01@gmail.com',
});
const profileId = created.profile?.id ?? null;

const knownSessions = new Map();
const scope = createDataScope({
  root: rootData,
  dataForProfile,
  profileExists: (id) => Boolean(profilesStore.get(id)),
  sessionById: (sessionId) => knownSessions.get(sessionId) ?? null,
  sessionByTab: () => (frame.sessionId ? knownSessions.get(frame.sessionId) ?? null : null)
});

// --------------------------------------------------------------------------- [1] the schema
section(1, 'the session records WHICH local profile it runs as');

const version = db.get().prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema').get().v;
check(version >= 7, 'the session-profile migrations are applied', String(version));
const table = db.get().prepare("SELECT sql FROM sqlite_master WHERE name = 'automation_sessions'").get().sql;
check(/local_profile_id/.test(table), 'automation_sessions carries local_profile_id');

const record = {
  id: 'SESSION-TESTAAAA',
  label: 'test',
  mode: 'headless',
  state: 'idle',
  profileId: 'PROF-ACCOUNT',
  localProfileId: profileId,
  retention: 'keep',
  createdAt: '2026-10-31T10:00:00.000Z',
  updatedAt: '2026-10-31T10:00:00.000Z'
};
sessionStore.save(record);
const reread = sessionStore.get(record.id);
check(reread.profileId === 'PROF-ACCOUNT', 'the CONTRACT profile is stored as it always was');
check(
  reread.localProfileId === profileId,
  'and the LOCAL profile is stored beside it, not instead of it',
  String(reread.localProfileId)
);

sessionStore.save({ ...record, id: 'SESSION-TESTBBBB', localProfileId: null });
check(
  sessionStore.get('SESSION-TESTBBBB').localProfileId === null,
  'a session without a local profile keeps null, never a substitute'
);
check(created.ok === true && typeof profileId === 'string', 'the fixture profile exists', JSON.stringify(created).slice(0, 120));

// --------------------------------------------------------------------------- [2] no local profile
section(2, 'a session with NO local profile reads the installation root');

check((await rootData.set({ path: EMAIL, value: 'root@example.test' })).ok === true, 'the root value is stored');

const rootScope = scope.forLocalProfile(null);
check(rootScope.ok === true && rootScope.source === 'root', 'the scope resolves to the root');
check(rootScope.controller === rootData, 'and it IS the root controller');

// --------------------------------------------------------------------------- [3] a bound profile
section(3, 'a session WITH a local profile reads that profile');

const profileController = dataForProfile(profileId);
check((await profileController.set({ path: EMAIL, value: 'cas@example.test' })).ok === true, 'the profile value is stored');

const profileScope = scope.forLocalProfile(profileId);
check(profileScope.ok === true && profileScope.source === 'profile', 'the scope resolves to the profile');
check(profileScope.controller !== rootData, 'and NOT to the root controller');

const profileRead = await profileScope.controller.get({ path: EMAIL, context: CONTEXT });
check(
  profileRead.ok === true && profileRead.value === 'cas@example.test',
  'a read answers with the PROFILE value, not the root one',
  JSON.stringify(profileRead)
);
check(
  (await rootData.get({ path: EMAIL, context: CONTEXT })).value === 'root@example.test',
  'and the root is untouched by that read'
);

// --------------------------------------------------------------------------- [4] a profile that is gone
section(4, 'a profile that no longer exists is REFUSED, never substituted');

const gone = scope.forLocalProfile('PROFILE-GONE-000');
check(gone.ok === false && gone.error === SCOPE_ERRORS.profile_missing, 'the scope refuses with profile_missing', JSON.stringify(gone));
check(!('controller' in gone), 'and it hands back NO controller at all - not the root, not another profile');
check(/no longer exists/.test(gone.message ?? ''), 'the message says what to do', gone.message);

// --------------------------------------------------------------------------- [5] sessions and frames
section(5, 'sessions and page frames resolve through the same rule');

knownSessions.set('SESSION-A', { id: 'SESSION-A', localProfileId: profileId });
knownSessions.set('SESSION-B', { id: 'SESSION-B', localProfileId: null });
knownSessions.set('SESSION-C', { id: 'SESSION-C', localProfileId: 'PROFILE-GONE-000' });

check(scope.forSession('SESSION-A').source === 'profile', 'a session bound to a profile reads that profile');
check(scope.forSession('SESSION-A').sessionId === 'SESSION-A', 'and reports which session it answered for');
check(scope.forSession('SESSION-B').source === 'root', 'a session with no profile reads the root');
check(scope.forSession('SESSION-C').error === SCOPE_ERRORS.profile_missing, 'a session bound to a deleted profile is refused');
check(
  scope.forSession('SESSION-NOPE').error === SCOPE_ERRORS.session_unknown,
  'an unknown session is refused, not answered from the root'
);

frame.sessionId = 'SESSION-A';
const frameScope = scope.forFrame({ tabId: 1 });
check(frameScope.ok === true && frameScope.source === 'profile', 'a frame owned by a bound session reads the profile');
check(frameScope.sessionId === 'SESSION-A', 'and names the session');

frame.sessionId = null;
check(scope.forFrame({ tabId: 99 }).source === 'root', 'a frame in no session reads the root');


const rootRead = await rootScope.controller.get({ path: EMAIL, context: CONTEXT });
check(rootRead.ok === true && rootRead.value === 'root@example.test', 'a read answers with the root value', JSON.stringify(rootRead));


// --------------------------------------------------------------------------- [6] overrides still win
section(6, 'a per-session override still beats the profile value');

const override = await profileController.setSession({ sessionId: 'SESSION-A', path: EMAIL, value: 'override@example.test' });
check(override.ok === true, 'the session override is stored', JSON.stringify(override).slice(0, 140));

frame.sessionId = 'SESSION-A';
const overridden = await scope.forFrame({ tabId: 1 }).controller.get({ path: EMAIL, context: CONTEXT });
check(overridden.ok === true && overridden.value === 'override@example.test', 'the read answers with the override', JSON.stringify(overridden));
check(overridden.source === 'session', 'and says the value came from the session');

const snapshot = profileController.sessionSnapshot('SESSION-A');
check(snapshot.ok === true, 'the session snapshot is available');
check(snapshot.effective?.account?.email === 'override@example.test', 'its effective value is the override');
check(snapshot.values?.account?.email === 'cas@example.test', 'while the profile value it overrides is still reported');
check(snapshot.overrides.length === 1, 'and the override is listed as one override');

frame.sessionId = null;
check(
  (await profileController.get({ path: EMAIL, context: CONTEXT })).value === 'cas@example.test',
  'without a session the same controller answers the profile value'
);

// --------------------------------------------------------------------------- [7] the contract
section(7, 'the resolver refuses to be built without its two controllers');

const throws = (fn) => {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
};
check(throws(() => createDataScope({ dataForProfile })), 'no root controller is refused');
check(throws(() => createDataScope({ root: rootData })), 'no per-profile factory is refused');

console.log(`\n${pass} passed, ${fail} failed`);
db.close();
process.exit(fail === 0 ? 0 : 1);

