/**
 * INTEGRATION: the REAL main server and the REAL local client, over a REAL WebSocket.
 *
 * What this proves that no unit test can: the two codebases agree. The server is the actual Express app
 * from `/server` with the actual upgrade handler attached and the actual release pipeline behind it; the
 * client is the actual `payload/updates.js` module the local server runs. Nothing here is a mock transport.
 *
 * It walks the chain the hotfix is about:
 *
 *   activate a release  ->  the server publishes  ->  the socket carries it  ->  the local client applies it
 *   ->  the payload is fetched over HTTP from the same account  ->  a disconnect is followed by a
 *   reconciliation that names what was missed.
 *
 * Run with: node test/integration/upstream-socket.test.js
 */

import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { hasServer, serverRoot, skip } from '../helpers/repo-roots.js';

// THE OTHER HALF OF THIS SUITE. It is the real main server, so it has to be a checkout: in the monorepo
// it is `server/` next door, in a split checkout it is named by `BLS_SERVER_ROOT`.
if (!hasServer()) skip(`this suite needs the main-server checkout (no src/app.js in ${serverRoot})`);

const here = dirname(fileURLToPath(import.meta.url));
const scratch = resolve(serverRoot, 'data', 'scratch-upstream-socket');
rmSync(scratch, { recursive: true, force: true });

// The SERVER's storage is relocated before its modules load. The signing key is deliberately NOT: the
// release below is sealed and signed for real, exactly as a production activation is.
process.env.BLS_DATA_DIR = resolve(scratch, 'data');
process.env.BLS_PAYLOAD_DIR = resolve(scratch, 'payloads');
process.env.DB_PATH = resolve(scratch, 'data', 'blsify.db');

let pass = 0;
let fail = 0;
const check = (condition, label, detail = '') => {
  if (condition) {
    pass += 1;
    console.log(`  PASS  ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${label}${detail ? ` â€” ${detail}` : ''}`);
  }
};
const section = (n, title) => console.log(`\n[${n}] ${title}`);
const sleep = (ms) => new Promise((resolveIt) => setTimeout(resolveIt, ms));

/** Waits for a predicate, or gives up (the suite must never hang). */
async function waitFor(predicate, timeoutMs = 4000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      if (predicate()) return true;
    } catch {
      // Not ready yet.
    }
    await sleep(25);
  }
  return false;
}

const ID = 'socketproof';
const SOURCE = '(function () { window.__socketProof = 1; })();\n';

/** Imports a sibling package's module by absolute path (Windows needs a file: URL). */
const load = (absolutePath) => import(pathToFileURL(absolutePath).href);


// ------------------------------------------------------------------ the real server
const database = await load(resolve(serverRoot, 'src', 'database', 'database.js'));
database.open();

const { AdminService } = await load(resolve(serverRoot, 'src', 'services', 'admin.js'));
AdminService.create({ username: 'root', password: 'password123' });

const { create } = await load(resolve(serverRoot, 'src', 'app.js'));
const payloadSocket = await load(resolve(serverRoot, 'src', 'services', 'payload-socket.js'));

const server = create().listen(0, '127.0.0.1');
await once(server, 'listening');
payloadSocket.attach(server);

const BASE = `http://127.0.0.1:${server.address().port}`;

const login = await fetch(`${BASE}/api/admin/auth/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'root', password: 'password123' })
}).then((r) => r.json());

const adminAuth = { Authorization: `Bearer ${login.token}` };

async function admin(method, path, body) {
  const response = await fetch(BASE + path, {
    method,
    headers: { ...adminAuth, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

// An owner, an access key and a registered profile: the client the socket will authenticate as.
const owner = await admin('POST', '/api/admin/owners', { name: 'Socket Proof', status: 'active' });
const { OwnerService } = await load(resolve(serverRoot, 'src', 'services', 'owner.js'));
const key = OwnerService.issueKey(owner.body.owner.id);
// A key carries its own allocation, so the plan must be applied before it can register: a fresh key
// has a profile limit of 0 and every registration would be refused.
OwnerService.applyPlan(key.id, { months: 1, profiles: 5 });

const fingerprint = 'device:socket-proof';
const registration = await fetch(`${BASE}/api/client/register`, {
  method: 'POST',
  headers: { 'X-BLS-CLIENT': fingerprint, 'X-BLS-KEY': key.key }
});
const registered = await registration.json().catch(() => null);
if (registration.status >= 300 || typeof registered?.profile !== 'string') {
  // A broken fixture must stop the suite here: without a profile id every later check would fail for
  // the wrong reason (an unauthenticated socket looks exactly like an unreachable one).
  throw new Error(`the fixture could not register a profile: ${registration.status} ${JSON.stringify(registered)}`);
}
const profileId = registered.profile;

// One payload version, uploaded through the real pipeline and activated for real.
async function release(version) {
  const form = new FormData();
  form.append(
    'manifest',
    new Blob(
      [
        JSON.stringify({
          id: ID,
          version,
          engine: '1.0.0',
          schema: { events: [] },
          pages: [{ id: 'login', match: ['/login'], script: ['login'] }]
        })
      ],
      { type: 'application/json' }
    ),
    'manifest.json'
  );
  form.append('scripts', new Blob([SOURCE], { type: 'application/javascript' }), 'login.js');

  const uploaded = await fetch(`${BASE}/api/admin/payloads`, { method: 'POST', headers: adminAuth, body: form });
  if (uploaded.status !== 201) throw new Error(`upload ${version}: ${uploaded.status} ${await uploaded.text()}`);

  for (const step of ['seal', 'sign', 'activate']) {
    const answer = await admin('POST', `/api/admin/payloads/${ID}/releases/${version}/${step}`);
    if (answer.status !== 200) throw new Error(`${step} ${version}: ${answer.status} ${JSON.stringify(answer.body)}`);
  }
}

// ------------------------------------------------------------------ the local client
const { createServerApi } = await load(resolve(here, '..', '..', 'src', 'main-server.js'));
const { createUpdateSocket } = await load(resolve(here, '..', '..', 'src', 'payload', 'updates.js'));

const credentials = { key: key.key, clientId: fingerprint, profileId };
const api = createServerApi({
  resolveBase: async () => BASE,
  credentials: async () => credentials
});

/** One client, collecting what it was told. */
function connect(overrides = {}) {
  const seen = [];
  const notifications = [];
  const states = [];
  let ready = null;

  const client = createUpdateSocket({
    api: overrides.api ?? api,
    onUpdate: (change) => {
      seen.push(change);
      return { ok: true };
    },
    onNotification: (notification) => {
      notifications.push(notification);
      return { ok: true };
    },
    onReady: (data) => {
      ready = data;
    },
    onState: (state) => states.push(state),
    retryMs: 25,
    maxRetryMs: 50,
    random: () => 0.5,
    ...overrides.options
  });

  return {
    client,
    seen,
    notifications,
    states,
    ready: () => ready,
    version: () => seen[seen.length - 1]?.version ?? null
  };
}

try {
  // ------------------------------------------------------------------ [1] authentication
  section(1, 'the handshake is authenticated with the three headers');

  const stranger = connect({
    api: createServerApi({
      resolveBase: async () => BASE,
      credentials: async () => ({ key: 'BLS-NOT-A-KEY', clientId: fingerprint, profileId })
    }),
    options: { maxAttempts: 1 }
  });

  stranger.client.start();
  check(await waitFor(() => stranger.client.state().state === 'stopped', 4000), 'a bad key is refused, not retried forever');
  check(stranger.seen.length === 0, 'and it is told nothing');
  check(
    String(stranger.client.state().error ?? '').includes('socket') || String(stranger.client.state().error ?? '').includes('401'),
    'the refusal is reported',
    stranger.client.state().error
  );
  stranger.client.stop();

  // ------------------------------------------------------------------ [2] connect + reconcile
  section(2, 'an authorised client connects and is reconciled');

  const first = connect();
  first.client.start();

  check(await waitFor(() => first.client.state().state === 'open', 5000), 'the socket opens against the real server');
  check(await waitFor(() => first.ready() !== null, 3000), 'the ready frame arrives');
  check(first.ready()?.profile === profileId, 'and it names the authenticated profile', JSON.stringify(first.ready()));

  // ------------------------------------------------------------------ [3] a real activation
  section(3, 'an activation on the main server reaches the local client');

  await release('1.1.0');
  check(await waitFor(() => first.seen.some((change) => change.version === '1.1.0'), 5000), 'the activation is delivered');
  const activation = first.seen.find((change) => change.version === '1.1.0');
  check(activation.payloadId === ID && activation.kind === 'activate', 'it names the payload and the change', JSON.stringify(activation));
  check(!('manifest' in activation) && !('scripts' in activation) && !('hashes' in activation), 'and carries no payload');


  // ------------------------------------------------------------------ [4] notification -> fetch
  section(4, 'the notification leads to the payload itself (the chain the Payload page uses)');

  const fetched = await api.payload(ID);
  check(fetched.ok === true && fetched.status === 200, 'GET /api/payload/:id answers for the same account', `${fetched.status}`);
  const delivered = JSON.parse(fetched.text).payload;
  check(delivered.manifest.version === '1.1.0', 'the ACTIVE version is delivered, chosen by the server', delivered.manifest.version);
  check(typeof delivered.scripts.login === 'string', 'with its script');
  check(Object.keys(delivered.hashes ?? {}).length > 0, 'and its hashes');

  // ------------------------------------------------------------------ [5] a user notification
  section(5, 'a main-server notification arrives on the same socket, apart from the payload lane');

  const notifier = connect();
  notifier.client.start();
  check(await waitFor(() => notifier.client.state().state === 'open', 5000), 'a second authenticated client connects');
  check(await waitFor(() => notifier.ready() !== null, 3000), 'and is ready');
  // A fresh connection is reconciled with the active version FIRST. That is existing payload
  // behaviour; the notification below must not add to it.
  check(await waitFor(() => notifier.seen.length >= 1, 3000), 'and is reconciled with the active payload');
  const appliedBefore = notifier.seen.length;

  const sent = await admin('POST', '/api/admin/notifications/send', {
    event: 'payload.updated',
    title: 'Appointment found',
    message: 'A matching appointment was found.'
  });
  check(sent.status === 200 && sent.body?.ok === true, 'the administrator sends a manual notification', `${sent.status} ${JSON.stringify(sent.body)}`);
  check(sent.body?.delivered >= 1, 'the server reports the delivery', String(sent.body?.delivered));

  check(await waitFor(() => notifier.notifications.length === 1, 5000), 'the notification reaches the real local client');
  const notification = notifier.notifications[0];
  check(
    JSON.stringify(Object.keys(notification ?? {}).sort()) === JSON.stringify(['at', 'event', 'id', 'message', 'title']),
    'with exactly the five standard fields',
    JSON.stringify(notification)
  );
  check(notification?.event === 'payload.updated' && notification?.title === 'Appointment found', 'and the values that were sent', JSON.stringify(notification));
  check(notifier.seen.length === appliedBefore, 'it did NOT enter the payload pipeline', String(notifier.seen.length));
  check(notifier.client.state().notifications === 1, 'it is counted on the notification lane only');

  notifier.client.stop();
  check(await waitFor(() => notifier.client.state().state === 'stopped', 2000), 'the second client stops');

  // ------------------------------------------------------------------ [6] a missed update
  section(6, 'an update published while the client is offline is reconciled on reconnect');

  first.client.stop();
  check(await waitFor(() => first.client.state().state === 'stopped', 2000), 'the client stops');

  await release('1.1.1');

  const second = connect();
  second.client.start();
  check(await waitFor(() => second.client.state().state === 'open', 5000), 'it reconnects');
  check(
    await waitFor(() => second.seen.some((change) => change.version === '1.1.1'), 5000),
    'and is told the version it missed, without having to ask'
  );
  check(second.seen.length === 1, 'exactly one reconciliation frame, not one per historical version', String(second.seen.length));
  check(second.seen[0].previous === null, 'a reconciliation is a state statement, not a change pair');

  // ------------------------------------------------------------------ [7] duplicates + isolation
  section(7, 'a repeated reconciliation is not applied twice');

  const applied = second.seen.length;
  second.client.stop();
  await sleep(150);
  second.client.start();
  check(await waitFor(() => second.client.state().state === 'open', 5000), 'it reconnects again');
  await waitFor(() => second.client.state().received > second.client.state().applied, 2000);
  check(second.seen.length === applied, 'the same active version is not handed over twice', String(second.seen.length));
  check(second.client.state().applied >= 1, 'but it was applied at least once');

  // ------------------------------------------------------------------ [8] clean shutdown
  section(8, 'the client shuts down cleanly');

  second.client.stop();
  check(await waitFor(() => second.client.state().state === 'stopped', 2000), 'stop() ends it');
  check(payloadSocket.connectionCount() === 0 || await waitFor(() => payloadSocket.connectionCount() === 0, 2000), 'the server forgets the connection');
} finally {
  await payloadSocket.close().catch(() => {});
  server.close();
  database.close();
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

