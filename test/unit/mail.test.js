/**
 * Unit test: the mailbox — MIME normalization, the filter policy, the shared service and OAuth ownership.
 *
 * WHAT IS MOCKED: Google. `fetch` is a stub that answers the token, profile, `messages.list` and
 * `messages.get` endpoints with shapes taken from Google's documentation, and it RECORDS every call so
 * the suite can prove what was asked (the `q` parameter verbatim, no write endpoint ever).
 *
 * WHAT IS NOT MOCKED: the MIME parser, the filter policy, the limit clamping, the per-profile token
 * store, the state-to-profile binding or the sealing. SQLite is real (`:memory:`) and the key file is real,
 * in a temporary directory.
 *
 * Run with: node test/unit/mail.test.js
 */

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
    console.log(`  FAIL  ${label}${detail ? ` - ${detail}` : ''}`);
  }
};
const section = (n, title) => console.log(`\n[${n}] ${title}`);

const scratch = mkdtempSync(join(tmpdir(), 'ify-mail-'));
process.env.LOCAL_DATA_DIR = scratch;

const db = await import('../../src/sqlite/index.js');
db.open(':memory:');

const { normalizeFilter, MAIL_LIMITS } = await import('../../src/mail/filter.js');
const { normalizeMessage, decodeEncodedWords, parseAddresses, collectMessage } = await import('../../src/mail/mime.js');
const { createMailService } = await import('../../src/mail/service.js');
const { createGmailApi, GMAIL_LIMITS } = await import('../../src/gmail/api.js');
const { createGoogleOAuth, GMAIL_SCOPE } = await import('../../src/gmail/oauth.js');
const { createGmailStore } = await import('../../src/gmail/store.js');
const { createGmailRegistry } = await import('../../src/gmail/registry.js');
const agency = await import('../../src/gmail/agency.js');
const profilesStore = await import('../../src/profiles/store.js');

// ------------------------------------------------------------------------------ [1] the filter policy
section(1, 'the filter is a Gmail query: validated, never split, never defaulted to everything');

check(normalizeFilter('from:a@b.test').ok === true, 'a plain filter is accepted');
const combo = normalizeFilter('from:appointments@example.com subject:appointment');
check(combo.filter === 'from:appointments@example.com subject:appointment', 'a combined filter is passed through unchanged');
check(normalizeFilter('  from:a@b.test  ').filter === 'from:a@b.test', 'surrounding whitespace is trimmed, nothing else');
check(
  normalizeFilter('subject:"annual review" has:attachment').filter === 'subject:"annual review" has:attachment',
  'a quoted term with spaces survives intact (no naive split)'
);
check(normalizeFilter('').error === 'mail_filter_required', 'an empty filter is REFUSED rather than listing the mailbox');
check(normalizeFilter('   ').error === 'mail_filter_required', 'a whitespace filter is refused too');
check(normalizeFilter(null).error === 'mail_filter_invalid', 'a null filter is a clear error');
check(normalizeFilter(undefined).error === 'mail_filter_invalid', 'an undefined filter is a clear error');
check(normalizeFilter(42).error === 'mail_filter_invalid', 'a number is not a filter');
check(normalizeFilter({ q: 'from:a@b.test' }).error === 'mail_filter_invalid', 'an object is not a filter');
check(normalizeFilter('x'.repeat(MAIL_LIMITS.filterChars + 1)).error === 'mail_filter_too_long', 'an oversized filter is refused');

// A NUMERIC `after:` IS AN INSTANT, NOT A GMAIL DATE. Gmail's `after:` takes `YYYY/MM/DD`, so a timestamp
// there matches nothing at all — the whole query comes back empty and the mailbox looks silent.
const epochFilter = normalizeFilter('from:a@b.test subject:code after:1765357600');
check(
  /^from:a@b\.test subject:code newer_than:\d+d$/.test(epochFilter.filter),
  'a unix after: becomes a valid Gmail narrowing, never an unreadable date',
  epochFilter.filter
);
check(epochFilter.after === 1765357600000, 'and the instant is handed over for exact, second-level filtering');
check(
  epochFilter.stated === 'from:a@b.test subject:code after:1765357600',
  'while the caller’s own words are kept for display'
);
check(
  /^newer_than:\d+d$/.test(normalizeFilter('after:1765357600').filter),
  'a filter that is ONLY an instant stays a bounded query, never an empty one'
);
check(normalizeFilter('after:1765357600000').after === 1765357600000, 'a millisecond stamp is read as milliseconds');
check(
  normalizeFilter('after:2004/04/16').filter === 'after:2004/04/16' &&
    normalizeFilter('after:2004/04/16').after === null,
  'Gmail’s own date form passes through untouched (only numbers are translated)'
);
check(
  normalizeFilter('before:1765357600').filter === 'before:1765357600',
  'before: is left alone: only the instant form this client emits is translated'
);

// ------------------------------------------------------------------------------------ [2] the MIME tree
section(2, 'MIME: bodies, headers, charsets and attachments');

const b64 = (text) => Buffer.from(text, 'utf8').toString('base64url');

const plain = normalizeMessage({
  id: 'm1',
  threadId: 't1',
  snippet: 'Hello there',
  internalDate: '1700000000000',
  payload: {
    mimeType: 'text/plain',
    headers: [
      { name: 'Subject', value: 'A plain message' },
      { name: 'From', value: 'Sender <sender@example.test>' },
      { name: 'To', value: 'person@example.test, "Doe, Jane" <jane@example.test>' },
      { name: 'Date', value: 'Tue, 14 Nov 2023 22:13:20 +0000' }
    ],
    body: { data: b64('Complete plain-text body') }
  }
});
check(plain.body.text === 'Complete plain-text body', 'a text/plain body is decoded completely');
check(plain.body.html === null, 'and the absent HTML part is null, not an empty string');
check(plain.subject === 'A plain message', 'the subject is read');
check(plain.from.address === 'sender@example.test' && plain.from.name === 'Sender', 'the sender is parsed into name and address');
check(plain.to.length === 2 && plain.to[1].address === 'jane@example.test', 'a comma inside a quoted name does not split the list');
check(plain.to[1].name === 'Doe, Jane', 'the quoted name survives');
check(plain.date === '2023-11-14T22:13:20.000Z', 'the Date header is normalized to ISO 8601', plain.date);
check(plain.cc.length === 0 && plain.bcc.length === 0, 'absent cc/bcc are empty arrays');
check(plain.threadId === 't1' && plain.id === 'm1', 'id and threadId are carried');

const htmlOnly = normalizeMessage({
  id: 'm2',
  payload: { mimeType: 'text/html', headers: [{ name: 'Subject', value: 's' }], body: { data: b64('<p>only html</p>') } }
});
check(htmlOnly.body.html === '<p>only html</p>', 'an HTML-only message carries its HTML body');
check(htmlOnly.body.text === null, 'and it does NOT claim a plain-text body');
check(htmlOnly.from === null, 'a missing From header is null, not a fabricated sender');
check(htmlOnly.date === null, 'a missing date is null');

const alternative = normalizeMessage({
  id: 'm3',
  payload: {
    mimeType: 'multipart/alternative',
    headers: [{ name: 'Subject', value: 'both' }],
    parts: [
      { mimeType: 'text/plain', body: { data: b64('text version') } },
      { mimeType: 'text/html', body: { data: b64('<p>html version</p>') } }
    ]
  }
});
check(
  alternative.body.text === 'text version' && alternative.body.html === '<p>html version</p>',
  'multipart/alternative yields both representations'
);

const nested = normalizeMessage({
  id: 'm4',
  payload: {
    mimeType: 'multipart/mixed',
    headers: [{ name: 'Subject', value: 'nested' }],
    parts: [
      {
        mimeType: 'multipart/alternative',
        parts: [
          { mimeType: 'text/plain', body: { data: b64('outer text') } },
          { mimeType: 'text/html', body: { data: b64('<p>outer html</p>') } }
        ]
      },
      { mimeType: 'multipart/related', parts: [{ mimeType: 'text/html', body: { data: b64('<p>inner html</p>') } }] }
    ]
  }
});
check(nested.body.text === 'outer text', 'a nested alternative contributes its text');
check(nested.body.html === '<p>inner html</p>', 'a later representation wins (the richest last part)');


const withAttachment = normalizeMessage({
  id: 'm5',
  payload: {
    mimeType: 'multipart/mixed',
    headers: [{ name: 'Subject', value: 'with attachment' }],
    parts: [
      { mimeType: 'text/plain', body: { data: b64('body before the file') } },
      {
        mimeType: 'application/pdf',
        headers: [
          { name: 'Content-Type', value: 'application/pdf; name="invoice.pdf"' },
          { name: 'Content-Disposition', value: 'attachment; filename="invoice.pdf"' }
        ],
        body: { attachmentId: 'ATT-1', size: 20480 }
      }
    ]
  }
});
check(withAttachment.body.text === 'body before the file', 'the message body is still complete');
check(withAttachment.body.html === null, 'the attachment contributes no body');
check(withAttachment.attachments.length === 1, 'the attachment is reported once');
check(withAttachment.attachments[0].id === 'ATT-1', 'with the Gmail attachment id (the handle for a future download)');
check(withAttachment.attachments[0].filename === 'invoice.pdf', 'its filename is decoded');
check(
  withAttachment.attachments[0].size === 20480 && withAttachment.attachments[0].mimeType === 'application/pdf',
  'and its size and type'
);
check(JSON.stringify(withAttachment).includes('JVBERi') === false, 'no attachment BYTES are embedded in the message');

const encoded = normalizeMessage({
  id: 'm6',
  payload: {
    mimeType: 'text/plain',
    headers: [
      { name: 'Subject', value: '=?UTF-8?B?w4lsw6h2ZSBjb25maXJtw6k=?=' },
      { name: 'From', value: '=?UTF-8?Q?J=C3=BCrgen_M=C3=BCller?= <j@example.test>' },
      { name: 'Date', value: '1 Nov 2026 10:30:00 +0000' }
    ],
    body: { data: b64('corps') }
  }
});
check(
  encoded.subject === '\u00c9l\u00e8ve confirm\u00e9',
  'a base64 encoded subject is decoded',
  encoded.subject
);
check(
  encoded.from.name === 'J\u00fcrgen M\u00fcller',
  'a quoted-printable sender name is decoded',
  encoded.from.name
);
check(encoded.date === '2026-11-01T10:30:00.000Z', 'the ISO date follows the header timezone');

const latin = normalizeMessage({
  id: 'm7',
  payload: {
    mimeType: 'text/plain',
    headers: [{ name: 'Content-Type', value: 'text/plain; charset=iso-8859-1' }],
    body: { data: Buffer.from('caf\u00e9', 'latin1').toString('base64url') }
  }
});
check(latin.body.text === 'caf\u00e9', 'a latin-1 body is decoded with its declared charset', latin.body.text);

const long = normalizeMessage({
  id: 'm8',
  payload: { mimeType: 'text/plain', body: { data: b64('y'.repeat(200000)) } }
});
check(long.body.text.length === 200000, 'a long body is NOT truncated', String(long.body.text.length));

check(decodeEncodedWords('a =?UTF-8?B?Yg==?= =?UTF-8?B?Yw==?=') === 'a bc', 'adjacent encoded words join without the folded space');
check(parseAddresses('undisclosed-recipients:;').length === 1, 'an unparseable list still yields an entry rather than vanishing');

const malformed = normalizeMessage({ id: 'm9' });
check(malformed.body.text === null && malformed.body.html === null, 'a message with no payload has null bodies');
check(malformed.attachments.length === 0 && malformed.to.length === 0, 'and empty collections');
check(normalizeMessage(null) === null, 'a non-object is refused rather than half-normalized');
check(collectMessage({}).text === null, 'an empty payload collects nothing');


// ------------------------------------------------------------------------- [3] the agency application
section(3, 'ONE Google Desktop application for the agency, and it has no secret at all');

const fresh = agency.agencyOAuth();
check(fresh.configured === false && fresh.clientId === null, 'nothing is configured at first');
check(agency.credentials() === null, 'and there is no credential to hand to the OAuth client');
check(fresh.type === 'desktop' && fresh.pkce === 'S256', 'the snapshot states the Desktop contract');

check(agency.saveAgencyOAuth({ clientId: 'agency.apps.googleusercontent.com' }).ok === true, 'a client id alone configures the application');
check(agency.saveAgencyOAuth({}).error === 'client_id_required', 'an empty client id is refused');
check(agency.saveAgencyOAuth({ clientId: 'has a space' }).error === 'client_id_invalid', 'a malformed client id is refused');

const savedAgency = agency.saveAgencyOAuth({ clientId: 'agency.apps.googleusercontent.com' });
check(savedAgency.ok === true && savedAgency.changed === 'none', 'saving the same client id reports no change');
check(savedAgency.agency.secretStored === false, 'and no secret is stored yet');
check(savedAgency.agency.problem === 'client_secret_missing', 'which the snapshot states, because Google needs it');

const snapshot = JSON.stringify(agency.agencyOAuth());
check(!snapshot.includes('clientSecretValue'), 'no secret VALUE is part of the readable snapshot');
check(snapshot.includes('secretStored'), 'which reports only whether one is stored');
check(agency.credentials()?.clientId === 'agency.apps.googleusercontent.com', 'the credential provider returns the client id');
check(agency.credentials()?.clientSecret === null, 'and no secret, since none was saved');

const withSecret = agency.saveAgencyOAuth({
  clientId: 'agency.apps.googleusercontent.com',
  clientSecret: 'desktop-secret-value'
});
check(withSecret.ok === true && withSecret.secretChanged === true, 'the Desktop secret is saved');
check(withSecret.agency.secretStored === true && withSecret.agency.problem === null, 'and the configuration is complete');
check(!JSON.stringify(withSecret).includes('desktop-secret-value'), 'the secret is never echoed back');
check(agency.credentials()?.clientSecret === 'desktop-secret-value', 'the provider can read it for the token endpoint');

const keptSecret = agency.saveAgencyOAuth({ clientId: 'agency.apps.googleusercontent.com' });
check(keptSecret.secretChanged === false && keptSecret.agency.secretStored === true, 'a blank secret preserves the stored one');
check(agency.credentials()?.clientSecret === 'desktop-secret-value', 'and it is still the same secret');

const changedClient = agency.saveAgencyOAuth({ clientId: 'another.apps.googleusercontent.com' });
check(changedClient.changed === 'client_id', 'a different client id is reported as an application change');
check(changedClient.agency.fingerprint !== savedAgency.agency.fingerprint, 'and the fingerprint DOES change');


// --------------------------------------------------------------------------- [4] the Google stub
section(4, 'the Gmail stub: what was asked, and with which query');

const calls = [];
const stubMessage = (id, text) => {
  const idOf = (value) => Buffer.from(value, 'utf8').toString('base64url');
  return {
    id,
    threadId: `thread-${id}`,
    snippet: `snippet of ${id}`,
    internalDate: '1730000000000',
    payload: {
      mimeType: 'multipart/alternative',
      headers: [
        { name: 'Subject', value: `Subject of ${id}` },
        { name: 'From', value: `Sender ${id} <${id}@example.test>` },
        { name: 'To', value: 'owner@example.test' },
        { name: 'Date', value: 'Wed, 30 Oct 2026 09:00:00 +0000' }
      ],
      parts: [
        { mimeType: 'text/plain', body: { data: idOf(text) } },
        { mimeType: 'text/html', body: { data: idOf(`<p>${text}</p>`) } }
      ]
    }
  };
};

const google = {
  calls,
  fetchImpl: async (target, options = {}) => {
    const url = new URL(String(target));
    calls.push({ url: url.toString(), method: options.method ?? 'GET', q: url.searchParams.get('q') });

    if (url.pathname.endsWith('/token')) {
      const params = new URLSearchParams(String(options.body ?? ''));
      if (params.get('grant_type') === 'authorization_code' && params.get('code') !== 'good-code') {
        return { ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          access_token: params.get('grant_type') === 'refresh_token' ? 'refreshed-access' : 'access-1',
          ...(params.get('grant_type') === 'authorization_code' ? { refresh_token: 'refresh-1' } : {}),
          expires_in: 3600,
          scope: GMAIL_SCOPE,
          token_type: 'Bearer'
        })
      };
    }
    if (url.pathname.endsWith('/revoke')) return { ok: true, status: 200, json: async () => ({}) };
    if (url.pathname.endsWith('/gmail/v1/users/me/profile')) {
      return { ok: true, status: 200, json: async () => ({ emailAddress: 'owner@example.test', messagesTotal: 2 }) };
    }
    if (url.pathname.includes('/gmail/v1/users/me/messages/')) {
      const id = url.pathname.split('/').pop();
      if (id === 'missing') return { ok: false, status: 404, json: async () => ({ error: { code: 404 } }) };
      return { ok: true, status: 200, json: async () => stubMessage(id, `body of ${id}`) };
    }
    if (url.pathname.endsWith('/gmail/v1/users/me/messages')) {
      const max = Number(url.searchParams.get('maxResults') ?? 2);
      const ids = Array.from({ length: max }, (_value, index) => ({ id: `msg-${index + 1}` }));
      return {
        ok: true,
        status: 200,
        json: async () => ({ messages: ids, resultSizeEstimate: ids.length, nextPageToken: 'PAGE-2' })
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  }
};

const oauth = createGoogleOAuth({
  credentials: () => agency.credentials(),
  fetchImpl: google.fetchImpl
});
const apiFactory = (options) => createGmailApi({ ...options, fetchImpl: google.fetchImpl });

// Two real profiles: the registry and the stores are keyed by them.
const alpha = profilesStore.create({
  label: 'Alpha',
  gmail: 'alpha@gmail.com'
}).profile;
const beta = profilesStore.create({
  label: 'Beta',
  gmail: 'beta@gmail.com'
}).profile;
check(Boolean(alpha && beta), 'two profiles exist to own two mailboxes');

const registry = createGmailRegistry({
  oauth,
  profileExists: (profileId) => Boolean(profilesStore.get(profileId)),
  clientFingerprint: () => agency.agencyOAuth().fingerprint,
  apiFactory,
  storeFactory: (profileId) => createGmailStore({ profileId }),
  log: quiet
});


// ------------------------------------------------------------------- [5] two profiles, two mailboxes
section(5, 'each profile authorizes its own Google account; a callback cannot reach another profile');

const alphaStatus = registry.status(alpha.id);
check(alphaStatus.ok === true && alphaStatus.status.connected === false, 'Alpha starts disconnected');
check(registry.status('PROFILE-NOPE-NOPE-NOPE').error === 'profile_not_found', 'an unknown profile is refused');

/** One real request to ONE attempt's own loopback listener. The body is drained deliberately. */
async function callback(url) {
  try {
    const response = await fetch(url);
    return { ok: true, status: response.status, body: await response.text() };
  } catch (error) {
    return { ok: false, status: 0, body: '', error: error?.cause?.code ?? error?.code ?? 'unreachable' };
  }
}

const alphaAttempt = await registry.forProfile(alpha.id).controller.beginAuthorization({ loginHint: 'alpha@gmail.com' });
check(alphaAttempt.ok === true && typeof alphaAttempt.url === 'string', 'Alpha can start an authorization');
check(alphaAttempt.url.includes('client_id=another.apps.googleusercontent.com'), 'using the AGENCY client id, not a per-profile one');
check(new URL(alphaAttempt.redirectUri).hostname === '127.0.0.1', 'on its own loopback callback');
check(registry.pendingProfiles().includes(alpha.id), 'the registry knows which profile is waiting');
check(!registry.pendingProfiles().includes(beta.id), 'and Beta is not part of that attempt');

const earlyCallback = await callback(`${alphaAttempt.redirectUri}?code=good-code&state=not-a-state`);
check(earlyCallback.status === 400, 'a state this process never issued is refused');
check(registry.pendingProfiles().includes(alpha.id), 'and the live attempt is NOT consumed by the refusal');

// Beta starts its own attempt; completing A must land on A and leave B waiting.
const betaAttempt = await registry.forProfile(beta.id).controller.beginAuthorization({});
check(betaAttempt.ok === true && betaAttempt.profileId === beta.id, "Beta's attempt names Beta");
check(betaAttempt.redirectUri !== alphaAttempt.redirectUri, 'on a port of its own');

const completedAlpha = await callback(`${alphaAttempt.redirectUri}?code=good-code&state=${alphaAttempt.state}`);
check(completedAlpha.status === 200, 'Alpha completes');
check(registry.status(alpha.id).status.connected === true, "Alpha's row is connected");
check(registry.status(alpha.id).status.email === 'owner@example.test', 'with the address the mailbox reported');
check(registry.status(beta.id).status.connected === false, "and Beta's row is untouched by it");
check(registry.pendingProfiles().includes(beta.id), "Beta's attempt is still waiting");

const replay = await callback(`${alphaAttempt.redirectUri}?code=good-code&state=${alphaAttempt.state}`);
check(replay.ok === false, 'the state cannot be used twice: its port is closed');

const alphaTokenText = JSON.stringify(registry.status(alpha.id).status);
check(!alphaTokenText.includes('access-1') && !alphaTokenText.includes('refresh-1'), 'a status carries no token');
check(alphaTokenText.includes('reconnectRequired'), 'but it does say whether a reconnect is required');
check(registry.status(alpha.id).status.reconnectRequired === false, 'no reconnect: Alpha authorized under the CURRENT client');

const storeA = createGmailStore({ profileId: alpha.id });
check(storeA.read()?.tokens?.refreshToken === 'refresh-1', "Alpha's refresh token is in Alpha's row");
check(createGmailStore({ profileId: beta.id }).read() === null, "and Beta's row holds nothing");

// A client-id change makes Alpha's stored token unusable — reported, NEVER deleted.
agency.saveAgencyOAuth({ clientId: 'rotated-client.apps.googleusercontent.com' });
check(registry.status(alpha.id).status.reconnectRequired === true, 'a client-id change requires a reconnect');
check(createGmailStore({ profileId: alpha.id }).read()?.tokens?.refreshToken === 'refresh-1', 'and the token is still on disk');

// Beta's attempt is abandoned here: closing the registry frees its listener, which is the shutdown path.
const closed = await registry.close();
check(closed.ok === true && closed.cancelled === 1, 'closing the registry cancels the waiting attempt');
check(registry.pendingProfiles().length === 0, 'and nothing is left pending');


// ------------------------------------------------------------------------- [6] the shared mailbox service
section(6, 'the mailbox service: complete messages, bounded, read-only, per profile');

const mail = createMailService({
  gmailFor: (profileId) => registry.controllerFor(profileId),
  limitFor: () => 3,
  profileExists: (profileId) => Boolean(profilesStore.get(profileId))
});

const before = calls.length;
const found = await mail.search({ profileId: alpha.id, filter: 'from:appointments@example.com subject:appointment', limit: 2 });
check(found.ok === true, 'a search succeeds', JSON.stringify(found).slice(0, 200));
check(found.messages.length === 2, 'and returns the page it was asked for');
check(found.limit === 2, 'the effective limit is reported');
check(found.filter === 'from:appointments@example.com subject:appointment', 'the filter is echoed unchanged');

const listCall = calls.slice(before).find((call) => call.url.includes('/messages?'));
check(
  listCall?.q === 'from:appointments@example.com subject:appointment',
  'the query reached Gmail UNSPLIT, as its own `q` parameter',
  listCall?.q
);
check(
  calls.slice(before).every((call) => call.method === 'GET' || call.url.includes('/token')),
  'every Gmail call in the search was a GET'
);

const first = found.messages[0];
check(first.body.text === 'body of msg-1', 'each message carries its COMPLETE text body');
check(first.body.html === '<p>body of msg-1</p>', 'and its HTML body');
check(first.subject === 'Subject of msg-1', 'with the decoded subject');
check(first.from.address === 'msg-1@example.test' && first.from.name === 'Sender msg-1', 'the parsed sender');
check(first.date === '2026-10-30T09:00:00.000Z', 'the ISO date');
check(first.snippet === 'snippet of msg-1', "Gmail's snippet");
check(Array.isArray(first.attachments) && first.attachments.length === 0, 'and an attachment list');
check(found.nextPageToken === 'PAGE-2', 'the page token is passed through for pagination');

const quoted = await mail.search({ profileId: alpha.id, filter: 'subject:"annual review"', limit: 1 });
check(quoted.ok === true, 'a quoted filter is accepted');
const quotedCall = calls.filter((call) => call.url.includes('/messages?')).pop();
check(quotedCall.q === 'subject:"annual review"', 'and reaches Gmail with its quotes intact', quotedCall.q);

// THE OTP WINDOW: a payload asks for "this sender, this subject, after this instant". The instant is
// enforced HERE, against each message's own date, because Gmail's `after:` cannot express it.
const MAIL_AT = Date.parse('2026-10-30T09:00:00.000Z');
const instant = await mail.search({
  profileId: alpha.id,
  filter: `from:appointments@example.com after:${Math.floor(MAIL_AT / 1000) - 60}`,
  limit: 1
});
check(instant.ok === true, 'a filter naming an instant is accepted', JSON.stringify(instant).slice(0, 200));
check(instant.messages.length === 1 && instant.skipped === 0, 'a message NEWER than the instant is returned');
check(instant.filter.startsWith('from:appointments@example.com'), 'the caller’s own filter is echoed back');
const instantCall = calls.filter((call) => call.url.includes('/messages?')).pop();
check(!/after:\d{9,13}/.test(String(instantCall.q)), 'Gmail is never sent a unix timestamp in after:', instantCall.q);
check(/newer_than:\d+d/.test(String(instantCall.q)), 'it gets a coarse but VALID narrowing instead', instantCall.q);
check(instant.after === (Math.floor(MAIL_AT / 1000) - 60) * 1000, 'and the instant it enforced is reported');

const later = await mail.search({
  profileId: alpha.id,
  filter: `from:appointments@example.com after:${Math.floor(MAIL_AT / 1000) + 60}`,
  limit: 1
});
check(later.ok === true, 'the same read with a later instant still succeeds');
check(
  later.messages.length === 0 && later.skipped === 1,
  'and the message Gmail returned is dropped by the exact cut, not by guesswork',
  JSON.stringify({ skipped: later.skipped, messages: later.messages.length })
);

const empty = await mail.search({ profileId: alpha.id, filter: '' });
check(empty.ok === false && empty.error === 'mail_filter_required', 'an empty filter never lists the mailbox');
const notString = await mail.search({ profileId: alpha.id, filter: 12 });
check(notString.ok === false && notString.error === 'mail_filter_invalid', 'a non-string filter is refused');

const bounded = await mail.search({ profileId: alpha.id, filter: 'from:a@b.test', limit: 999 });
check(bounded.limit === MAIL_LIMITS.maxLimit, 'a limit above the ceiling is clamped', String(bounded.limit));
const defaulted = await mail.search({ profileId: alpha.id, filter: 'from:a@b.test' });
check(defaulted.limit === 3, 'no limit uses the configured default (not an unbounded read)');

const unknownProfile = await mail.search({ profileId: 'PROFILE-NOPE-NOPE-NOPE', filter: 'from:a@b.test' });
check(unknownProfile.ok === false && unknownProfile.error === 'profile_not_found', 'another profile id cannot read this mailbox');
const noProfile = await mail.search({ filter: 'from:a@b.test' });
check(noProfile.ok === false && noProfile.error === 'profile_required', 'a search with no profile is refused');

const disconnected = await mail.search({ profileId: beta.id, filter: 'from:a@b.test' });
check(disconnected.ok === false && disconnected.error === 'gmail_not_connected', 'a disconnected profile gets a clear error');
check(JSON.stringify(disconnected).includes('access-1') === false, 'and no token appears in it');

const oneMessage = await mail.message({ profileId: alpha.id, id: 'msg-1' });
check(oneMessage.ok === true && oneMessage.message.body.text === 'body of msg-1', 'one message reads completely');
const missing = await mail.message({ profileId: alpha.id, id: 'missing' });
check(missing.ok === false, 'an unknown message is a structured refusal');
check(missing.error !== 'gmail_not_connected', 'and it is not mistaken for a disconnected mailbox');

// READ-ONLY: no write endpoint was ever asked for, by any call in this suite.
const writes = calls.filter((call) => /\/modify|\/trash|\/send|\/labels|\/drafts|\/batchModify/.test(call.url));
check(writes.length === 0, 'no Gmail write endpoint was called', writes.map((call) => call.url).join(' | '));
check(
  calls.every((call) => call.method === 'GET' || call.url.includes('/token') || call.url.includes('/revoke')),
  'only GETs, the token endpoint and the revocation endpoint were used'
);



// ------------------------------------------------------ [7] the payload lane, over the extension
section(7, 'IFY.mail.get() reaches the server through the BRIDGE, resolved from the SESSION');

// The in-page facade belongs to the Playwright runtime (`src/browser/`), and the PANEL NO LONGER RENDERS
// A MAILBOX READER AT ALL: that section was removed from the Auth tab on request, so the assertions below
// are about the two things that must survive it — the panel really lost the reader, and the runtime the
// reader used (the per-profile message API) is untouched, so a payload's IFY.mail.get() still reads mail
// through the server.
const { readFileSync } = await import('node:fs');
const profilesPage = readFileSync(new URL('../../public/js/pages/profiles.js', import.meta.url), 'utf8');
check(
  !profilesPage.includes('components/mailbox.js') && !profilesPage.includes('createMailbox'),
  'the Auth tab renders NO mailbox reader (the section was removed)'
);
check(
  readFileSync(new URL('../../src/server.js', import.meta.url), 'utf8').includes('/gmail/messages'),
  'while the per-profile message API the payload lane reads mail through is still there'
);
// The LANE, through a REAL bridge bound to one session: a request naming a session this client does not
// hold is refused by the ONE resolver, and nothing is read.
const { createApplication } = await import('../../src/app.js');
const { createSessionBridge } = await import('../../src/browser/bridge.js');
const { authorizedApi, authorize } = await import('../helpers/authorized-app.js');
const app = createApplication({
  databaseFile: ':memory:',
  payloadRoot: join(scratch, 'payloads'),
  googleFetch: google.fetchImpl,
  serverApi: authorizedApi(),
  log: quiet
});
await authorize(app, { profileId: null });

const callsBeforeLane = calls.length;
const laneFor = (sessionId) =>
  createSessionBridge({
    sessionId,
    token: 'lane-token',
    executionId: () => 'EXEC-LANE-AAAA-BBBB',
    url: () => 'https://example.test/app',
    page: () => ({ id: 'IFY-PAGE', match: ['example.test'] }),
    dataScope: app.dataScope,
    mail: app.mail,
    events: { dispatch: async () => ({ ok: true }) },
    sessions: app.sessions,
    payloads: app.payloads,
    authorized: app.authorizationGate,
    ops: {
      cdpCommand: async () => ({ ok: true }),
      cdpSubscribe: async () => ({ ok: true }),
      cdpUnsubscribe: async () => ({ ok: true }),
      cdpEnabled: () => ({ ok: true }),
      upload: async () => ({ ok: true }),
      open: async () => ({ ok: true }),
      navigate: async () => ({ ok: true }),
      reload: async () => ({ ok: true })
    },
    log: quiet
  });

const noSession = await laneFor('SESSION-NOPE').request(
  {},
  { token: 'lane-token', use: 'mailbox.get', payload: { filter: 'from:a@b.test' }, url: 'https://example.test/app' }
);
check(noSession.ok === false, 'a mailbox read for a session this client does not hold is refused');
check(noSession.code === 'session_unknown', 'and it is refused by the ONE session resolver', noSession.code);
check(calls.length === callsBeforeLane, 'without a single Google call');

const wrongToken = await laneFor('SESSION-NOPE').request(
  {},
  { token: 'someone-else', use: 'mailbox.get', payload: { filter: 'from:a@b.test' }, url: 'https://example.test/app' }
);
check(
  wrongToken.ok === false && wrongToken.code === 'unauthorized',
  'a request that does not carry the document token is refused'
);

// The same service the lane uses, at the composition root: complete messages for ONE profile.
const wired = await app.mail.search({ profileId: alpha.id, filter: 'from:appointments@example.com', limit: 1 });
check(wired.ok === true, 'the app exposes the same mailbox service the facade calls');
check(wired.messages[0]?.body?.text === 'body of msg-1', 'returning complete normalized messages');
check(wired.profileId === alpha.id, 'for the profile it was asked about');

await app.shutdown();
console.log(`\n${pass} passed, ${fail} failed`);
db.close();
rmSync(scratch, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
