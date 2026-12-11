/**
 * CONTRACT: TWO sessions, TWO browsers, TWO bridges — and no value ever crosses.
 *
 * This is the property the extension architecture used to guarantee with per-instance ids and
 * per-instance command queues. The browser rewrite keeps the guarantee but moves it: a bridge is
 * CREATED FOR ONE SESSION, bound to it in a closure, and every read goes through the ONE scope
 * resolver (`data/scope.js`) that the panel uses too.
 *
 * Asserted here against the real profile store, the real data controller and the real resolver (only
 * the manifest and the Playwright page are supplied, because they are data):
 *
 *   1. each session reads ITS OWN profile's values, and the other session's value is nowhere;
 *   2. the payload lane and the panel agree, because they are the same resolver;
 *   3. a request naming another session, carrying another document's token, or coming from a url no
 *      manifest page matches is refused — before a value is read;
 *   4. a session whose profile was deleted is refused, never quietly answered from the root;
 *   5. the proxy is a LAUNCH option: a payload may rotate it, and may not set or clear it.
 *
 * Run with: node test/contract/session-bridge.test.js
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

const scratch = mkdtempSync(join(tmpdir(), 'ify-session-bridge-'));
process.env.LOCAL_DATA_DIR = scratch;

const db = await import('../../src/sqlite/index.js');
db.open(join(scratch, 'session-bridge.db'));

const store = await import('../../src/profiles/store.js');
const { createProfilesController } = await import('../../src/profiles/controller.js');
const { createDataController } = await import('../../src/data/index.js');
const { createDataScope } = await import('../../src/data/scope.js');
const { createSessionBridge } = await import('../../src/browser/bridge.js');

const quiet = { info() {}, warn() {}, error() {}, problem() {} };

const MANIFEST = {
  id: 'blsify',
  version: '1.0.0',
  engine: '1.0.0',
  schema: { variables: { account: { email: { type: 'string' }, token: { type: 'string' } } } },
  pages: [{ id: 'IFY-PAGE', target: 'https://example.test/app', match: ['example.test'], script: [] }]
};

const payloads = {
  active: () => ({ ok: true, id: 'blsify', version: '1.0.0', keyId: 'KEY-1', record: { manifest: MANIFEST } })
};
const auth = { status: () => ({ state: 'signed_in', profileId: 'PROF-ACCOUNT' }) };

/** Which session owns a page (tab) — the data controller authorizes a read by its tab. */
const tabSessions = new Map();
const sessionForTab = (tabId) => (Number.isInteger(tabId) ? tabSessions.get(tabId) ?? null : null);
const sessionsData = {
  ownerFor: ({ tabId } = {}) => sessionForTab(tabId),
  activeFor: ({ tabId } = {}) => sessionForTab(tabId),
  localSessionFor: ({ tabId } = {}) => sessionForTab(tabId)
};

const dataForProfile = (profileId) =>
  createDataController({
    payloads,
    storage: store.dataStore(String(profileId)),
    auth,
    sessions: sessionsData,
    log: quiet
  });
const profiles = createProfilesController({ dataForProfile });

// The installation-wide controller (a session with no local profile): the scope's fallback.
const root = dataForProfile('installation-root');


// TWO profiles, with a DIFFERENT value under the same declared path.
const profileA = store.create({ label: 'CAS-01', gmail: 'cas01@gmail.com' }).profile;
const profileB = store.create({ label: 'RAB-01', gmail: 'rab01@gmail.com' }).profile;
check(Boolean(profileA && profileB), 'two local profiles exist');

await profiles.setVariable(profileA.id, { path: 'account.email', value: 'a@example.test' });
await profiles.setVariable(profileA.id, { path: 'account.token', value: 'token-of-A' });
await profiles.setVariable(profileB.id, { path: 'account.email', value: 'b@example.test' });
await profiles.setVariable(profileB.id, { path: 'account.token', value: 'token-of-B' });

// TWO sessions on those profiles, as `automation_sessions` would hold them — each with its own page.
const SESSION_A = 'SESSION-AAAA-AAAA';
const SESSION_B = 'SESSION-BBBB-BBBB';
const sessionRow = (id, profileId, proxyId, url) => ({
  id,
  localProfileId: profileId,
  proxyId,
  url,
  executionId: `EXEC-${id}`,
  state: 'OPEN'
});
const localSessions = new Map([
  [SESSION_A, sessionRow(SESSION_A, profileA.id, 'P-A', 'https://example.test/app')],
  [SESSION_B, sessionRow(SESSION_B, profileB.id, 'P-B', 'https://example.test/app')]
]);

const scope = createDataScope({
  root,
  dataForProfile,
  profileExists: (profileId) => Boolean(store.get(profileId)),
  sessionById: (sessionId) => localSessions.get(sessionId) ?? null,
  sessionByTab: (tabId) => sessionForTab(tabId)
});


/** The bridge for one session, exactly as `app.js` composes it — with the page the request came from. */
const bridgeFor = (sessionId, tabId) => {
  const rotations = [];
  const rotationRequests = [];
  const navigations = [];
  const dispatched = [];
  const token = `token-${sessionId}`;
  const page = { tabId, frameId: 0, url: 'https://example.test/app' };
  tabSessions.set(tabId, localSessions.get(sessionId) ?? null);
  const bridge = createSessionBridge({
    sessionId,
    token,
    executionId: () => `EXEC-${sessionId}`,
    url: () => 'https://example.test/app',
    page: (url) => (String(url).includes('example.test') ? { id: 'IFY-PAGE', match: ['example.test'] } : null),
    dataScope: scope,
    mail: null,
    events: {
      async dispatch(event, context) {
        dispatched.push({ event, context });
        return { ok: true, type: event?.type, delivery: 'local', dispatched: true, forwarded: false };
      }
    },
    sessions: {
      get: (id) => localSessions.get(id) ?? null,
      async rotateProxy(id, options = {}) {
        rotations.push(id);
        rotationRequests.push({ sessionId: id, ...options });
        return { ok: true, sessionId: id, proxyId: 'P-NEXT', previous: null, restart: 'scheduled', resume: 'document_start' };
      },
      async pageNavigation(input) {
        navigations.push(input);
        return { ok: true, skipped: true, reason: 'duplicate' };
      }
    },
    payloads,
    authorized: () => ({ ok: true }),
    ops: {
      cdpCommand: async () => ({ ok: true, data: { ok: true } }),
      cdpSubscribe: async () => ({ ok: true, data: { ok: true } }),
      cdpUnsubscribe: async () => ({ ok: true, data: { ok: true } }),
      cdpEnabled: () => ({ ok: true, data: { ok: true, enabled: true } }),
      upload: async () => ({ ok: true, data: { ok: true } }),
      open: async (url) => ({ ok: true, data: { ok: true, url } }),
      navigate: async (url) => ({ ok: true, data: { ok: true, url } }),
      reload: async () => ({ ok: true, data: { ok: true } })
    },
    log: quiet
  });
  return { bridge, rotations, rotationRequests, dispatched, navigations, token, page };
};

const A = bridgeFor(SESSION_A, 11);
const B = bridgeFor(SESSION_B, 12);

const valueOf = (answer) => {
  if (answer?.value !== undefined) return answer.value;
  const data = answer?.data;
  if (data === null || data === undefined) return undefined;
  return typeof data === 'object' ? data.value : data;
};

const read = (lane, path, overrides = {}) =>
  lane.bridge.request(lane.page, {
    token: lane.token,
    use: 'variables.get',
    payload: { path: `schema.variables.${path}` },
    url: 'https://example.test/app',
    sessionId: lane.bridge.sessionId,
    ...overrides
  });

// ------------------------------------------------------------------ [1] one session, its own values
section(1, 'each session reads its OWN profile, and the other profile’s value is nowhere');

const aEmail = await read(A, 'account.email');
check(aEmail.ok === true, 'session A reads a declared variable', JSON.stringify(aEmail).slice(0, 160));
check(valueOf(aEmail) === 'a@example.test', 'and it is A’s value', JSON.stringify(aEmail).slice(0, 160));

const bEmail = await read(B, 'account.email');
check(bEmail.ok === true, 'session B reads the same path', JSON.stringify(bEmail).slice(0, 160));
check(valueOf(bEmail) === 'b@example.test', 'and it is B’s value', JSON.stringify(bEmail).slice(0, 160));
check(JSON.stringify(bEmail).includes('a@example.test') === false, 'A’s address never appears in B’s answer');

const aToken = await read(A, 'account.token');
check(JSON.stringify(aToken).includes('token-of-A') === true, 'A’s token is A’s');
check(JSON.stringify(aToken).includes('token-of-B') === false, 'and B’s token is not');

// ------------------------------------------------------------------ [2] one resolver, two surfaces
section(2, 'the payload lane and the panel agree, because they are the same resolver');

const storedA = store.dataStore(profileA.id).get('data', null);
check(storedA?.schema?.variables?.account?.email === 'a@example.test', 'the stored value is the one the payload read');
const throughScope = await scope
  .forSession(SESSION_A)
  .controller.get({ path: 'schema.variables.account.email', context: { ...A.page, executionId: `EXEC-${SESSION_A}` } });
check(
  valueOf(throughScope) === valueOf(aEmail),
  'the scope the panel uses returns the same value as the bridge',
  JSON.stringify(throughScope).slice(0, 180)
);

// ------------------------------------------------------------------ [3] refusals before any value
section(3, 'a crossed session, a foreign token and an unmatched url are refused');

const crossed = await read(A, 'account.email', { sessionId: SESSION_B });
check(crossed.ok === false, 'session A naming session B is refused', JSON.stringify(crossed).slice(0, 160));
check(JSON.stringify(crossed).includes('b@example.test') === false, 'and B’s value is not in the refusal either');

const foreignToken = await read(A, 'account.email', { token: B.token });
check(foreignToken.ok === false, 'a request carrying another document’s token is refused', JSON.stringify(foreignToken).slice(0, 160));

// THE ADDRESS IS NOT AN IDENTITY. The same running browser profile, showing another page of the same
// payload, is still THIS session’s frame: its read is served (it used to be refused as "another
// document"). The token, the session id and the page match are what bind the request.
const sameFrameOtherPage = await read(A, 'account.email', { url: 'https://example.test/other-step' });
check(
  sameFrameOtherPage.ok === true && valueOf(sameFrameOtherPage) === 'a@example.test',
  'another address in the SAME frame reads this session’s own value',
  JSON.stringify(sameFrameOtherPage).slice(0, 160)
);
const offManifest = await read(A, 'account.email', { url: 'https://not-in-the-manifest.test/away' });
check(offManifest.ok === false, 'a url no manifest page matches may read nothing', JSON.stringify(offManifest).slice(0, 160));

const unknownUse = await A.bridge.request(A.page,
  {
    token: A.token,
    use: 'variables.set',
    payload: { path: 'account.email', value: 'x' },
    url: 'https://example.test/app',
    sessionId: SESSION_A
  }
);
check(unknownUse.ok === false, 'a use this build does not serve is refused by name', JSON.stringify(unknownUse).slice(0, 160));
check(unknownUse.code === 'unknown_request', 'with `unknown_request`', String(unknownUse.code));


// ------------------------------------------------------------------ [4] a deleted profile
section(4, 'a session whose profile was deleted is refused, never answered from the root');

const profileC = store.create({ label: 'TNG-01', gmail: 'tng01@gmail.com' }).profile;
const SESSION_C = 'SESSION-CCCC-CCCC';
localSessions.set(SESSION_C, sessionRow(SESSION_C, profileC.id, null, 'https://example.test/app'));

const C = bridgeFor(SESSION_C, 13);

const beforeValue = await read(C, 'account.email');
// A DECLARED VALUE NOBODY HAS POPULATED IS NOT AN ERROR — it reads as the empty value of its declared type
// (`''` for a string), which is the contract `src/data/index.js` states at length, so a payload's
// `IFY.variables.get` always resolves with the shape it expects instead of rejecting. The bridge passes the
// resolved value through and nothing else: `empty: true` stays a fact of the data layer.
check(
  beforeValue.ok === true && valueOf(beforeValue) === '',
  'a profile with no value answers the empty value of its declared type',
  JSON.stringify(beforeValue).slice(0, 160)
);

await profiles.setVariable(profileC.id, { path: 'account.email', value: 'c@example.test' });
const withValue = await read(C, 'account.email');
check(valueOf(withValue) === 'c@example.test', 'once it holds a value, its own session reads it', JSON.stringify(withValue).slice(0, 160));

check(profiles.remove(profileC.id).ok === true, 'the profile can be deleted while the session record still names it');
const orphaned = await read(C, 'account.email');
check(orphaned.ok === false, 'the session is now refused', JSON.stringify(orphaned).slice(0, 160));
check(
  (orphaned.code ?? orphaned.error) === 'profile_missing',
  'because its profile is gone',
  String(orphaned.code ?? orphaned.error)
);

// ------------------------------------------------------------------ [5] the proxy is a launch option
section(5, 'a payload rotates through `actions`, and may not set or clear a proxy');

const setProxy = await A.bridge.request(A.page,
  { token: A.token, use: 'proxy.set', payload: { proxyId: 'P-A' }, url: 'https://example.test/app', sessionId: SESSION_A }
);
check(setProxy.ok === false, 'proxy.set is refused', JSON.stringify(setProxy).slice(0, 160));
check(setProxy.code === 'not_supported', 'with `not_supported`', String(setProxy.code));

const clearProxy = await A.bridge.request(A.page,
  { token: A.token, use: 'proxy.clear', payload: {}, url: 'https://example.test/app', sessionId: SESSION_A }
);
check(clearProxy.code === 'not_supported', 'and so is proxy.clear', String(clearProxy.code));

// THE DEDICATED REQUEST IS GONE. A payload that still asks for it is refused BY NAME, so the removal is
// visible instead of being a silent no-op.
const retired = await A.bridge.request(A.page,
  { token: A.token, use: 'proxy.rotate', payload: {}, url: 'https://example.test/app', sessionId: SESSION_A }
);
check(retired.ok === false, 'proxy.rotate is no longer a request this bridge serves', JSON.stringify(retired).slice(0, 160));
check(retired.code === 'unknown_request', 'with `unknown_request`', String(retired.code));
check(A.rotations.length === 0, 'and it never reached the session manager', JSON.stringify(A.rotations));

// THE REPLACEMENT: one `actions` event, through the SAME `event.send` every other event uses.
const rotating = await A.bridge.request(A.page, {
  token: A.token,
  use: 'event.send',
  payload: {
    type: 'actions',
    name: null,
    data: { lan: 'proxy', action: 'rotation', data: { reason: 'portal_blocked' } }
  },
  url: 'https://example.test/app',
  sessionId: SESSION_A
});
check(rotating.ok === true, 'an `actions` event is served', JSON.stringify(rotating).slice(0, 160));

const sent = A.dispatched.at(-1) ?? {};
check(sent.event?.type === 'actions', 'it reaches the dispatcher as an `actions` event', JSON.stringify(sent.event?.type));
check(sent.event?.data?.lan === 'proxy', 'carrying the class the payload named', JSON.stringify(sent.event?.data));
check(sent.event?.data?.action === 'rotation', 'and the action under it');
check(sent.event?.data?.data?.reason === 'portal_blocked', 'with the payload’s own data untouched');
check(sent.context?.sessionId === SESSION_A, 'under the bridge’s OWN session, never one the payload chose', String(sent.context?.sessionId));
check(Number.isInteger(sent.context?.tabId), 'with the frame the run is recorded under', String(sent.context?.tabId));
check(B.dispatched.filter((entry) => entry.event?.type === 'actions').length === 0, 'and B’s document sent nothing');

// ------------------------------------------------------------------ [6] browser ops belong to the lane
section(6, 'browser operations go to the session’s own runtime');

const enabled = await A.bridge.request(A.page,
  { token: A.token, use: 'cdp.enabled', payload: {}, url: 'https://example.test/app', sessionId: SESSION_A }
);
check(enabled.ok === true && enabled.data?.enabled === true, 'cdp.enabled reaches the lane', JSON.stringify(enabled).slice(0, 160));

const reported = await A.bridge.request(A.page,
  {
    token: A.token,
    use: 'navigation.report',
    payload: { url: 'https://example.test/next' },
    url: 'https://example.test/next',
    sessionId: SESSION_A
  }
);
check(reported.ok === true, 'a navigation report is accepted', JSON.stringify(reported).slice(0, 160));
check(A.navigations.length === 1, 'and recorded once', JSON.stringify(A.navigations));

console.log(`\n${pass} passed, ${fail} failed`);
db.close();
rmSync(scratch, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
