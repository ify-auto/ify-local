/**
 * Unit test: the frontend authentication lifecycle (`public/js/core/auth.js`).
 *
 * No DOM and no HTTP: the module's only dependency is the API client, which is a programmable fake
 * here. What is verified is the part a browser test cannot pin down — the ORDER of states, what a
 * refused key does versus an unreachable server, that a duplicate submit cannot race, and that a late
 * answer cannot resurrect a session the user ended.
 *
 * Run with: node test/unit/frontend-auth.test.js
 */

import { ApiError, NetworkError } from '../../public/js/core/api.js';
import { AUTH_STATES, createAuthController, classifyAccount } from '../../public/js/core/auth.js';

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

/** A programmable API client: each route answers from a queue, and every call is recorded. */
function fakeApi(routes = {}) {
  const calls = [];
  const answer = async (method, path, body) => {
    calls.push({ method, path, body });
    const handler = routes[`${method} ${path}`];
    if (!handler) throw new Error(`unexpected request ${method} ${path}`);
    return typeof handler === 'function' ? handler(body) : handler;
  };
  return {
    calls,
    get: (path) => answer('GET', path),
    post: (path, body) => answer('POST', path, body),
    count: (path) => calls.filter((entry) => entry.path === path).length
  };
}

const signedIn = (profileId = 'PROF-1') => ({ ok: true, account: { state: 'signed_in', connection: 'connected', profileId } });
const noKey = () => ({ ok: true, account: { state: 'signed_out', connection: 'unknown' }, savedKey: { saved: false, at: null, problem: null } });
const savedKey = (extra = {}) => ({
  ok: true,
  account: { state: 'signed_in', connection: 'connected', profileId: 'PROF-1' },
  savedKey: { saved: true, at: '2026-10-30T00:00:00.000Z', problem: null },
  ...extra
});

// ------------------------------------------------------------------ [1] first launch
section(1, 'a first launch shows Login without asking the server');

const firstApi = fakeApi({ 'GET /api/auth': noKey });
const first = createAuthController({ api: firstApi });
check(first.state === AUTH_STATES.initializing, 'the controller starts by initializing');
const firstSnapshot = await first.restore();
check(firstSnapshot.state === AUTH_STATES.unauthenticated, 'no saved key lands on Login', firstSnapshot.state);
check(firstApi.count('/api/auth/refresh') === 0, 'and NOTHING is asked of the main server');
check(first.pending === false, 'no decision is left pending');

// ------------------------------------------------------------------- [2] ordering
section(2, 'access is granted only after the server answers');

let release = null;
const slowApi = fakeApi({
  'GET /api/auth': savedKey,
  'POST /api/auth/refresh': () => new Promise((resolve) => {
    release = () => resolve(signedIn());
  })
});
const slow = createAuthController({ api: slowApi });
const restoring = slow.restore();
await new Promise((resolve) => setTimeout(resolve, 0));
check(slow.state === AUTH_STATES.initializing, 'while the saved key is being validated the state is still initializing');
check(slow.pending === true, 'so the shell must stay closed (pending)');
release();
const restored = await restoring;
check(restored.state === AUTH_STATES.authenticated, 'and only the server answer authenticates', restored.state);
check(slowApi.count('/api/auth/refresh') === 1, 'the saved key WAS validated against the main server');

// --------------------------------------------------------------------- [3] login
section(3, 'sign-in: trimmed input, one request, and the server decides');

const loginApi = fakeApi({ 'GET /api/auth': noKey, 'POST /api/auth/session': signedIn('PROF-9') });
const login = createAuthController({ api: loginApi });
await login.restore();
const loggedIn = await login.login('   BLS-KEY-WITH-SPACES   ');
check(loginApi.calls.at(-1).body.key === 'BLS-KEY-WITH-SPACES', 'the key is trimmed, and otherwise untouched');
check(loggedIn.state === AUTH_STATES.authenticated, 'an accepted key authenticates', loggedIn.state);
check(loggedIn.savedKey.saved === true, 'and the surface is told a key is now saved');
check(Object.keys(loginApi.calls.at(-1).body).length === 1, 'the request carries the key and nothing else');

// A refused key: the server message is the one shown, and the key is not echoed.
const refuseApi = fakeApi({
  'GET /api/auth': noKey,
  'POST /api/auth/session': {
    ok: true,
    account: {
      state: 'invalid_key',
      connection: 'connected',
      profileId: null,
      lastError: { code: 'unknown_key', message: 'the access key is not recognised', at: null }
    }
  }
});
const refused = createAuthController({ api: refuseApi });
await refused.restore();
const refusedSnapshot = await refused.login('BLS-WRONG');
check(refusedSnapshot.state === AUTH_STATES.unauthenticated, 'a refused key returns to Login', refusedSnapshot.state);
check(refusedSnapshot.reason?.code === 'unknown_key', 'with the server code', refusedSnapshot.reason?.code);
check(refusedSnapshot.reason?.message === 'the access key is not recognised', 'and its message');
check(!JSON.stringify(refusedSnapshot).includes('BLS-WRONG'), 'the key is never echoed in the state');

// An empty key never leaves the browser.
const emptyApi = fakeApi({ 'GET /api/auth': noKey });
const empty = createAuthController({ api: emptyApi });
await empty.restore();
const emptySnapshot = await empty.login('   ');
check(emptySnapshot.state === AUTH_STATES.unauthenticated, 'an empty key stays on Login');
check(emptySnapshot.reason?.code === 'key_required', 'with a local, actionable reason', emptySnapshot.reason?.code);
check(emptyApi.count('/api/auth/session') === 0, 'and no request is made');

// ------------------------------------------------------------- [4] temporary failures
section(4, "an unreachable server is not a rejection");

const offlineApi = fakeApi({
  "GET /api/auth": savedKey,
  "POST /api/auth/refresh": () => {
    throw new NetworkError({ method: "POST", path: "/api/auth/refresh", message: "the local runtime did not answer" });
  }
});
const offline = createAuthController({ api: offlineApi });
const offlineSnapshot = await offline.restore();
check(offlineSnapshot.state === AUTH_STATES.offline, "a transport failure is its own state", offlineSnapshot.state);
check(offlineSnapshot.savedKey.saved === true, "and the saved key is KEPT");
check(offlineSnapshot.reason?.code === "unreachable", "with a reason the user can act on", offlineSnapshot.reason?.code);
check(offlineApi.count("/api/auth/logout") === 0, "nothing is cleared on a network failure");

// Retry, once the server answers again, uses the SAME contract.
let attempts = 0;
const recoveringApi = fakeApi({
  "GET /api/auth": savedKey,
  "POST /api/auth/refresh": () => {
    attempts += 1;
    if (attempts === 1) {
      throw new NetworkError({ method: "POST", path: "/api/auth/refresh", message: "the local runtime did not answer" });
    }
    return signedIn();
  }
});
const recovering = createAuthController({ api: recoveringApi });
check((await recovering.restore()).state === AUTH_STATES.offline, "the first attempt fails");
check((await recovering.retry()).state === AUTH_STATES.authenticated, "and Retry recovers through the same path");
check(recoveringApi.count("/api/auth/refresh") === 2, "with one more validation attempt, not a loop");

// A device block is temporary too — it must not be reported as a rejected key.
const deviceApi = fakeApi({
  "GET /api/auth": savedKey,
  "POST /api/auth/refresh": {
    ok: true,
    account: { state: "signed_in", connection: "disconnected", profileId: "PROF-1", lastError: { code: "device_identification_failed", message: "the Windows machine identifier could not be read" } }
  }
});
const deviceSnapshot = await createAuthController({ api: deviceApi }).restore();
check(deviceSnapshot.state === AUTH_STATES.offline, "an unidentified device blocks access as offline", deviceSnapshot.state);
check(deviceSnapshot.savedKey.saved === true, "and keeps the saved key");

// ------------------------------------------------------------------ [5] duplicates
section(5, "a duplicate submission cannot race");

let resolveLogin = null;
const raceApi = fakeApi({
  "GET /api/auth": noKey,
  "POST /api/auth/session": () => new Promise((resolve) => {
    resolveLogin = () => resolve(signedIn());
  })
});
const racer = createAuthController({ api: raceApi });
await racer.restore();
const firstSubmit = racer.login("BLS-FIRST");
await new Promise((resolve) => setTimeout(resolve, 0));
check(racer.state === AUTH_STATES.authenticating, "the first submit is in flight");
const secondSubmit = await racer.login("BLS-SECOND");
check(secondSubmit.state === AUTH_STATES.authenticating, "a second submit is refused while one is pending");
check(raceApi.count("/api/auth/session") === 1, "so only ONE request is made");
resolveLogin();
check((await firstSubmit).state === AUTH_STATES.authenticated, "and the first answer is the one applied");

// ------------------------------------------------------- [6] sign-out and staleness
section(6, "sign-out clears, and a late answer cannot undo it");

let resolveLate = null;
const lateApi = fakeApi({
  "GET /api/auth": noKey,
  "POST /api/auth/session": () => new Promise((resolve) => {
    resolveLate = () => resolve(signedIn());
  }),
  "POST /api/auth/logout": { ok: true }
});
const late = createAuthController({ api: lateApi });
await late.restore();
const pending = late.login("BLS-SLOW");
await new Promise((resolve) => setTimeout(resolve, 0));
const out = await late.signOut();
check(out.ok === true, "sign-out is accepted");
check(late.state === AUTH_STATES.unauthenticated, "and the state is unauthenticated immediately");
check(late.savedKey.saved === false, "with the saved key marked gone");
resolveLate();
const afterLate = await pending;
check(afterLate.state === AUTH_STATES.unauthenticated, "a login answer arriving AFTER sign-out is DISCARDED", afterLate.state);
check(late.state === AUTH_STATES.unauthenticated, "so the signed-out session is not restored");

// ----------------------------------------------------------- [7] unknown answers
section(7, "an unexpected server answer does not authenticate");

check(classifyAccount({ state: "account_error", lastError: { code: "profile_limit", message: "too many profiles" } }).state === AUTH_STATES.unauthenticated, "a limit refusal is a refusal");
check(classifyAccount({ state: "signed_in", connection: "disconnected", lastError: { code: "unreachable" } }).state === AUTH_STATES.offline, "a disconnect with a signed-in record is offline, not access");
check(classifyAccount(null).state === AUTH_STATES.unauthenticated, "an empty answer is not access");

const malformedApi = fakeApi({ "GET /api/auth": noKey, "POST /api/auth/session": { ok: true, account: { state: "account_error", connection: "disconnected", lastError: { code: "malformed", message: "the server response does not match the known contract" } } } });
const malformed = createAuthController({ api: malformedApi });
await malformed.restore();
const malformedSnapshot = await malformed.login("BLS-KEY");
check(malformedSnapshot.state === AUTH_STATES.unauthenticated, "a malformed response never authenticates");
check(malformedSnapshot.reason?.message.includes("does not match"), "and says so", malformedSnapshot.reason?.message);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
