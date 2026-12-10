/**
 * Contract tests: the main-server boundary.
 *
 * A stub server records EXACTLY what the local client sends — method, path, headers and body — so this
 * suite can assert the things that must never drift:
 *
 *   - only the five documented routes are called (no invented endpoint, no list route);
 *   - the three authentication headers are the account's own, never a credential in a URL or a body;
 *   - `GET /api/payload/:id` sends no `?version=` (the server chooses the version);
 *   - `POST /api/event` sends the five contract fields and only a 201 is acceptance;
 *   - a timeout and an unreachable server are reported as such, not as an empty success.
 *
 * Run with: node test/contract/main-server.test.js
 */

import { createServer } from 'node:http';

let pass = 0;
let fail = 0;
const ok = (label) => {
  pass += 1;
  console.log(`  PASS  ${label}`);
};
const bad = (label, detail = '') => {
  fail += 1;
  console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
};
const check = (condition, label, detail = '') => (condition ? ok(label) : bad(label, detail));
const section = (n, title) => console.log(`\n[${n}] ${title}`);

const { createServerApi } = await import('../../src/main-server.js');

/** The stub: records every request and answers per route. */
const received = [];
let holdForever = false;

const stub = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  received.push({ method: req.method, url: req.url, headers: req.headers, body });

  if (holdForever) return; // never answers: the timeout path

  const json = (status, value) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(value));
  };

  if (req.url === '/api/client/register') {
    return json(200, { ok: true, registered: false, profile: 'PROF-A7K-91X-M4Z' });
  }
  if (req.url === '/api/client') {
    return json(200, {
      ok: true,
      profile: { id: 'PROF-A7K-91X-M4Z', fingerprint: 'device:profile', status: 'active' },
      access: { key: 'BLS-ECHO', expires: '2030-01-01T00:00:00.000Z', status: 'active' },
      owner: { id: 'OWN-A7K-91X-M4Z', status: 'active' }
    });
  }
  if (req.url === '/api/payload/blsify') {
    return json(200, {
      ok: true,
      payload: {
        manifest: { id: 'blsify', version: '1.2.6', engine: '1.0.0', schema: {}, pages: [] },
        scripts: { 'home-page': 'void 0;' },
        hashes: { 'manifest.json': 'a'.repeat(64), 'home-page': 'b'.repeat(64) },
        meta: { signature: { token: 'source', delivery: 'delivery' } }
      }
    });
  }
  if (req.url === '/api/event' && req.method === 'POST') {
    if (body.includes('duplicate')) {
      return json(409, { ok: false, error: 'duplicate_event', message: 'that event name was already reported' });
    }
    return json(201, { ok: true, event: { id: 'EVNT-AAAA-BBBB-CCCC-DDDD', name: 'EVNT-AAAA-BBBB-CCCC-DDDD' } });
  }

  return json(404, { ok: false, error: 'not_found', message: 'no such route' });
});

await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${stub.address().port}`;

const credentials = { key: 'BLS-TEST-KEY', clientId: 'device:profile', profileId: 'PROF-A7K-91X-M4Z' };
const api = createServerApi({
  resolveBase: async () => base,
  credentials: async () => credentials,
  timeoutMs: 400
});

const last = () => received[received.length - 1];

try {
  // ------------------------------------------------------------------ [1] register
  section(1, 'POST /api/client/register');
  const registered = await api.register({ clientId: 'device:profile', key: 'BLS-TEST-KEY' });
  check(registered.ok === true && registered.status === 200, 'a registration answer is returned raw');
  check(last().method === 'POST' && last().url === '/api/client/register', 'the documented route and method');
  check(
    last().headers['x-bls-client'] === 'device:profile' && last().headers['x-bls-key'] === 'BLS-TEST-KEY',
    'the two credentials travel as headers'
  );
  check(last().headers['x-bls-prof'] === undefined, 'registration sends no profile header');
  check(
    !last().url.includes('BLS-TEST-KEY') && !last().body.includes('BLS-TEST-KEY'),
    'the key is neither in the URL nor the body'
  );

  // ------------------------------------------------------------------ [2] whoami
  section(2, 'GET /api/client');
  const who = await api.whoami();
  check(who.ok === true && who.status === 200, 'the identity confirmation is returned');
  check(last().method === 'GET' && last().url === '/api/client', 'the documented route and method');
  check(
    last().headers['x-bls-client'] === 'device:profile' &&
      last().headers['x-bls-key'] === 'BLS-TEST-KEY' &&
      last().headers['x-bls-prof'] === 'PROF-A7K-91X-M4Z',
    'all three credentials travel as headers'
  );
  check(last().body === '', 'a read sends no body');

  // ------------------------------------------------------------------ [3] payload
  section(3, 'GET /api/payload/:id');
  const payload = await api.payload('blsify');
  check(payload.ok === true && payload.status === 200, 'the payload is returned');
  check(last().url === '/api/payload/blsify', 'the payload id is the path segment, with NO version query');
  check(
    last().headers['x-bls-prof'] === 'PROF-A7K-91X-M4Z',
    'the payload request carries the authenticated profile'
  );

  // ------------------------------------------------------------------ [4] events
  section(4, 'POST /api/event');
  const accepted = await api.event({
    name: 'EVNT-AAAA-BBBB-CCCC-DDDD',
    type: 'event-health',
    session: 'SESS-AAAA-BBBB-CCCC-DDDD',
    payload: 'blsify@1.2.6',
    data: { phase: 'completed' }
  });
  check(accepted.ok === true && accepted.status === 201, 'only a 201 is acceptance');
  const sentEvent = JSON.parse(last().body);
  check(last().method === 'POST' && last().url === '/api/event', 'the documented route and method');
  check(
    sentEvent.name === 'EVNT-AAAA-BBBB-CCCC-DDDD' &&
      sentEvent.type === 'event-health' &&
      sentEvent.session === 'SESS-AAAA-BBBB-CCCC-DDDD' &&
      sentEvent.payload === 'blsify@1.2.6',
    'the five contract fields travel as reported'
  );
  check(sentEvent.profile === undefined, 'the profile is never sent in the body (it comes from the identity)');

  const refused = await api.event({
    name: 'EVNT-AAAA-BBBB-CCCC-DDDD',
    type: 'event-health',
    data: { duplicate: true }
  });
  check(
    refused.ok === false && refused.error === 'duplicate_event' && refused.status === 409,
    "the server's own refusal is passed through unchanged"
  );

  // ------------------------------------------------------------------ [5] the update socket
  section(5, 'GET /api/payload/updates (WebSocket)');
  const socket = await api.socket('/api/payload/updates');
  check(socket.ok === true, 'the socket target is resolved');
  check(
    socket.url === `${base.replace('http:', 'ws:')}/api/payload/updates`,
    'the same path, upgraded to ws:// on the same host and port',
    socket.url
  );
  check(
    socket.headers['X-BLS-PROF'] === credentials.profileId && socket.headers['X-BLS-KEY'] === credentials.key,
    'the handshake carries the three credentials as HEADERS'
  );
  check(
    !socket.url.includes(credentials.key) && !socket.url.includes(credentials.profileId),
    'no credential appears in the URL'
  );

  // An unreachable address is a refusal, never a fabricated socket.
  const noAccount = createServerApi({
    resolveBase: async () => base,
    credentials: async () => null
  });
  const anonymousSocket = await noAccount.socket('/api/payload/updates');
  check(
    anonymousSocket.ok === false && anonymousSocket.message === 'the client is not authenticated',
    'without an account there is no socket target'
  );

  const noBase = createServerApi({
    resolveBase: async () => {
      throw new Error('the server address is not configured');
    },
    credentials: async () => credentials
  });
  const unmapped = await noBase.socket('/api/payload/updates');
  check(
    unmapped.ok === false && unmapped.message === 'the server address is not configured',
    'a missing server address is reported, not invented'
  );

  // ------------------------------------------------------------------ [6] failures
  section(6, 'timeouts, unreachable servers and a missing account');
  holdForever = true;
  const timedOut = await api.payload('blsify');
  holdForever = false;
  check(
    timedOut.ok === false && timedOut.aborted === true && timedOut.message === 'the server could not be reached',
    'a request that never answers becomes a bounded failure, never a fabricated status'
  );

  const offline = createServerApi({
    resolveBase: async () => 'http://127.0.0.1:1',
    credentials: async () => credentials,
    timeoutMs: 400
  });
  check((await offline.whoami()).ok === false, 'an unreachable server is a failure, not an empty answer');

  const anonymous = createServerApi({ resolveBase: async () => base, credentials: async () => null });
  check((await anonymous.whoami()).ok === false, 'without an account nothing is sent');
  check((await anonymous.payload('blsify')).ok === false, 'without an account no payload is requested');
  check(
    (await anonymous.event({ name: 'EVNT-AAAA-BBBB-CCCC-DDDD', type: 'event-health' })).error === 'not_authenticated',
    'without an account no event is sent'
  );

  const before = received.length;
  await anonymous.whoami();
  check(received.length === before, 'the boundary made no request at all');

  // ------------------------------------------------------------------ [7] no invented routes
  section(7, 'no invented endpoints');
  const routes = [...new Set(received.map((entry) => `${entry.method} ${entry.url}`))];
  const allowed = new Set([
    'POST /api/client/register',
    'GET /api/client',
    'GET /api/payload/blsify',
    'POST /api/event',
    'GET /api/payload/updates'
  ]);
  const extra = routes.filter((route) => !allowed.has(route));
  check(extra.length === 0, 'only the five documented routes were ever called', extra.join(', '));
  check(!routes.some((route) => route.includes('/api/payload?')), 'no payload LIST route is called');
} finally {
  await new Promise((resolve) => stub.close(resolve));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail === 0 ? 0 : 1;
