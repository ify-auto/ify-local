/**
 * Unit test: the Gmail module — OAuth, token sealing and read-only message parsing.
 *
 * WHAT IS MOCKED: Google itself. `fetch` is a stub that answers the token endpoint, the revoke endpoint
 * and the Gmail API with shapes taken from Google's own documentation, so the protocol code is exercised
 * end to end without a client id, a mailbox or a network. SQLite is real (`:memory:`), and the key file
 * is real, in a temporary directory.
 *
 * WHAT IS NOT MOCKED: the encryption, the state/PKCE checks, the message parsing and the controller's
 * own decisions — that is the part this file exists to verify.
 *
 * Run with: node test/unit/gmail.test.js
 */

import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

const scratch = mkdtempSync(join(tmpdir(), 'ify-gmail-'));
process.env.LOCAL_DATA_DIR = scratch;

const db = await import('../../src/sqlite/index.js');
db.open(':memory:');

const { createPkce, createState, safeEqual, createGoogleOAuth, GMAIL_SCOPE } = await import('../../src/gmail/oauth.js');
const { parseMessage, decodeBody, headerOf, GMAIL_LIMITS } = await import('../../src/gmail/api.js');
const { readKey, seal, open, createGmailStore } = await import('../../src/gmail/store.js');
const { createGmailController } = await import('../../src/gmail/controller.js');

// ------------------------------------------------------------------------------------ [1] the protocol
section(1, 'PKCE, state and the authorization URL');
const pkce = createPkce();
check(/^[A-Za-z0-9_-]{43,}$/.test(pkce.verifier), 'the PKCE verifier is base64url and long enough');
check(/^[A-Za-z0-9_-]{43}$/.test(pkce.challenge), 'the challenge is a base64url SHA-256 digest');
check(pkce.method === 'S256', 'the method is S256');
check(createPkce().verifier !== pkce.verifier, 'every attempt gets its own verifier');

const state = createState();
check(/^[A-Za-z0-9_-]{43}$/.test(state), 'the state is unguessable and URL-safe');
check(safeEqual(state, state) === true, 'a state matches itself');
check(safeEqual(state, `${state}x`) === false, 'a longer state does not match');
check(safeEqual(state, createState()) === false, 'a different state does not match');

const oauth = createGoogleOAuth({
  clientId: 'test-client.apps.googleusercontent.com'
});
check(oauth.isConfigured() === true, 'a Desktop client id alone configures the flow');

const redirectUri = 'http://127.0.0.1:52111/callback';
const built = oauth.buildAuthorizationUrl({
  state,
  codeChallenge: pkce.challenge,
  redirectUri,
  loginHint: 'person@example.test'
});
const url = new URL(built.url);
check(built.ok === true, 'the authorization URL is built');
check(url.searchParams.get('scope') === GMAIL_SCOPE, 'ONLY gmail.readonly is requested');
check(url.searchParams.get('scope').includes('send') === false, 'no send/delete/modify scope is requested');
check(url.searchParams.get('access_type') === 'offline', 'offline access is requested, so a refresh token is issued');
check(url.searchParams.get('prompt') === 'consent', 'consent is prompted');
check(url.searchParams.get('code_challenge_method') === 'S256', 'PKCE is used');
check(url.searchParams.get('state') === state, 'the state travels with the URL');
check(url.searchParams.get('redirect_uri') === redirectUri, 'the attempt loopback callback is used');
check(url.searchParams.get('client_secret') === null, 'no client secret is ever sent');

const unconfigured = createGoogleOAuth({ clientId: null });
check(unconfigured.isConfigured() === false, 'with no client id the flow is not configured');
check(
  unconfigured.buildAuthorizationUrl({ state, codeChallenge: pkce.challenge, redirectUri }).error === 'gmail_not_configured',
  'and building a URL is refused with a code'
);
check(
  oauth.buildAuthorizationUrl({ state, codeChallenge: pkce.challenge, redirectUri: 'http://0.0.0.0:52111/callback' })
    .error === 'invalid_redirect_uri',
  'a callback that is not the loopback address is refused'
);

// ------------------------------------------------------------------------------------- [2] the sealing
section(2, 'the tokens are sealed with a key that is not in the database');
const keyFile = join(scratch, 'gmail.key');
const key = readKey({ file: keyFile });
check(key.length === 32, 'a 32-byte key is generated on first use');
check(readFileSync(keyFile, 'utf8').trim().length > 0, 'the key file holds the key');
check(readKey({ file: keyFile }).equals(key), 'the same key is read back');
if (process.platform !== 'win32') {
  check((statSync(keyFile).mode & 0o777) === 0o600, 'the key file is readable only by its owner');
}

const sealed = seal({ accessToken: 'access-value', refreshToken: 'refresh-value' }, key);
check(sealed.startsWith('v1:'), 'the sealed value is versioned');
check(!sealed.includes('access-value') && !sealed.includes('refresh-value'), 'no token appears in the ciphertext');
check(open(sealed, key).refreshToken === 'refresh-value', 'the sealed value opens with its key');

let tampered = false;
try {
  // Flip a character INSIDE the ciphertext, not the last one: base64 padding bits can make a final
  // character change a no-op, and this check must fail for the right reason.
  const [version, iv, tag, data] = sealed.split(':');
  const broken = `${version}:${iv}:${tag}:${data[0] === 'A' ? 'B' : 'A'}${data.slice(1)}`;
  open(broken, key);
} catch {
  tampered = true;
}
check(tampered === true, 'a tampered ciphertext fails the authentication tag');

let wrongKey = false;
try {
  open(sealed, readKey({ file: join(scratch, 'other.key') }));
} catch {
  wrongKey = true;
}
check(wrongKey === true, 'a different key cannot open it');

// ------------------------------------------------------------------------------ [3] the message shape
section(3, 'one message, parsed from the API shape');
const body = Buffer.from('Hello from the mailbox', 'utf8').toString('base64url');
const rawMessage = {
  id: 'msg-1',
  threadId: 'thread-1',
  labelIds: ['INBOX', 'UNREAD'],
  snippet: 'Hello from the mailbox',
  internalDate: '1700000000000',
  payload: {
    mimeType: 'multipart/alternative',
    headers: [
      { name: 'Subject', value: 'A subject' },
      { name: 'From', value: 'Sender <sender@example.test>' },
      { name: 'To', value: 'person@example.test' },
      { name: 'Date', value: 'Tue, 14 Nov 2023 22:13:20 +0000' },
      { name: 'Message-ID', value: '<abc@example.test>' }
    ],
    parts: [
      { mimeType: 'text/plain', body: { data: body } },
      { mimeType: 'text/html', body: { data: Buffer.from('<p>Hello</p>', 'utf8').toString('base64url') } }
    ]
  }
};

check(decodeBody(body) === 'Hello from the mailbox', 'base64url bodies decode');
check(decodeBody('') === '', 'an absent body decodes to an empty string');
check(headerOf(rawMessage.payload.headers, 'subject') === 'A subject', 'headers are case-insensitive');

const metadata = parseMessage(rawMessage, { format: 'metadata' });
check(metadata.subject === 'A subject' && metadata.from === 'Sender <sender@example.test>', 'metadata carries the headers');
check(metadata.text === undefined, 'metadata carries no body');
check(metadata.internalDate.startsWith('2023-11-14'), 'the internal date is an ISO timestamp');
check(Array.isArray(metadata.labelIds) && metadata.labelIds.includes('INBOX'), 'the labels are carried');

const full = parseMessage(rawMessage, { format: 'full' });
check(full.text === 'Hello from the mailbox', 'a full read carries the text body');
check(full.html === '<p>Hello</p>', 'and the HTML body separately');
check(full.truncated === false, 'a short body is not marked truncated');

const longBody = parseMessage(
  {
    payload: {
      mimeType: 'text/plain',
      parts: [
        { mimeType: 'text/plain', body: { data: Buffer.from('x'.repeat(GMAIL_LIMITS.bodyChars + 10)).toString('base64url') } }
      ]
    }
  },
  { format: 'full' }
);
check(longBody.text.length === GMAIL_LIMITS.bodyChars && longBody.truncated === true, 'a long body is bounded and marked');

// --------------------------------------------------------------------------------- [4] the controller
section(4, 'the controller: authorize, store, read');

const { createGmailApi } = await import('../../src/gmail/api.js');

/**
 * The Google stub: the token endpoint, the revoke endpoint and the Gmail API, in the shapes Google
 * documents. Nothing leaves the process.
 */
function stubGoogle({ accessToken = 'access-1', refreshToken = 'refresh-1', expiresIn = 3600 } = {}) {
  const calls = [];
  const fetchImpl = async (target, options = {}) => {
    const url = String(target);
    const body = String(options.body ?? '');
    calls.push({ url, method: options.method ?? 'GET', body, params: new URLSearchParams(body) });

    if (url.includes('/token')) {
      const params = new URLSearchParams(String(options.body ?? ''));
      const grant = params.get('grant_type');
      if (grant === 'authorization_code' && params.get('code') !== 'good-code') {
        return { ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) };
      }
      if (grant === 'refresh_token' && params.get('refresh_token') !== refreshToken) {
        return { ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          access_token: grant === 'refresh_token' ? `${accessToken}-refreshed` : accessToken,
          ...(grant === 'authorization_code' ? { refresh_token: refreshToken } : {}),
          expires_in: expiresIn,
          scope: GMAIL_SCOPE,
          token_type: 'Bearer'
        })
      };
    }

    if (url.includes('/revoke')) return { ok: true, status: 200, json: async () => ({}) };
    if (url.includes('/gmail/v1/users/me/profile')) {
      return { ok: true, status: 200, json: async () => ({ emailAddress: 'person@example.test', messagesTotal: 3 }) };
    }
    if (url.includes('/gmail/v1/users/me/messages/msg-1')) {
      return { ok: true, status: 200, json: async () => rawMessage };
    }
    if (url.includes('/gmail/v1/users/me/messages/')) {
      // Any other id: the API's own 404 shape, which the client turns into a structured refusal.
      return { ok: false, status: 404, json: async () => ({ error: { code: 404, status: 'NOT_FOUND' } }) };
    }
    if (url.includes('/gmail/v1/users/me/messages')) {
      return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'msg-1' }], resultSizeEstimate: 1 }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { calls, fetchImpl };
}

const google = stubGoogle();

// THE OWNERSHIP: the tokens belong to a PROFILE, and the application to the agency. The suite creates one
// real profile row so the store it exercises is the same one production uses. A profile holds at least one
// extension, so one is registered the way production registers one — issued by the server, not invented.
const profilesStore = await import('../../src/profiles/store.js');
const owner = profilesStore.create({ label: 'Owner', gmail: 'owner@gmail.com' }).profile;

const store = createGmailStore({ profileId: owner.id, file: keyFile });
const controller = createGmailController({
  oauth: createGoogleOAuth({
    credentials: () => ({ clientId: 'test-client.apps.googleusercontent.com' }),
    fetchImpl: google.fetchImpl
  }),
  store,
  clientFingerprint: () => 'fingerprint-1',
  apiFactory: (options) => createGmailApi({ ...options, fetchImpl: google.fetchImpl }),
  log: quiet
});

check(controller.profileId === owner.id, 'the controller is bound to ONE profile');
check(controller.status().connected === false, 'nothing is connected at first');

/** One real request to the attempt's own loopback listener. */
async function callback(url) {
  try {
    const response = await fetch(url);
    // The body is drained: an unread stream keeps a socket open, which is a test artefact, not a result.
    const body = await response.text();
    return { ok: true, status: response.status, body };
  } catch (error) {
    return { ok: false, status: 0, body: '', error: error?.cause?.code ?? error?.code ?? 'unreachable' };
  }
}

const started = await controller.beginAuthorization({});
check(started.ok === true && typeof started.url === 'string', 'an authorization starts and returns a URL');
check(controller.status().pending === 1, 'the pending attempt is counted');
check(
  new URL(started.url).searchParams.get('redirect_uri') === started.redirectUri,
  'the URL carries the listener that was opened for it'
);

const wrongState = await callback(`${started.redirectUri}?code=good-code&state=not-the-state`);
check(wrongState.status === 400, 'a state this process did not issue is refused');
check(controller.status().pending === 1, 'and the attempt survives the refusal');

const completed = await callback(`${started.redirectUri}?code=good-code&state=${started.state}`);
check(completed.ok === true && completed.status === 200, 'the authorization completes');
check(controller.status().connected === true, 'the connection is recorded');
check(controller.status().email === 'person@example.test', 'the mailbox address is read from the profile');
check(controller.status().scope === GMAIL_SCOPE, 'the granted scope is recorded');

const exchange = google.calls.filter((call) => call.params.get('grant_type') === 'authorization_code').pop();
check(exchange.params.get('redirect_uri') === started.redirectUri, 'the exchange used the SAME callback');
check(exchange.params.get('client_secret') === null, 'and sent no secret, because none is configured');

const replay = await callback(`${started.redirectUri}?code=good-code&state=${started.state}`);
check(replay.ok === false, 'a state cannot be used twice: its port is already closed');

const statusText = JSON.stringify(controller.status());
check(!statusText.includes('access-1') && !statusText.includes('refresh-1'), 'the status carries no token');

const listed = await controller.list({ query: 'is:unread', maxResults: 5 });
check(listed.ok === true && listed.messages.length === 1, 'messages are listed and expanded to metadata');
check(listed.messages[0].subject === 'A subject', 'the listed message carries its subject');

const one = await controller.get({ id: 'msg-1', format: 'full' });
check(one.ok === true && one.message.text === 'Hello from the mailbox', 'one message reads its body');

const unknown = await controller.get({ id: 'msg-404', format: 'metadata' });
check(unknown.ok === false, 'an unknown message is a structured refusal');
check(JSON.stringify(unknown).includes('access-1') === false, 'and the refusal never quotes a token');

// ------------------------------------------------------------------------------ [5] refresh and disconnect
section(5, 'expiry, refresh and disconnect');
store.save({
  email: 'person@example.test',
  scope: GMAIL_SCOPE,
  tokens: {
    accessToken: 'expired-access',
    refreshToken: 'refresh-1',
    expiresAt: new Date(Date.now() - 1000).toISOString()
  },
  expiresAt: new Date(Date.now() - 1000).toISOString()
});

const afterExpiry = await controller.list({ maxResults: 1 });
check(afterExpiry.ok === true, 'an expired access token is refreshed before the call');
check(store.read().tokens.accessToken === 'access-1-refreshed', 'the refreshed token replaced the expired one');
check(store.read().tokens.refreshToken === 'refresh-1', 'and the refresh token was kept');

const disconnected = await controller.disconnect();
check(disconnected.ok === true && disconnected.revoked === true, 'disconnect revokes the token at Google');
check(controller.status().connected === false, 'and forgets the connection');
check(google.calls.some((call) => call.url.includes('/revoke')), 'the revocation endpoint was called');

const afterDisconnect = await controller.list({ maxResults: 1 });
check(afterDisconnect.ok === false && afterDisconnect.error === 'gmail_not_connected', 'a disconnected mailbox reads nothing');

console.log(`\n${pass} passed, ${fail} failed`);
db.close();
rmSync(scratch, { recursive: true, force: true });
// This suite opens REAL loopback sockets (the Desktop callback). Forcing `process.exit()` while the
// HTTP client still holds one of those sockets aborts the process on Windows, which would report a
// passing suite as a failure — so the exit code is set and the loop is allowed to drain. The watchdog
// keeps a lingering handle from turning a green suite into a hang.
process.exitCode = fail === 0 ? 0 : 1;
const watchdog = setTimeout(() => process.exit(process.exitCode ?? 1), 5000);
watchdog.unref();
