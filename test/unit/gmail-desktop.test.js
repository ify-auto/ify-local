/**
 * Unit test: Google DESKTOP OAuth — the contract, the loopback listener and the controller.
 *
 * WHAT IS MOCKED: Google itself. `fetch` is a stub that answers the token endpoint, the revoke endpoint
 * and the Gmail API, so the protocol is exercised end to end with no client id, mailbox or network.
 * SQLite is real (`:memory:`) and the key file is real, in a temporary directory.
 *
 * WHAT IS NOT MOCKED: THE HTTP CALLBACK. Every authorization here binds a real listening socket on
 * `127.0.0.1`, and every callback is a real request to the port the operating system assigned — that is
 * the property this file exists to prove. It also proves what the listener REFUSES: a wrong path, a
 * wrong state, a second delivery, a stale port.
 *
 * Run with: node test/unit/gmail-desktop.test.js
 */

import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const quiet = { info() {}, warn() {}, problem() {}, error() {} };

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

const scratch = mkdtempSync(join(tmpdir(), 'ify-gmail-desktop-'));
process.env.LOCAL_DATA_DIR = scratch;

const db = await import('../../src/sqlite/index.js');
db.open(':memory:');

const settings = await import('../../src/config/settings.js');
const agency = await import('../../src/gmail/agency.js');
const oauthModule = await import('../../src/gmail/oauth.js');
const loopbackModule = await import('../../src/gmail/loopback.js');
const gmailStoreModule = await import('../../src/gmail/store.js');
const controllerModule = await import('../../src/gmail/controller.js');
const { createGmailApi } = await import('../../src/gmail/api.js');

const {
  CALLBACK_PATH,
  GMAIL_SCOPE,
  GOOGLE_OAUTH_CONTRACT,
  classifyTokenFailure,
  createGoogleOAuth,
  createPkce,
  createState,
  isLoopbackRedirect,
  safeDescription,
  safeEqual
} = oauthModule;
const { createLoopbackCallback, AUTHORIZATION_TIMEOUT_MS } = loopbackModule;
const { createGmailStore } = gmailStoreModule;
const { createGmailController } = controllerModule;

/** A GET to one URL, never throwing: the answer (or the failure) is the result. */
async function get(url) {
  try {
    const response = await fetch(url);
    const body = await response.text();
    return { ok: true, status: response.status, body, error: null };
  } catch (error) {
    return { ok: false, status: 0, body: '', error: error?.cause?.code ?? error?.code ?? 'unreachable' };
  }
}

/** The token/API stub. It records EVERY request body, which is how a secret can be proven absent. */
function stubGoogle({ expiresIn = 3600 } = {}) {
  const calls = [];
  const fetchImpl = async (target, options = {}) => {
    const url = String(target);
    const body = String(options.body ?? '');
    const params = new URLSearchParams(body);
    calls.push({ url, method: options.method ?? 'GET', body, params });

    if (url.includes('/token')) {
      const grant = params.get('grant_type');
      if (grant === 'authorization_code') {
        if (params.get('code') !== 'good-code') {
          return { ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) };
        }
        if (!params.get('redirect_uri') || !params.get('code_verifier')) {
          return { ok: false, status: 400, json: async () => ({ error: 'invalid_request' }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            access_token: 'access-1',
            refresh_token: 'refresh-1',
            expires_in: expiresIn,
            scope: GMAIL_SCOPE,
            token_type: 'Bearer'
          })
        };
      }
      if (grant === 'refresh_token') {
        if (params.get('refresh_token') !== 'refresh-1') {
          return { ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: 'access-1-refreshed', expires_in: expiresIn, scope: GMAIL_SCOPE })
        };
      }
      return { ok: false, status: 400, json: async () => ({ error: 'unsupported_grant_type' }) };
    }

    if (url.includes('/revoke')) return { ok: true, status: 200, json: async () => ({}) };
    if (url.includes('/gmail/v1/users/me/profile')) {
      return { ok: true, status: 200, json: async () => ({ emailAddress: 'person@example.test' }) };
    }
    if (url.includes('/gmail/v1/users/me/messages')) {
      return { ok: true, status: 200, json: async () => ({ messages: [], resultSizeEstimate: 0 }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { calls, fetchImpl };
}

const google = stubGoogle();
const keyFile = join(scratch, 'gmail.key');

/** A REAL profile row, because the store is keyed by one the same way production keys it. */
const profilesStore = await import('../../src/profiles/store.js');
const owner = profilesStore.create({ label: 'Owner', gmail: 'owner@gmail.com' }).profile;
// ------------------------------------------------------------------ [1] the contract and the configuration
section(1, 'a Desktop client id AND its secret; Google requires both at the token endpoint');

check(GOOGLE_OAUTH_CONTRACT.provider === 'google', 'the contract says provider google');
check(GOOGLE_OAUTH_CONTRACT.type === 'desktop', 'and type desktop — there is no Web mode');
check(GOOGLE_OAUTH_CONTRACT.pkce === 'S256', 'PKCE S256 is part of the contract');
check(GOOGLE_OAUTH_CONTRACT.access_type === 'offline', 'offline access is part of the contract');
check(
  GOOGLE_OAUTH_CONTRACT.scope.length === 1 && GOOGLE_OAUTH_CONTRACT.scope[0] === GMAIL_SCOPE,
  'and exactly one scope: gmail.readonly'
);
check(AUTHORIZATION_TIMEOUT_MS > 0 && AUTHORIZATION_TIMEOUT_MS <= 15 * 60 * 1000, 'the attempt has a bounded lifetime');

const empty = agency.agencyOAuth();
check(empty.configured === false && empty.clientId === null, 'nothing is configured at first');
check(empty.type === 'desktop' && empty.provider === 'google', 'and the snapshot still states the contract');
check(agency.credentials() === null, 'there is no credential to hand to the OAuth client');
check(agency.saveAgencyOAuth({}).error === 'client_id_required', 'an empty client id is refused');
check(agency.saveAgencyOAuth({ clientId: 'has a space' }).error === 'client_id_invalid', 'a malformed client id is refused');
check(
  agency.saveAgencyOAuth({ clientId: 'desktop.apps.googleusercontent.com', clientSecret: 'has a space' }).error ===
    'client_secret_invalid',
  'a malformed client secret is refused'
);

const idOnly = agency.saveAgencyOAuth({ clientId: 'desktop.apps.googleusercontent.com' });
check(idOnly.ok === true && idOnly.changed === 'new', 'a Desktop client id saves on its own');
check(idOnly.agency.configured === true, 'and the application reports itself configured');
check(idOnly.agency.secretStored === false, 'with no secret stored');
check(idOnly.agency.problem === 'client_secret_missing', 'which is REPORTED, because the token exchange needs it');
check(idOnly.agency.fingerprint === agency.fingerprintOf('desktop.apps.googleusercontent.com'), 'with a stable fingerprint');

const withSecret = agency.saveAgencyOAuth({
  clientId: 'desktop.apps.googleusercontent.com',
  clientSecret: 'desktop-secret-1'
});
check(withSecret.ok === true && withSecret.secretChanged === true, 'the Desktop secret saves beside the id');
check(withSecret.agency.secretStored === true && withSecret.agency.problem === null, 'and the configuration is complete');

const snapshot = JSON.stringify(agency.agencyOAuth());
check(!snapshot.includes('desktop-secret-1'), 'the secret VALUE is NOT part of the readable snapshot');
check(snapshot.includes('"secretStored":true'), 'which reports only that one is stored');
check(snapshot.includes('"type":"desktop"'), 'and the application type');
check(!JSON.stringify(withSecret).includes('desktop-secret-1'), 'and no answer echoes it back');
check(agency.credentials()?.clientSecret === 'desktop-secret-1', 'the provider can read it');

const unchanged = agency.saveAgencyOAuth({ clientId: 'desktop.apps.googleusercontent.com' });
check(unchanged.ok === true && unchanged.changed === 'none', 'saving the same client id changes nothing');
check(unchanged.agency.secretStored === true, 'and keeps the stored secret');

const changed = agency.saveAgencyOAuth({ clientId: 'another-desktop.apps.googleusercontent.com' });
check(changed.changed === 'client_id', 'a different client id is reported as an application change');
check(changed.agency.fingerprint !== withSecret.agency.fingerprint, 'and the fingerprint changes with it');
check(changed.agency.secretStored === false, 'a DIFFERENT client does not inherit the previous secret');

// The rest of this file works against a COMPLETE Desktop configuration.
agency.saveAgencyOAuth({ clientId: 'desktop.apps.googleusercontent.com', clientSecret: 'desktop-secret-1' });
check(agency.credentials()?.clientSecret === 'desktop-secret-1', 'a complete configuration is in force');

// -------------------------------------------------------- [2] PKCE, state and the authorization URL
section(2, 'PKCE S256, the state, and a URL bound to a loopback callback');

const pkce = createPkce();
check(/^[A-Za-z0-9_-]{43,}$/.test(pkce.verifier), 'the verifier is base64url and long enough');
check(/^[A-Za-z0-9_-]{43}$/.test(pkce.challenge), 'the challenge is a base64url SHA-256 digest');
check(pkce.method === 'S256', 'the method is S256');
check(createPkce().verifier !== pkce.verifier, 'every attempt gets its own verifier');
const state = createState();
check(/^[A-Za-z0-9_-]{43}$/.test(state), 'the state is unguessable and URL-safe');
check(safeEqual(state, state) === true && safeEqual(state, createState()) === false, 'states compare exactly');

check(isLoopbackRedirect('http://127.0.0.1:52111/callback') === true, 'the loopback callback is recognised');
check(isLoopbackRedirect('http://0.0.0.0:52111/callback') === false, 'a wildcard bind is not a callback');
check(isLoopbackRedirect('http://localhost:52111/callback') === false, 'a name is not the loopback address');
check(isLoopbackRedirect('https://127.0.0.1:52111/callback') === false, 'the callback is http, on loopback');
check(isLoopbackRedirect('http://127.0.0.1:52111/other') === false, 'the path is exact');
check(isLoopbackRedirect('http://127.0.0.1:52111/callback?x=1') === false, 'no query is allowed in the URI itself');

const client = createGoogleOAuth({ clientId: 'desktop.apps.googleusercontent.com' });
check(client.isConfigured() === true, 'a client id alone configures the flow');

const noRedirect = client.buildAuthorizationUrl({ state, codeChallenge: pkce.challenge });
check(noRedirect.error === 'invalid_redirect_uri', 'building a URL without a loopback callback is refused');

const built = client.buildAuthorizationUrl({
  state,
  codeChallenge: pkce.challenge,
  redirectUri: 'http://127.0.0.1:52111/callback',
  loginHint: 'person@example.test'
});
const authUrl = new URL(built.url);
check(built.ok === true, 'the authorization URL is built');
check(authUrl.searchParams.get('client_id') === 'desktop.apps.googleusercontent.com', 'it names the agency client');
check(authUrl.searchParams.get('redirect_uri') === 'http://127.0.0.1:52111/callback', 'and the attempt callback');
check(authUrl.searchParams.get('response_type') === 'code', 'the response is a code');
check(authUrl.searchParams.get('scope') === GMAIL_SCOPE, 'ONLY gmail.readonly is requested');
check(authUrl.searchParams.get('access_type') === 'offline', 'offline access is requested');
check(authUrl.searchParams.get('code_challenge') === pkce.challenge, 'the PKCE challenge travels');
check(authUrl.searchParams.get('code_challenge_method') === 'S256', 'with method S256');
check(authUrl.searchParams.get('state') === state, 'and the state travels');
check(authUrl.searchParams.get('client_secret') === null, 'no client secret is ever sent');

// --------------------------------------------------------------------------- [3] the loopback listener
section(3, 'the listener: an OS-chosen port on 127.0.0.1, one path, one use, always closed');

let completions = 0;
let releaseFirst = null;
const firstGate = new Promise((resolve) => {
  releaseFirst = resolve;
});
const attemptState = createState();

const listener = createLoopbackCallback({
  expectedState: attemptState,
  timeoutMs: 5000,
  log: quiet,
  onCallback: async ({ code, state: echoed }) => {
    completions += 1;
    check(echoed === attemptState, 'the handler receives the attempt state that was matched');
    check(code === 'good-code', 'and the authorization code');
    // Hold the FIRST delivery open so a second one can genuinely arrive while it is in flight.
    if (completions === 1) await firstGate;
    return { ok: true, email: 'person@example.test' };
  }
});

const started = await listener.listen();
check(started.ok === true, 'the listener starts');
const assignedPort = Number(new URL(started.redirectUri).port);
check(Number.isInteger(assignedPort) && assignedPort > 0, 'the operating system assigned a real port', String(assignedPort));
check(
  started.redirectUri === `http://127.0.0.1:${assignedPort}${CALLBACK_PATH}`,
  'the redirect URI is exactly http://127.0.0.1:<port>/callback'
);
check(listener.address()?.address === '127.0.0.1', 'the socket is bound to 127.0.0.1 only', String(listener.address()?.address));

const wrongPath = await get(`http://127.0.0.1:${assignedPort}/api/gmail/callback?code=good-code&state=${attemptState}`);
check(wrongPath.status === 404, 'a request to any other path is refused');
check(listener.hasConsumed() === false, 'and it does not consume the attempt');

const foreignState = await get(`${started.redirectUri}?code=good-code&state=${createState()}`);
check(foreignState.status === 400, 'a callback carrying another state is refused');
check(completions === 0 && listener.hasConsumed() === false, 'the handler never ran, and the attempt survives');

// A SECOND concurrent attempt gets its own port: the two can never see each other's callback.
const second = createLoopbackCallback({
  expectedState: createState(),
  timeoutMs: 60,
  log: quiet,
  onCallback: async () => ({ ok: true })
});
const secondStart = await second.listen();
check(secondStart.ok === true, 'a second attempt listens at the same time');
check(secondStart.port !== assignedPort, 'on a DIFFERENT port', `${secondStart.port} vs ${assignedPort}`);
const secondOutcome = await second.waitForOutcome();
check(secondOutcome.error === 'authorization_timeout', 'and it gives up on its own timeout');
check((await get(secondStart.redirectUri)).ok === false, 'freeing its port');

// The first attempt is still waiting: the second one's timeout did not touch it.
check(listener.isListening() === true, 'the first attempt is untouched by the second');
check(listener.hasConsumed() === false, 'and still unconsumed');


const url = `${started.redirectUri}?code=good-code&state=${attemptState}`;
const firstDelivery = get(url);
for (let i = 0; i < 200 && completions === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
check(completions === 1, 'the correct callback reaches the handler', String(completions));

const secondDelivery = await get(url);
check(secondDelivery.status === 409, 'a duplicate delivery is refused as already used');
check(completions === 1, 'and is NOT processed a second time');

releaseFirst();
const first = await firstDelivery;
check(first.status === 200, 'the first delivery is answered with 200');
check(/connected/i.test(first.body), 'with a page the operator can read');
check(listener.outcome()?.email === 'person@example.test', 'and the outcome is the handler result');
check((await get(url)).ok === false, 'the port is released once the attempt is settled');

// A callback that Google refuses (a denial) still ends the attempt, with the reason reported.
const deniedState = createState();
const denied = createLoopbackCallback({ expectedState: deniedState, timeoutMs: 5000, log: quiet, onCallback: async () => ({ ok: true }) });
const deniedStart = await denied.listen();
const denial = await get(`${deniedStart.redirectUri}?error=access_denied&state=${deniedState}`);
check(denial.status === 400, 'an authorization denial is answered as a failure');
check(denied.outcome()?.error === 'authorization_denied', 'and reported as authorization_denied');
check(denied.outcome().reason === 'access_denied', "with Google's own reason");
check((await get(deniedStart.redirectUri)).ok === false, 'and the port is freed');

// Cancellation frees the port without an outcome ever arriving.
const cancelledState = createState();
const cancelled = createLoopbackCallback({ expectedState: cancelledState, timeoutMs: 5000, log: quiet, onCallback: async () => ({ ok: true }) });
const cancelledStart = await cancelled.listen();
await cancelled.close();
check(cancelled.outcome()?.error === 'authorization_cancelled', 'closing an attempt reports a cancellation');
check((await get(cancelledStart.redirectUri)).ok === false, 'and the port is released');

// Another local service already holds a port: the OS hands this attempt a different one.
const decoy = createServer((req, res) => res.end('decoy'));
const decoyPort = await new Promise((resolve) => {
  decoy.listen(0, '127.0.0.1', () => resolve(decoy.address().port));
});
const neighbourState = createState();
const neighbour = createLoopbackCallback({
  expectedState: neighbourState,
  timeoutMs: 5000,
  log: quiet,
  onCallback: async () => ({ ok: true, email: 'n@example.test' })
});
const neighbourStart = await neighbour.listen();
check(neighbourStart.port !== decoyPort, 'an occupied localhost port is never chosen', `${neighbourStart.port} vs ${decoyPort}`);
const neighbourCallback = await get(`${neighbourStart.redirectUri}?code=good-code&state=${neighbourState}`);
check(neighbourCallback.status === 200, 'and the flow still completes beside it');
check(decoy.listening === true, 'without disturbing the other service');
await new Promise((resolve) => decoy.close(resolve));

// ------------------------------------------------------------------- [4] the controller, end to end
section(4, 'one profile connects through its own listener; the exchange sends no secret');

const store = createGmailStore({ profileId: owner.id, file: keyFile });
const controller = createGmailController({
  oauth: createGoogleOAuth({ credentials: () => agency.credentials(), fetchImpl: google.fetchImpl }),
  store,
  clientFingerprint: () => agency.agencyOAuth().fingerprint,
  apiFactory: (options) => createGmailApi({ ...options, fetchImpl: google.fetchImpl }),
  log: quiet
});

check(controller.profileId === owner.id, 'the controller is bound to ONE profile');
check(controller.status().configured === true, 'the profile reports the flow as configured');
check(controller.status().connected === false, 'and nothing is connected yet');

const begin = await controller.beginAuthorization({ loginHint: 'owner@gmail.com' });
check(begin.ok === true && typeof begin.url === 'string', 'an authorization starts and returns a URL');
check(controller.status().pending === 1, 'the attempt is counted');
const carriedRedirect = new URL(begin.url).searchParams.get('redirect_uri');
check(carriedRedirect === begin.redirectUri, 'the URL carries EXACTLY the listener callback');
check(new URL(begin.redirectUri).port !== '4319', 'and the port is not the cPanel port');

const connected = await get(`${begin.redirectUri}?code=good-code&state=${begin.state}`);
check(connected.status === 200, 'the callback connects the mailbox');
check(controller.status().connected === true, 'the connection is recorded');
check(controller.status().email === 'person@example.test', 'with the address the mailbox reported');
check(controller.status().scope === GMAIL_SCOPE, 'and the granted scope');
check(controller.status().pending === 0, 'and the attempt is no longer pending');

const exchange = google.calls.filter((call) => call.params.get('grant_type') === 'authorization_code').pop();
check(exchange.params.get('client_id') === agency.credentials().clientId, 'the exchange names the agency client');
check(exchange.params.get('redirect_uri') === begin.redirectUri, 'and the SAME callback the request used');
check((exchange.params.get('code_verifier') ?? '').length >= 43, 'with the attempt PKCE verifier');
check(exchange.params.get('client_secret') === 'desktop-secret-1', "and the Desktop client's secret, which Google requires");
check(exchange.params.get('grant_type') === 'authorization_code', 'the grant is authorization_code');

const replay = await get(`${begin.redirectUri}?code=good-code&state=${begin.state}`);
check(replay.ok === false, 'the port is closed: a replay reaches nothing', replay.error);


const again = await controller.beginAuthorization({ loginHint: 'other@example.test' });
const foreign = await get(`${again.redirectUri}?code=good-code&state=${createState()}`);
check(foreign.status === 400, 'a state that was never issued is refused');
check(controller.status().pending === 1, 'and the live attempt is NOT consumed by it');
const completed = await get(`${again.redirectUri}?code=good-code&state=${again.state}`);
check(completed.status === 200, 'so its own callback still completes');

// A code Google refuses: reported, and NOTHING is stored.
store.clear();
const failing = await controller.beginAuthorization({});
const refused = await get(`${failing.redirectUri}?code=wrong-code&state=${failing.state}`);
check(refused.status === 400, 'a code Google refuses is answered as a failure');
check(controller.status().connected === false, 'and no connection is stored');

// A denial from the consent screen.
const deniedFlow = await controller.beginAuthorization({});
const deniedAnswer = await get(`${deniedFlow.redirectUri}?error=access_denied&state=${deniedFlow.state}`);
check(deniedAnswer.status === 400, 'a denial is answered as a failure');
check(controller.status().connected === false, 'and stores nothing');

// Two attempts on ONE profile: their own ports, their own states, both completable.
const attemptA = await controller.beginAuthorization({});
const attemptB = await controller.beginAuthorization({});
check(attemptA.redirectUri !== attemptB.redirectUri, 'concurrent attempts get different ports');
check(attemptA.state !== attemptB.state, 'and different states');
const secondDone = await get(`${attemptB.redirectUri}?code=good-code&state=${attemptB.state}`);
check(secondDone.status === 200 && controller.status().connected === true, 'one attempt completes on its own listener');
const staleOnSecond = await get(`${attemptA.redirectUri}?code=good-code&state=${attemptB.state}`);
check(staleOnSecond.status === 400, "and a state from one attempt is refused at another's port");
const firstDone = await get(`${attemptA.redirectUri}?code=good-code&state=${attemptA.state}`);
check(firstDone.status === 200, 'the other attempt completes separately');

// A timeout releases the port and leaves nothing pending.
const quick = createGmailController({
  oauth: createGoogleOAuth({ credentials: () => agency.credentials(), fetchImpl: google.fetchImpl }),
  store,
  apiFactory: (options) => createGmailApi({ ...options, fetchImpl: google.fetchImpl }),
  timeoutMs: 80,
  log: quiet
});
const quickBegin = await quick.beginAuthorization({});
check(quickBegin.ok === true, 'a short-timeout attempt starts');
const quickOutcome = await quick.authorizationOutcome({ state: quickBegin.state });
check(quickOutcome?.error === 'authorization_timeout', 'and it times out', JSON.stringify(quickOutcome));
check(quick.status().pending === 0, 'with nothing left pending');
check((await get(`${quickBegin.redirectUri}?code=good-code&state=${quickBegin.state}`)).ok === false, 'and the port released');

// A listener that cannot start is an ERROR with no URL: the browser must not be opened for it.
const broken = createGmailController({
  oauth: createGoogleOAuth({ credentials: () => agency.credentials(), fetchImpl: google.fetchImpl }),
  store,
  loopbackFactory: () => ({
    listen: async () => ({
      ok: false,
      error: 'authorization_listener_failed',
      message: 'no local port could be reserved; free one and try again',
      cause: 'EADDRINUSE'
    }),
    close: async () => ({ ok: true }),
    waitForOutcome: () => Promise.resolve(null)
  }),
  log: quiet
});
const brokenStart = await broken.beginAuthorization({});
check(brokenStart.ok === false && brokenStart.error === 'authorization_listener_failed', 'a listener that cannot start is an error');
check(brokenStart.url === undefined, 'with NO URL: there would be nowhere for Google to answer');
check(/port/i.test(brokenStart.message ?? ''), 'and an actionable message', brokenStart.message);

// Disconnect cancels a waiting attempt: no callback may attach tokens afterwards.
store.clear();
const pendingAttempt = await controller.beginAuthorization({});
await controller.disconnect();
check(controller.status().pending === 0, 'disconnecting cancels the waiting attempt');
check((await get(`${pendingAttempt.redirectUri}?code=good-code&state=${pendingAttempt.state}`)).ok === false, 'and closes its port');


// ------------------------------------------- [5] the configuration migration, and what it preserves
section(5, 'a stored Web configuration is REPLACED — never reinterpreted — and authorizations survive');

store.save({
  email: 'person@example.test',
  scope: GMAIL_SCOPE,
  tokens: { accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: null },
  expiresAt: null,
  fingerprint: agency.agencyOAuth().fingerprint
});

settings.write('agencyOAuth', {
  clientId: 'web-client.apps.googleusercontent.com',
  secretCipher: 'v1:aaaa:bbbb:cccc',
  fingerprint: 'web-fingerprint',
  updatedAt: new Date().toISOString()
});

const webSnapshot = agency.agencyOAuth();
check(webSnapshot.configured === false, 'a Web record is NOT read as a Desktop configuration');
check(agency.credentials() === null, 'and is never handed to the OAuth client');
check(store.read()?.tokens?.refreshToken === 'refresh-1', 'the profile authorization is untouched');

const migration = agency.migrateLegacyConfiguration();
check(migration.migrated === true && migration.from === 'web', 'the Web configuration is reported as replaced');
check(migration.authorizationsPreserved === true, 'with the authorizations preserved');
check(settings.read('agencyOAuth', null) === null, 'the Web record is GONE, not reinterpreted');
check(store.read()?.tokens?.refreshToken === 'refresh-1', 'and the refresh token survived');

const afterMigration = agency.agencyOAuth();
check(afterMigration.configured === false, 'nothing is configured after the replacement');
check(afterMigration.problem === 'desktop_client_required', 'and the panel is told which client to create');
check(afterMigration.replacedWebConfiguration === true, 'the replacement is stated');
check(!JSON.stringify(afterMigration).includes('web-client'), 'and the removed Web client id is not echoed');

const reconfigured = agency.saveAgencyOAuth({
  clientId: 'desktop.apps.googleusercontent.com',
  clientSecret: 'desktop-secret-1'
});
check(reconfigured.agency.replacedWebConfiguration === false, 'saving a Desktop client clears the replacement notice');
check(reconfigured.agency.problem === null, 'and the configuration is complete');
check(agency.migrateLegacyConfiguration().reason === 'current', 'a later startup has nothing to migrate');

// The LEGACY per-profile rows are Web credentials too: reported, never adopted.
settings.remove('agencyOAuth');
settings.remove('agencyOAuthMigration');
db.get().prepare('DELETE FROM profile_oauth').run();
db.get()
  .prepare('INSERT INTO profile_oauth (profile_id, client_id, secret_cipher, updated_at) VALUES (?, ?, ?, ?)')
  .run(owner.id, 'legacy-web.apps.googleusercontent.com', 'v1:aa:bb:cc', new Date().toISOString());
const legacy = agency.migrateLegacyConfiguration();
check(legacy.migrated === true && legacy.from === 'profile_oauth', 'legacy per-profile Web credentials are reported');
check(legacy.authorizationsPreserved === true, 'and no authorization is deleted');
check(agency.credentials() === null, 'they are never adopted as a Desktop client');
check(store.read()?.tokens?.refreshToken === 'refresh-1', 'the profile row is still there');

// ------------------------------------------------- [6] refresh, and an actionable reconnection
section(6, 'refresh reuses the stored token with the same credentials, and a refused refresh asks for a reconnect');

agency.saveAgencyOAuth({ clientId: 'desktop.apps.googleusercontent.com', clientSecret: 'desktop-secret-1' });
store.save({
  email: 'person@example.test',
  scope: GMAIL_SCOPE,
  tokens: { accessToken: 'expired-access', refreshToken: 'refresh-1', expiresAt: new Date(Date.now() - 1000).toISOString() },
  expiresAt: new Date(Date.now() - 1000).toISOString(),
  fingerprint: agency.agencyOAuth().fingerprint
});

const listed = await controller.list({ maxResults: 1 });
check(listed.ok === true, 'an expired access token is refreshed before the call');
const refreshCall = google.calls.filter((call) => call.params.get('grant_type') === 'refresh_token').pop();
check(refreshCall.params.get('client_secret') === 'desktop-secret-1', 'the refresh carries the same client secret');
check(refreshCall.params.get('client_id') === 'desktop.apps.googleusercontent.com', 'it names the same Desktop client');
check(refreshCall.params.get('refresh_token') === 'refresh-1', 'and reuses the stored refresh token');
check(store.read().tokens.accessToken === 'access-1-refreshed', 'the new access token is stored');
check(store.read().tokens.refreshToken === 'refresh-1', 'and the refresh token is kept');
check(controller.status().reconnectRequired === false, 'no reconnect: the tokens belong to this client');

agency.saveAgencyOAuth({ clientId: 'another-desktop.apps.googleusercontent.com' });
check(controller.status().reconnectRequired === true, 'a changed client id is reported as a reconnect');
check(store.read()?.tokens?.refreshToken === 'refresh-1', 'and the token is NOT deleted');

store.save({
  email: 'person@example.test',
  scope: GMAIL_SCOPE,
  tokens: { accessToken: null, refreshToken: 'refresh-unknown', expiresAt: null },
  expiresAt: null,
  fingerprint: agency.agencyOAuth().fingerprint
});
const refusedRefresh = await controller.list({ maxResults: 1 });
check(refusedRefresh.ok === false, 'a refresh Google refuses is a refusal');
check(refusedRefresh.reauthorize === true, 'that tells the profile to reconnect');
check(!JSON.stringify(refusedRefresh).includes('refresh-unknown'), 'and never quotes the token');


// ------------------------------------- [7] what Google's refusal says, and what we do with it
section(7, "Google's own reason is surfaced, and a missing secret is named as the fix");

check(safeDescription('client_secret is missing.') === 'client_secret is missing.', 'a description is kept verbatim');
check(safeDescription('  a\nb\tc  ') === 'a b c', 'control characters are collapsed, not passed through');
check(safeDescription(undefined) === null && safeDescription(42) === null, 'a non-string yields null');
check(safeDescription('x'.repeat(500)).length === 300, 'an over-long description is bounded');

const secretFailure = classifyTokenFailure({ code: 'invalid_request', description: 'client_secret is missing.' });
check(secretFailure.error === 'gmail_client_secret_required', "a missing secret is named as such, not 'invalid_request'");
check(/Account > Agency/.test(secretFailure.message), 'and the message says WHERE to fix it');
check(classifyTokenFailure({ code: 'invalid_grant' }).error === 'gmail_grant_rejected', 'a refused grant asks for a reconnect');
check(classifyTokenFailure({ code: 'invalid_client' }).error === 'gmail_client_rejected', 'an unknown client is its own refusal');
check(
  classifyTokenFailure({ code: 'redirect_uri_mismatch' }).error === 'gmail_redirect_mismatch',
  'a callback mismatch is its own refusal'
);
check(
  classifyTokenFailure({ code: 'invalid_request', description: 'Bad Request' }).error === 'gmail_token_failed',
  'anything else keeps a generic id, with the description attached'
);

/** A token endpoint that answers exactly what Google answered the failing installation. */
const refusing = [];
const refusalFetch = async (target, options = {}) => {
  const params = new URLSearchParams(String(options.body ?? ''));
  refusing.push({ url: String(target), params });
  return {
    ok: false,
    status: 400,
    json: async () => ({ error: 'invalid_request', error_description: 'client_secret is missing.' })
  };
};

const secretlessClient = createGoogleOAuth({
  credentials: () => ({ clientId: 'desktop.apps.googleusercontent.com' }),
  fetchImpl: refusalFetch
});
const secretless = await secretlessClient.exchangeCode({
  code: 'a-code',
  codeVerifier: createPkce().verifier,
  redirectUri: 'http://127.0.0.1:52111/callback'
});
check(refusing[0].params.get('client_secret') === null, 'with no secret stored, none is invented and sent');
check(secretless.ok === false && secretless.error === 'gmail_client_secret_required', 'and the refusal NAMES the cause');
check(secretless.code === 'invalid_request', "Google's own code is kept beside it", secretless.code);
check(secretless.description === 'client_secret is missing.', "and Google's description is carried through");
check(/Account > Agency/.test(secretless.message), 'the message says what to do', secretless.message);
check(!JSON.stringify(secretless).includes('a-code'), 'no authorization code is echoed in the refusal');

const configuredClient = createGoogleOAuth({
  credentials: () => ({ clientId: 'desktop.apps.googleusercontent.com', clientSecret: 'desktop-secret-1' }),
  fetchImpl: refusalFetch
});
await configuredClient.exchangeCode({
  code: 'a-code',
  codeVerifier: createPkce().verifier,
  redirectUri: 'http://127.0.0.1:52111/callback'
});
check(refusing[1].params.get('client_secret') === 'desktop-secret-1', 'a configured secret IS sent on the exchange');

const failedRefresh = await configuredClient.refresh({ refreshToken: 'refresh-1' });
check(failedRefresh.error === 'gmail_client_secret_required', 'a refresh reports the same cause');
check(!JSON.stringify(failedRefresh).includes('desktop-secret-1'), 'never the secret value');


console.log(`\n${pass} passed, ${fail} failed`);
db.close();
rmSync(scratch, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);

